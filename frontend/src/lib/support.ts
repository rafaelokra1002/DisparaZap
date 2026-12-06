// Número do WhatsApp de suporte (só dígitos, com 55 + DDD).
export const SUPPORT_WHATSAPP = '5571999504584';

// Link wa.me com mensagem pronta dizendo quem é o cliente.
export function getSupportWhatsAppUrl(): string | null {
  if (!SUPPORT_WHATSAPP) return null;

  let who = '';
  try {
    const raw = localStorage.getItem('disparazap_user');
    const user = raw ? JSON.parse(raw) : null;
    if (user?.name) {
      who = ` Meu nome é ${user.name}.`;
    }
  } catch {}

  const text = `Oi! Estou com uma dúvida no DisparaZap.${who}`;
  return `https://wa.me/${SUPPORT_WHATSAPP}?text=${encodeURIComponent(text)}`;
}
