// Operational alerts for the system admin only (e.g. OpenAI out of credits).
// Goes to ADMIN_ALERT_PHONE — never to sellers, the sellers group or leads.
import prisma from '../db/prisma.js';
import { evolutionClient } from '../whatsapp/evolution.client.js';

/** Comma-separated admin phones, digits only (e.g. 5511999999999). */
function adminPhones(): string[] {
  return (process.env.ADMIN_ALERT_PHONE ?? '')
    .split(',')
    .map((p) => p.replace(/\D/g, ''))
    .filter((p) => p.length >= 10);
}

/** Send a WhatsApp text to every admin phone. Never throws. */
export async function sendAdminAlert(text: string): Promise<boolean> {
  const phones = adminPhones();
  if (phones.length === 0) {
    console.log(JSON.stringify({ level: 'warn', msg: '[admin-alert] ADMIN_ALERT_PHONE not set, alert not sent', text }));
    return false;
  }
  try {
    const instance = await prisma.whatsAppInstance.findFirst({
      where: { status: 'connected', provider: 'evolution' },
      orderBy: { createdAt: 'asc' },
    });
    if (!instance) {
      console.log(JSON.stringify({ level: 'warn', msg: '[admin-alert] No connected Evolution instance, alert not sent', text }));
      return false;
    }
    let sent = false;
    for (const phone of phones) {
      try {
        await evolutionClient.sendText(instance.name, phone, text);
        sent = true;
      } catch (err) {
        console.log(JSON.stringify({
          level: 'error', msg: '[admin-alert] Send failed', phone,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
    return sent;
  } catch (err) {
    console.log(JSON.stringify({
      level: 'error', msg: '[admin-alert] Failed', error: err instanceof Error ? err.message : String(err),
    }));
    return false;
  }
}
