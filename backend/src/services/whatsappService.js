const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const prisma = require('../lib/prisma');
const { hasDedicatedWhatsAppAccess } = require('../lib/access');

const WA_PROTOCOL_TIMEOUT_MS = Number.parseInt(process.env.WA_PROTOCOL_TIMEOUT_MS || '180000', 10);
const WA_OPERATION_RETRIES = Number.parseInt(process.env.WA_OPERATION_RETRIES || '2', 10);
const WA_RETRY_DELAY_MS = Number.parseInt(process.env.WA_RETRY_DELAY_MS || '5000', 10);
const WA_RECOVERY_TIMEOUT_MS = Number.parseInt(process.env.WA_RECOVERY_TIMEOUT_MS || '30000', 10);
const WA_AUTO_RECONNECT_DELAY_MS = Number.parseInt(process.env.WA_AUTO_RECONNECT_DELAY_MS || '5000', 10);
const WA_INITIALIZE_TIMEOUT_MS = Number.parseInt(process.env.WA_INITIALIZE_TIMEOUT_MS || '90000', 10);
// Reciclagem preventiva: o WhatsApp Web vaza memória com a aba aberta por horas
// (chegou a 2+ GB em ~7h). Reinicia o Chrome da sessão conectada após este tempo,
// só quando ela está ociosa. A autenticação (LocalAuth) é mantida: não pede QR.
const WA_RECYCLE_AFTER_MS = Number.parseFloat(process.env.WA_RECYCLE_AFTER_HOURS || '4') * 60 * 60 * 1000;
const WA_RECYCLE_IDLE_MS = Number.parseInt(process.env.WA_RECYCLE_IDLE_MS || '180000', 10);
const WA_RECYCLE_CHECK_MS = 10 * 60 * 1000;
const AUTH_REQUIRED_MESSAGE = 'WhatsApp exige nova autenticação por QR Code';
const execFileAsync = promisify(execFile);
const DEFAULT_WINDOWS_CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

// Remove locks do Chromium (SingletonLock/Cookie/Socket) que sobram de um
// container anterior. Como o hostname muda a cada redeploy, o Chromium ve o
// lock como "de outro computador" e se recusa a abrir. Limpar antes de iniciar
// evita o erro "The profile appears to be in use" / "Can't open display".
function clearChromiumLocks() {
  const root = path.resolve('./tokens');
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.startsWith('Singleton')) {
        try {
          fs.rmSync(full, { force: true });
        } catch {
          /* ignora */
        }
      }
    }
  };
  walk(root);
}

const GLOBAL_SESSION_ID = 'admin-global';
const PUPPETEER_GUARD_FLAG = Symbol('divulgazap-puppeteer-guards');

let processGuardsRegistered = false;

function createSessionState() {
  return {
    client: null,
    qrCode: null,
    status: 'disconnected',
    connectingStartedAt: null,
    readyAt: null,
    recoveryPromise: null,
    reconnectTimer: null,
    manualDisconnect: false,
    // true quando a sessão perdeu a autenticação (QR não lido, aparelho
    // desconectado). Nada reabre o Chrome sozinho até o usuário clicar em conectar.
    authRequired: false,
    lastActivityAt: 0,
    recycling: false,
  };
}

const sessions = new Map([
  [GLOBAL_SESSION_ID, createSessionState()],
]);

const dedicatedSessionCache = new Map();

function getSession(sessionId = GLOBAL_SESSION_ID) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, createSessionState());
  }

  return sessions.get(sessionId);
}

function getSessionAuthPath(sessionId) {
  return path.join(process.cwd(), 'tokens', `session-${sessionId}`);
}

async function resolveSessionId(userId, dedicatedWhatsApp) {
  if (!userId) {
    return GLOBAL_SESSION_ID;
  }

  if (typeof dedicatedWhatsApp === 'boolean') {
    const sessionId = dedicatedWhatsApp ? `dedicated-${userId}` : GLOBAL_SESSION_ID;
    dedicatedSessionCache.set(userId, sessionId);
    return sessionId;
  }

  if (dedicatedSessionCache.has(userId)) {
    return dedicatedSessionCache.get(userId);
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, dedicatedWhatsApp: true, plan: true, planExpiresAt: true, createdAt: true },
  });

  const sessionId = hasDedicatedWhatsAppAccess(user) ? `dedicated-${userId}` : GLOBAL_SESSION_ID;
  dedicatedSessionCache.set(userId, sessionId);
  return sessionId;
}

function clearSessionCache(userId) {
  if (!userId) {
    return;
  }

  dedicatedSessionCache.delete(userId);
}

function getSessionLabel(sessionId) {
  return sessionId === GLOBAL_SESSION_ID ? 'admin-global' : sessionId;
}

function clearReconnectTimer(session) {
  if (!session.reconnectTimer) {
    return;
  }

  clearTimeout(session.reconnectTimer);
  session.reconnectTimer = null;
}

function clearConnectingState(session) {
  session.connectingStartedAt = null;
}

function markActivity(sessionId) {
  getSession(sessionId).lastActivityAt = Date.now();
}

function markAuthRequired(session, sessionLabel, why) {
  if (!session.authRequired) {
    console.warn(`🔒 [${sessionLabel}] ${why}. Reconexão automática pausada até um novo QR Code ser lido no painel.`);
  }
  session.authRequired = true;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createInitializationTimeoutError() {
  return new Error(`WhatsApp initialization timed out after ${WA_INITIALIZE_TIMEOUT_MS}ms`);
}

async function initializeClientWithTimeout(client) {
  let timeoutHandle;

  try {
    await Promise.race([
      client.initialize(),
      new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(createInitializationTimeoutError());
        }, WA_INITIALIZE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

function resolveChromeExecutablePath() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  if (process.platform === 'win32' && fs.existsSync(DEFAULT_WINDOWS_CHROME_PATH)) {
    return DEFAULT_WINDOWS_CHROME_PATH;
  }

  return undefined;
}

function isQrAuthenticationPending(session) {
  return !!session?.qrCode || session?.status === 'qr_ready';
}

function isRrError(error) {
  // WhatsApp Web lança um Error com name='r' e message='r' (código minificado)
  // error.stack é "r: r\n  at ..." mas error.message é apenas 'r'
  if (error?.name === 'r' && error?.message === 'r') return true;
  if (typeof error === 'string' && /^r:\s*r$/i.test(error.trim())) return true;
  return /^r:\s*r$/i.test((error?.message || '').trim());
}

function isRetryableWhatsAppError(error) {
  const message = (error?.message || '').toLowerCase();
  // r: r NÃO é retryable — falha imediatamente sem resetar sessão
  if (isRrError(error)) return false;
  return message.includes('timed out') ||
    message.includes('initialization timed out') ||
    // Timeout do puppeteer esperando o WhatsApp Web carregar (perfil travado).
    message.includes('waiting failed') ||
    message.includes('protocolerror') ||
    message.includes('execution context was destroyed') ||
    message.includes('target closed') ||
    message.includes('detached frame') ||
    message.includes('cannot read properties of undefined') ||
    message.includes('session closed') ||
    message.includes('not opened');
}

function isRecoverableWhatsAppRuntimeError(error) {
  if (!isRetryableWhatsAppError(error)) {
    return false;
  }

  const stack = (error?.stack || '').toLowerCase();
  return stack.includes('whatsapp-web.js') || stack.includes('puppeteer');
}

function isTargetClosedError(error) {
  const message = (error?.message || '').toLowerCase();
  return error?.name === 'TargetCloseError' || message.includes('target closed');
}

function isSessionProfileLockedError(error) {
  const message = (error?.message || '').toLowerCase();
  return message.includes('browser is already running');
}

async function killStaleSessionProcesses(sessionId, sessionLabel) {
  if (process.platform !== 'win32') {
    return;
  }

  const sessionPath = getSessionAuthPath(sessionId).replace(/'/g, "''");
  const script = [
    `$sessionPath = '${sessionPath}'`,
    "$pids = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -like \"*$sessionPath*\" } | Select-Object -ExpandProperty ProcessId",
    'if ($pids) { foreach ($processId in $pids) { try { Stop-Process -Id $processId -Force -ErrorAction Stop } catch {} }; Write-Output ($pids -join ",") }',
  ].join('; ');

  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
      windowsHide: true,
    });

    const killedPids = stdout.trim();
    if (killedPids) {
      console.warn(`⚠️ [${sessionLabel}] Processos Chrome presos removidos: ${killedPids}`);
    }
  } catch (error) {
    console.warn(`⚠️ [${sessionLabel}] Não foi possível limpar processos presos do Chrome: ${error.message}`);
  }
}

function removeSessionLockFiles(sessionId, sessionLabel) {
  const authPath = getSessionAuthPath(sessionId);
  const lockFiles = ['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort'];

  for (const fileName of lockFiles) {
    const filePath = path.join(authPath, fileName);
    try {
      if (fs.existsSync(filePath)) {
        fs.rmSync(filePath, { force: true });
      }
    } catch (error) {
      console.warn(`⚠️ [${sessionLabel}] Não foi possível remover ${fileName}: ${error.message}`);
    }
  }
}

function clearSessionAuthPath(sessionId, sessionLabel) {
  const authPath = getSessionAuthPath(sessionId);

  try {
    if (fs.existsSync(authPath)) {
      fs.rmSync(authPath, { recursive: true, force: true });
      console.warn(`⚠️ [${sessionLabel}] Perfil de autenticação removido para forçar novo QR Code.`);
    }
  } catch (error) {
    console.warn(`⚠️ [${sessionLabel}] Não foi possível remover o perfil de autenticação: ${error.message}`);
  }
}

async function waitForConnection(sessionId, timeoutMs = WA_RECOVERY_TIMEOUT_MS) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const session = getSession(sessionId);
    if (session.client && session.status === 'connected') {
      return session.client;
    }

    if (isQrAuthenticationPending(session) || session.authRequired) {
      throw new Error(AUTH_REQUIRED_MESSAGE);
    }

    if (session.status === 'disconnected' && !session.recoveryPromise) {
      break;
    }

    await delay(1000);
  }

  throw new Error('WhatsApp não está conectado');
}

async function safeDestroyClient(client, sessionLabel) {
  if (!client) {
    return;
  }

  try {
    await client.destroy();
  } catch (error) {
    if (!isTargetClosedError(error)) {
      console.error(`Erro ao destruir cliente [${sessionLabel}]:`, error);
    }
  }
}

async function runWithRetry(operationName, fn) {
  let lastError;

  for (let attempt = 1; attempt <= WA_OPERATION_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      if (!isRetryableWhatsAppError(error) || attempt === WA_OPERATION_RETRIES) {
        break;
      }

      console.warn(`⚠️ ${operationName} falhou na tentativa ${attempt}/${WA_OPERATION_RETRIES}. Nova tentativa em ${WA_RETRY_DELAY_MS}ms.`);
      await delay(WA_RETRY_DELAY_MS);
    }
  }

  throw lastError;
}

async function resetSession(sessionId, reason) {
  const session = getSession(sessionId);
  const sessionLabel = getSessionLabel(sessionId);

  clearReconnectTimer(session);

  if (session.client) {
    await safeDestroyClient(session.client, sessionLabel);
  }

  session.client = null;
  session.status = 'disconnected';
  session.qrCode = null;
  clearConnectingState(session);

  if (reason) {
    console.warn(`⚠️ [${sessionLabel}] Reiniciando sessão: ${reason}`);
  }
}

function getSessionContext(sessionId) {
  if (sessionId === GLOBAL_SESSION_ID) {
    return { userId: undefined, dedicatedWhatsApp: false };
  }

  if (sessionId.startsWith('dedicated-')) {
    return {
      userId: sessionId.slice('dedicated-'.length),
      dedicatedWhatsApp: true,
    };
  }

  return { userId: undefined, dedicatedWhatsApp: false };
}

function scheduleSessionRecovery(sessionId, reason) {
  const session = getSession(sessionId);
  const sessionLabel = getSessionLabel(sessionId);

  if (session.manualDisconnect || session.authRequired || session.recoveryPromise || session.reconnectTimer) {
    return;
  }

  if (isQrAuthenticationPending(session)) {
    console.warn(`⚠️ [${sessionLabel}] Recuperação automática ignorada porque a sessão está aguardando autenticação por QR Code.`);
    return;
  }

  const { userId, dedicatedWhatsApp } = getSessionContext(sessionId);
  clearReconnectTimer(session);

  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    whatsappService.recoverSession(userId, dedicatedWhatsApp, reason)
      .catch((recoveryError) => {
        console.error(`❌ [${sessionLabel}] Falha na recuperação automática:`, recoveryError.message);
      });
  }, WA_AUTO_RECONNECT_DELAY_MS);
}

function markSessionAsDisconnected(sessionId, options = {}) {
  const { preserveQrCode = false } = options;
  const session = getSession(sessionId);
  session.status = preserveQrCode && session.qrCode ? 'qr_ready' : 'disconnected';
  session.client = null;
  clearConnectingState(session);
  if (!preserveQrCode) {
    session.qrCode = null;
  }
}

function handleSessionRuntimeError(sessionId, error, source) {
  const session = getSession(sessionId);
  const sessionLabel = getSessionLabel(sessionId);

  if (!isRetryableWhatsAppError(error)) {
    console.error(`❌ [${sessionLabel}] ${source}:`, error);
    return;
  }

  console.warn(`⚠️ [${sessionLabel}] ${source}: ${error.message}`);

  if (isQrAuthenticationPending(session)) {
    markSessionAsDisconnected(sessionId, { preserveQrCode: true });
    console.warn(`⚠️ [${sessionLabel}] Sessão mantida aguardando QR Code após erro transitório.`);
    return;
  }

  markSessionAsDisconnected(sessionId);
  scheduleSessionRecovery(sessionId, `${source}: ${error.message}`);
}

function bindPuppeteerRuntimeGuards(client, sessionId) {
  const page = client.pupPage;

  if (!page || page[PUPPETEER_GUARD_FLAG]) {
    return;
  }

  page[PUPPETEER_GUARD_FLAG] = true;

  const onRuntimeError = (error) => {
    handleSessionRuntimeError(sessionId, error, 'Erro do Puppeteer');
  };

  page.on('error', onRuntimeError);
  page.on('pageerror', onRuntimeError);
}

function registerProcessGuards() {
  if (processGuardsRegistered) {
    return;
  }

  processGuardsRegistered = true;

  const recoverActiveSessions = (reason) => {
    for (const [sessionId, session] of sessions.entries()) {
      if (session.manualDisconnect || (!session.client && session.status !== 'connecting')) {
        continue;
      }

      markSessionAsDisconnected(sessionId, { preserveQrCode: isQrAuthenticationPending(session) });
      scheduleSessionRecovery(sessionId, reason);
    }
  };

  process.on('unhandledRejection', (reason) => {
    if (!isRecoverableWhatsAppRuntimeError(reason)) {
      return;
    }

    console.warn(`⚠️ Erro assíncrono do WhatsApp interceptado: ${reason.message}`);
    recoverActiveSessions(`erro assíncrono do WhatsApp: ${reason.message}`);
  });

  process.on('uncaughtException', (error) => {
    if (!isRecoverableWhatsAppRuntimeError(error)) {
      console.error('❌ Erro fatal não tratado:', error);
      process.exit(1);
      return;
    }

    console.warn(`⚠️ Erro fatal do WhatsApp interceptado: ${error.message}`);
    recoverActiveSessions(`erro fatal do WhatsApp: ${error.message}`);
  });
}

// Handler de mensagens recebidas (resposta automática). Registrado de fora
// para evitar dependência circular com as rotas/serviços que usam o banco.
let incomingMessageHandler = null;

function serializeWid(wid) {
  if (!wid) {
    return null;
  }
  if (typeof wid === 'string') {
    return wid;
  }
  if (wid._serialized) {
    return wid._serialized;
  }
  // WhatsApp Web renomeou _serialized para $1 em algumas versões.
  if (wid.$1) {
    return wid.$1;
  }
  if (wid.user && wid.server) {
    return `${wid.user}@${wid.server}`;
  }
  return null;
}

const whatsappService = {
  clearSessionCache,
  serializeWid,
  GLOBAL_SESSION_ID,

  setIncomingMessageHandler(handler) {
    incomingMessageHandler = handler;
  },

  getSessionStatusById(sessionId) {
    return getSession(sessionId).status;
  },

  // Envia uma mensagem para um telefone a partir do número do sistema
  // (sessão global). Não força reconexão: se estiver offline, falha.
  async sendToPhoneFromGlobal(phoneDigits, text) {
    const session = getSession(GLOBAL_SESSION_ID);
    markActivity(GLOBAL_SESSION_ID);
    if (!session.client || session.status !== 'connected') {
      throw new Error('WhatsApp do sistema desconectado');
    }

    const client = session.client;
    let chatId = `${phoneDigits}@c.us`;
    let numberId;

    try {
      numberId = await client.getNumberId(phoneDigits);
    } catch (error) {
      // Se a consulta falhar (mudança interna do WhatsApp), tenta o formato padrão.
      numberId = undefined;
    }

    if (numberId === null) {
      throw new Error('Número sem WhatsApp');
    }
    chatId = serializeWid(numberId) || chatId;

    return runWithRetry(`Mensagem direta para ${phoneDigits}`, async () => client.sendMessage(chatId, text));
  },

  /**
   * @param {{ manual?: boolean }} [options] manual = pedido do usuário no painel
   *   (botão conectar). Só ele reabre uma sessão que exige novo QR Code.
   */
  async initialize(userId, dedicatedWhatsApp, options = {}) {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);
    const sessionLabel = getSessionLabel(sessionId);

    if (session.client && session.status === 'connected') {
      return session.client;
    }

    if (session.authRequired && !options.manual) {
      throw new Error(AUTH_REQUIRED_MESSAGE);
    }
    if (options.manual) {
      session.authRequired = false;
    }

    if (session.status === 'connecting') {
      console.log(`⏳ [${sessionLabel}] Já está conectando...`);
      return session.client;
    }

    clearReconnectTimer(session);
    session.manualDisconnect = false;
    session.status = 'connecting';
    session.qrCode = null;
    session.connectingStartedAt = Date.now();

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // Limpa locks orfaos do Chromium antes de cada tentativa de abrir o browser.
        clearChromiumLocks();
        const executablePath = resolveChromeExecutablePath();
        const client = new Client({
          authStrategy: new LocalAuth({
            clientId: sessionId,
            dataPath: './tokens',
          }),
          // Sempre carrega a versao atual do WhatsApp Web. Com o cache 'local'
          // padrao, a lib servia um index.html antigo salvo em .wwebjs_cache
          // (versao fixa 2.3000.1017054665) que o WhatsApp ja nao suporta: a
          // pagina carregava pela metade e o QR Code nunca aparecia.
          webVersionCache: { type: 'none' },
          puppeteer: {
            headless: true,
            protocolTimeout: WA_PROTOCOL_TIMEOUT_MS,
            executablePath,
            args: [
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-accelerated-2d-canvas',
              '--no-first-run',
              '--disable-gpu',
              '--disable-extensions',
              '--disable-default-apps',
              '--disable-background-networking',
              '--disable-component-update',
              '--disable-sync',
              '--mute-audio',
              '--no-default-browser-check',
            ],
          },
        });

        let qrCount = 0;
        client.on('qr', async (qr) => {
          qrCount++;
          // Após 5 QR Codes sem escanear, para a sessão para não vazar memória
          if (qrCount > 5) {
            console.warn(`⚠️ [${sessionLabel}] Limite de QR Codes atingido (${qrCount}). Encerrando sessão para evitar consumo de memória.`);
            markAuthRequired(session, sessionLabel, 'QR Code não foi lido');
            session.status = 'disconnected';
            session.qrCode = null;
            clearConnectingState(session);
            client.destroy().catch(() => {});
            return;
          }
          console.log(`📱 [${sessionLabel}] QR Code gerado! (${qrCount}/5)`);
          try {
            session.qrCode = await qrcode.toDataURL(qr, { width: 300 });
            session.status = 'qr_ready';
            clearConnectingState(session);
          } catch (err) {
            console.error('Erro ao gerar QR image:', err);
            session.qrCode = qr;
            session.status = 'qr_ready';
            clearConnectingState(session);
          }
        });

        client.on('ready', () => {
          console.log(`✅ [${sessionLabel}] WhatsApp conectado!`);
          session.status = 'connected';
          session.qrCode = null;
          session.readyAt = Date.now();
          session.authRequired = false;
          clearConnectingState(session);

          if (client.pupPage) {
            client.pupPage.setDefaultTimeout(WA_PROTOCOL_TIMEOUT_MS);
            client.pupPage.setDefaultNavigationTimeout(WA_PROTOCOL_TIMEOUT_MS);
          }
        });

        client.on('authenticated', () => {
          console.log(`🔐 [${sessionLabel}] WhatsApp autenticado!`);
        });

        client.on('message', (msg) => {
          if (!incomingMessageHandler) {
            return;
          }
          Promise.resolve(incomingMessageHandler({ sessionId, client, msg }))
            .catch((error) => {
              console.error(`❌ [${sessionLabel}] Erro ao processar mensagem recebida:`, error.message);
            });
        });

        client.on('error', (error) => {
          handleSessionRuntimeError(sessionId, error, 'Erro do cliente WhatsApp');
        });

        client.on('auth_failure', (msg) => {
          console.error(`❌ [${sessionLabel}] Falha na autenticação:`, msg);
          markAuthRequired(session, sessionLabel, 'Falha na autenticação');
          session.status = 'qr_ready';
          session.client = null;
          clearConnectingState(session);
        });

        client.on('disconnected', (reason) => {
          console.log(`📡 [${sessionLabel}] Desconectado:`, reason);
          session.client = null;
          clearConnectingState(session);

          if (isQrAuthenticationPending(session)) {
            session.status = 'qr_ready';
            console.warn(`⚠️ [${sessionLabel}] Sessão desconectada aguardando QR Code. A recuperação automática foi pausada até nova autenticação.`);
            return;
          }

          session.status = 'disconnected';
          session.qrCode = null;

          // Aparelho desconectado pelo celular: só volta com um novo QR Code.
          if (['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE'].includes(String(reason))) {
            markAuthRequired(session, sessionLabel, `Sessão encerrada pelo WhatsApp (${reason})`);
            return;
          }

          if (!session.manualDisconnect && !session.authRequired && !session.recycling) {
            clearReconnectTimer(session);
            session.reconnectTimer = setTimeout(() => {
              session.reconnectTimer = null;
              this.recoverSession(userId, dedicatedWhatsApp, `desconectado: ${reason || 'sem motivo'}`)
                .catch((recoveryError) => {
                  console.error(`❌ [${sessionLabel}] Falha na recuperação automática:`, recoveryError.message);
                });
            }, WA_AUTO_RECONNECT_DELAY_MS);
          }
        });

        session.client = client;
        await initializeClientWithTimeout(client);
        bindPuppeteerRuntimeGuards(client, sessionId);
        return client;
      } catch (error) {
        await safeDestroyClient(session.client, sessionLabel);
        session.client = null;
        clearConnectingState(session);

        const shouldRetryInitialization = attempt < 3 && (isSessionProfileLockedError(error) || isRetryableWhatsAppError(error));

        if (shouldRetryInitialization) {
          const retryMessage = attempt === 1
            ? 'Limpando Chrome preso e locks antes de tentar novamente.'
            : 'Forçando novo perfil para gerar um QR Code limpo.';

          console.warn(`⚠️ [${sessionLabel}] Falha ao iniciar WhatsApp. ${retryMessage}`);
          await killStaleSessionProcesses(sessionId, sessionLabel);
          removeSessionLockFiles(sessionId, sessionLabel);

          if (attempt === 2) {
            clearSessionAuthPath(sessionId, sessionLabel);
          }

          continue;
        }

        console.error(`❌ [${sessionLabel}] Erro ao conectar:`, error);
        session.status = 'disconnected';
        throw error;
      }
    }
  },

  async ensureConnected(userId, dedicatedWhatsApp, reason = 'verificação de conexão') {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);

    if (session.client && session.status === 'connected') {
      return session.client;
    }

    if (session.status === 'connecting') {
      try {
        return await waitForConnection(sessionId);
      } catch {
        // Continua para recuperação abaixo.
      }
    }

    // Não resetar a sessão se já está aguardando scan do QR Code — deixar o QR estável.
    // Nem reabrir o Chrome se a sessão perdeu a autenticação (evita loop de QR a cada envio).
    if (isQrAuthenticationPending(session) || session.authRequired) {
      throw new Error(AUTH_REQUIRED_MESSAGE);
    }

    await this.recoverSession(userId, dedicatedWhatsApp, reason);
    return waitForConnection(sessionId);
  },

  async recoverSession(userId, dedicatedWhatsApp, reason = 'recuperação automática') {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);
    const sessionLabel = getSessionLabel(sessionId);

    if (session.recoveryPromise) {
      return session.recoveryPromise;
    }

    if (session.authRequired) {
      throw new Error(AUTH_REQUIRED_MESSAGE);
    }

    session.recoveryPromise = (async () => {
      await resetSession(sessionId, reason);
      await killStaleSessionProcesses(sessionId, sessionLabel);
      removeSessionLockFiles(sessionId, sessionLabel);
      await this.initialize(userId, dedicatedWhatsApp);
      return waitForConnection(sessionId);
    })();

    try {
      return await session.recoveryPromise;
    } finally {
      session.recoveryPromise = null;
    }
  },

  async getClient(userId, dedicatedWhatsApp) {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);
    return session.client;
  },

  async getQRCode(userId, dedicatedWhatsApp) {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);
    return session.qrCode;
  },

  async getStatus(userId, dedicatedWhatsApp) {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);
    return session.status;
  },

  async getGroups(userId, dedicatedWhatsApp) {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);
    markActivity(sessionId);
    let client = await this.ensureConnected(userId, dedicatedWhatsApp, 'listagem de grupos');

    // Aguarda 20s após o ready para os stores internos do WhatsApp carregarem
    const WARMUP_MS = 20000;
    if (session.readyAt && Date.now() - session.readyAt < WARMUP_MS) {
      const wait = WARMUP_MS - (Date.now() - session.readyAt);
      console.log(`⏳ [${getSessionLabel(sessionId)}] Aguardando ${Math.round(wait / 1000)}s de aquecimento antes de listar grupos...`);
      await delay(wait);
    }

    // Leitura direta da coleção interna do WhatsApp Web, sem chamar getChatModel/getChats
    // que usam WAWebLidMigrationUtils.toPn e groupMetadata.update() — fontes do erro r:r
    let groups;

    try {
      groups = await runWithRetry('Listagem de grupos do WhatsApp', async () => {
        return client.pupPage.evaluate(() => {
          try {
            const chats = window.require('WAWebCollections').Chat.getModelsArray();
            return chats
              .filter(c => c.id && c.id._serialized && c.id._serialized.endsWith('@g.us'))
              .map(c => ({
                id: c.id._serialized,
                name: c.formattedTitle || c.name || c.id._serialized,
                participants: c.groupMetadata && c.groupMetadata.participants
                  ? c.groupMetadata.participants.length
                  : 0,
              }));
          } catch (e) {
            throw new Error('WA_COLLECTION_ERROR: ' + (e && e.message ? e.message : String(e)));
          }
        });
      });
    } catch (error) {
      if (!isRetryableWhatsAppError(error)) {
        throw error;
      }

      try {
        client = await this.recoverSession(userId, dedicatedWhatsApp, `falha ao listar grupos: ${error.message}`);
        groups = await runWithRetry('Listagem de grupos após reconexão', async () => {
          return client.pupPage.evaluate(() => {
            const chats = window.require('WAWebCollections').Chat.getModelsArray();
            return chats
              .filter(c => c.id && c.id._serialized && c.id._serialized.endsWith('@g.us'))
              .map(c => ({
                id: c.id._serialized,
                name: c.formattedTitle || c.name || c.id._serialized,
                participants: c.groupMetadata && c.groupMetadata.participants
                  ? c.groupMetadata.participants.length
                  : 0,
              }));
          });
        });
      } catch (recoveryError) {
        throw recoveryError;
      }
    }

    return groups || [];
  },

  async sendText(userId, groupId, text) {
    markActivity(await resolveSessionId(userId));
    let client = await this.ensureConnected(userId, undefined, `envio de texto para ${groupId}`);

    try {
      return await runWithRetry(`Envio de texto para ${groupId}`, async () => {
        return client.sendMessage(groupId, text);
      });
    } catch (error) {
      if (!isRetryableWhatsAppError(error)) {
        throw error;
      }

      client = await this.recoverSession(userId, undefined, `falha ao enviar texto para ${groupId}: ${error.message}`);
      return runWithRetry(`Envio de texto para ${groupId} após reconexão`, async () => {
        return client.sendMessage(groupId, text);
      });
    }
  },

  async sendImage(userId, groupId, imageUrl, caption) {
    markActivity(await resolveSessionId(userId));
    let client = await this.ensureConnected(userId, undefined, `envio de imagem para ${groupId}`);
    const media = await MessageMedia.fromUrl(imageUrl, { unsafeMime: true });

    try {
      return await runWithRetry(`Envio de imagem para ${groupId}`, async () => {
        return client.sendMessage(groupId, media, { caption: caption || '' });
      });
    } catch (error) {
      if (!isRetryableWhatsAppError(error)) {
        throw error;
      }

      client = await this.recoverSession(userId, undefined, `falha ao enviar imagem para ${groupId}: ${error.message}`);
      return runWithRetry(`Envio de imagem para ${groupId} após reconexão`, async () => {
        return client.sendMessage(groupId, media, { caption: caption || '' });
      });
    }
  },

  async postStatus(userId, { imageUrl, caption, text }) {
    markActivity(await resolveSessionId(userId));
    const STATUS_JID = 'status@broadcast';
    let client = await this.ensureConnected(userId, undefined, 'publicação no status');

    const doPost = async () => {
      if (imageUrl) {
        const media = await MessageMedia.fromUrl(imageUrl, { unsafeMime: true });
        return client.sendMessage(STATUS_JID, media, { caption: caption || '', sendSeen: false });
      }
      return client.sendMessage(STATUS_JID, text || '', { sendSeen: false });
    };

    try {
      return await runWithRetry('Publicação no status', doPost);
    } catch (error) {
      if (!isRetryableWhatsAppError(error)) {
        throw error;
      }

      client = await this.recoverSession(userId, undefined, `falha ao publicar no status: ${error.message}`);
      return runWithRetry('Publicação no status após reconexão', doPost);
    }
  },

  async disconnect(userId, dedicatedWhatsApp) {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);
    session.manualDisconnect = true;
    clearReconnectTimer(session);
    if (session.client) {
      await safeDestroyClient(session.client, getSessionLabel(sessionId));
      session.client = null;
    }
    session.status = 'disconnected';
    session.qrCode = null;
    clearConnectingState(session);
  },

  async logout(userId, dedicatedWhatsApp) {
    const sessionId = await resolveSessionId(userId, dedicatedWhatsApp);
    const session = getSession(sessionId);
    const sessionLabel = getSessionLabel(sessionId);
    session.manualDisconnect = true;
    clearReconnectTimer(session);

    if (session.client) {
      // Destroying the browser and clearing LocalAuth data is enough to force a fresh login.
      // Calling client.logout() has been crashing the backend with TargetCloseError.
      await safeDestroyClient(session.client, sessionLabel);
      session.client = null;
    }
    session.status = 'disconnected';
    session.qrCode = null;
    clearConnectingState(session);

    // Apagar a pasta usada pelo LocalAuth para forçar nova autenticação.
    const authPath = getSessionAuthPath(sessionId);
    try {
      if (fs.existsSync(authPath)) {
        fs.rmSync(authPath, { recursive: true, force: true });
        console.log(`Sessão local removida [${sessionLabel}]`);
      }
    } catch (e) {
      console.error(`Erro ao remover sessão local [${sessionLabel}]:`, e);
    }
  },

  /** Reinicia o Chrome das sessões conectadas há muito tempo e ociosas (mantém o login). */
  async recycleIdleSessions() {
    for (const [sessionId, session] of sessions.entries()) {
      const sessionLabel = getSessionLabel(sessionId);
      const connectedFor = session.readyAt ? Date.now() - session.readyAt : 0;
      const idleFor = Date.now() - (session.lastActivityAt || 0);
      if (
        session.status !== 'connected' ||
        !session.client ||
        session.recoveryPromise ||
        session.recycling ||
        connectedFor < WA_RECYCLE_AFTER_MS ||
        idleFor < WA_RECYCLE_IDLE_MS
      ) {
        continue;
      }

      const { userId, dedicatedWhatsApp } = getSessionContext(sessionId);
      session.recycling = true;
      console.log(`♻️ [${sessionLabel}] Reciclando o navegador após ${Math.round(connectedFor / 3600000)}h conectado (libera memória, mantém o login).`);
      try {
        await this.recoverSession(userId, dedicatedWhatsApp, 'reciclagem preventiva de memória');
        console.log(`♻️ [${sessionLabel}] Navegador reciclado.`);
      } catch (error) {
        console.warn(`⚠️ [${sessionLabel}] Reciclagem não concluída: ${error.message}`);
      } finally {
        session.recycling = false;
      }
    }
  },

  getAllSessions() {
    return Array.from(sessions.entries()).map(([sessionId, session]) => ({
      userId: sessionId,
      status: session.status,
    }));
  },
};

registerProcessGuards();

if (WA_RECYCLE_AFTER_MS > 0) {
  const recycleTimer = setInterval(() => {
    whatsappService.recycleIdleSessions().catch((error) => {
      console.error('❌ Erro na reciclagem de sessões:', error.message);
    });
  }, WA_RECYCLE_CHECK_MS);
  recycleTimer.unref();
}

module.exports = whatsappService;
