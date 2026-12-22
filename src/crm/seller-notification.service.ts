import prisma from '../db/prisma.js';
import { evolutionClient } from '../whatsapp/evolution.client.js';
import { getEvolutionSender } from '../whatsapp/evolution-sender.js';
import { getActiveAgent, isVehicleUrl } from '../agent/agent.prompts.js';
import { getFollowupQueue, getSellerNotificationQueue } from '../queue/queues.js';
import { cleanVehicleUrl, phoneKey, vehicleKey } from './vehicle-url.js';
import { alreadySentTo, type SentRow } from './seller-dedupe.js';
import { extractAdId } from '../scraper/scraper.service.js';
import { CloudApiAdapter } from '../whatsapp/adapters/cloud-api.adapter.js';
import { SELLER_NOTIFICATION_DELAY_MS, type SellerNotificationJobData } from '../queue/jobs/seller-notification.job.js';

const LEADS_API_URL = 'https://dhqmwf73sb.execute-api.us-east-1.amazonaws.com/prd/advertisementLeads';
const LEADS_API_TIMEOUT_MS = 10000;
const DEFAULT_SELLERS_GROUP_JID = '120363407856533645@g.us';

interface LeadsApiResponse {
  customer: {
    name: string;
    phone: string;
    email: string;
    fantasyName: string;
    companyName: string;
  };
  lead: {
    id: number;
    advertisementId: number;
  };
}

/** Seller contact fields shared by the leads API and the store lookup. */
interface SellerContact {
  name?: string | null;
  fantasyName?: string | null;
  phone?: string | null;
  email?: string | null;
}

const STORE_API_URL = 'https://dhqmwf73sb.execute-api.us-east-1.amazonaws.com/prd/user';

/**
 * Extract the store (user) id from an autoscar store page URL:
 * autoscar.com.br/loja/{uf}/{cidade}/{slug}/{id}[/]
 */
export function extractStoreId(url: string | null | undefined): string | null {
  const m = url?.split(/[?#]/)[0].match(/autoscar\.com\.br\/loja\/[^/]+\/[^/]+\/[^/]+\/(\d+)\/?$/i);
  return m ? m[1] : null;
}

/**
 * Resolve the store behind a store page URL via the read-only user endpoint.
 * Used when the lead came from a store page (no specific ad), where the leads
 * API returns no customer. Prefers the store's WhatsApp number (the template
 * is a WhatsApp message), falling back to its phone.
 */
async function resolveStoreSeller(url: string, leadId: string): Promise<SellerContact | null> {
  const storeId = extractStoreId(url);
  if (!storeId) return null;
  try {
    const res = await fetch(`${STORE_API_URL}/${storeId}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(LEADS_API_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.log(JSON.stringify({ level: 'warn', msg: '[seller-notify] store lookup failed', leadId, storeId, status: res.status }));
      return null;
    }
    const u = await res.json() as { name?: string; fantasyName?: string; phone?: string; whatsapp?: string; email?: string };
    const phone = u.whatsapp?.trim() || u.phone?.trim() || null;
    if (!phone && !u.email) return null;
    console.log(JSON.stringify({
      level: 'info',
      msg: '[seller-notify] seller resolved from store page',
      leadId,
      storeId,
      sellerName: u.fantasyName || u.name,
    }));
    return { name: u.name, fantasyName: u.fantasyName, phone, email: u.email };
  } catch (err) {
    console.log(JSON.stringify({
      level: 'error',
      msg: '[seller-notify] store lookup error',
      leadId,
      storeId,
      error: err instanceof Error ? err.message : String(err),
    }));
    return null;
  }
}

const AD_API_URL = 'https://dhqmwf73sb.execute-api.us-east-1.amazonaws.com/prd/advertisement';

/**
 * Descobre o vendedor de um link só com leitura (GET). Nunca usar
 * POST /advertisementLeads para consultar: ele registra um lead de verdade.
 * Devolve null quando o anúncio ou a loja não existe; lança erro se a API falhar.
 */
export async function lookupSellerReadOnly(
  rawUrl: string,
): Promise<(SellerContact & { companyName?: string | null }) | null> {
  const url = cleanVehicleUrl(rawUrl);
  if (extractStoreId(url)) return resolveStoreSeller(url, 'consulta');
  const adId = extractAdId(url);
  if (!adId) return null;
  const res = await fetch(`${AD_API_URL}/${adId}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(LEADS_API_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Autoscar API returned ${res.status}`);
  const { user } = await res.json() as {
    user?: SellerContact & { companyName?: string; whatsapp?: string };
  };
  if (!user) return null;
  return { ...user, phone: user.phone || user.whatsapp || null };
}

/**
 * Send lead data to the autoscar leads API and get seller info back.
 */
async function sendLeadToApi(leadPhone: string, leadName: string, vehicleUrl: string): Promise<LeadsApiResponse | null> {
  try {
    // Remove emojis and special unicode characters that may cause API issues
    const sanitizedName = leadName.replace(/[\u{1F300}-\u{1F9FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|[\u{1F600}-\u{1F64F}]|[\u{1F680}-\u{1F6FF}]/gu, '').trim();

    const res = await fetch(LEADS_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        leadPhone: leadPhone.replace(/\D/g, ''),
        leadName: sanitizedName || leadName,
        link: cleanVehicleUrl(vehicleUrl),
      }),
      signal: AbortSignal.timeout(LEADS_API_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.log(JSON.stringify({
        level: 'warn',
        msg: '[seller-notify] leads API returned error',
        status: res.status,
      }));
      return null;
    }

    const data = await res.json() as LeadsApiResponse;
    console.log(JSON.stringify({
      level: 'info',
      msg: '[seller-notify] leads API success',
      sellerPhone: data.customer?.phone,
      sellerName: data.customer?.fantasyName,
    }));
    return data;
  } catch (err) {
    console.log(JSON.stringify({
      level: 'error',
      msg: '[seller-notify] leads API failed',
      error: err instanceof Error ? err.message : String(err),
    }));
    return null;
  }
}

const SHORT_LINK_BASE = 'https://autoscar.com.br/carros/';

/**
 * Build the short-form vehicle URL for the sellers group. Uses the trigger
 * code registered on the agent when possible, and falls back to the numeric
 * ID at the end of the autoscar URL.
 */
function buildShortVehicleUrl(
  vehicleUrl: string | null | undefined,
  triggerUrls: string[] | undefined,
  triggerCodes: string[] | undefined,
): string | null {
  const url = vehicleUrl?.trim();
  if (!url) return null;

  // A /loja/ link identifies the store, not a vehicle. Preserve it exactly
  // instead of treating its trailing store ID as a vehicle ID.
  if (/autoscar\.com\.br\/loja\//i.test(url)) return url;

  // 1. Match against configured trigger URLs to use the exact registered code
  if (triggerUrls && triggerCodes) {
    for (let i = 0; i < triggerUrls.length; i++) {
      const trigger = triggerUrls[i]?.trim();
      const code = triggerCodes[i]?.trim();
      if (trigger && code && trigger === url) {
        return `${SHORT_LINK_BASE}${code}`;
      }
    }
  }

  // 2. Fall back to the last numeric path segment (autoscar puts the vehicle
  // ID at the tail of the URL, after the brand/model/version).
  const segments = url.split(/[/?#]/).filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (/^\d{3,}$/.test(segments[i])) return `${SHORT_LINK_BASE}${segments[i]}`;
  }

  // 3. Last resort: original URL
  return url;
}

function publicCrmUrl(): string {
  return (
    process.env.PUBLIC_URL ||
    process.env.FRONTEND_PUBLIC_URL ||
    'https://autoscar.crmupx.com'
  ).replace(/\/+$/, '');
}

/**
 * Send seller notification via Cloud API using approved template.
 * Template: novo_lead_veiculo
 * Variables: {{1}}=cliente, {{2}}=telefone, {{3}}=veiculo, {{4}}=link
 */
async function sendCloudApiSellerNotification(
  phoneNumber: string,
  leadName: string,
  leadPhone: string,
  vehicleDescription: string,
  vehicleUrl: string,
): Promise<boolean> {
  const cloudInstance = await prisma.whatsAppInstance.findFirst({
    where: { provider: 'cloud_api', status: 'connected' },
  });

  if (!cloudInstance?.accessToken || !cloudInstance?.phoneNumberId) {
    console.log(JSON.stringify({
      level: 'warn',
      msg: '[seller-notify] Cloud API instance not found or missing credentials',
    }));
    return false;
  }

  console.log(JSON.stringify({
    level: 'info',
    msg: '[seller-notify] Sending Cloud API template',
    to: phoneNumber,
    leadName,
    leadPhone,
    vehicleDescription,
    vehicleUrl,
  }));

  try {
    const adapter = new CloudApiAdapter({
      accessToken: cloudInstance.accessToken,
      phoneNumberId: cloudInstance.phoneNumberId,
    });

    await adapter.sendTemplate(phoneNumber, 'novo_lead_veiculo', 'pt_BR', [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: leadName },
          { type: 'text', text: leadPhone },
          { type: 'text', text: vehicleDescription },
          { type: 'text', text: vehicleUrl },
        ],
      },
    ]);

    console.log(JSON.stringify({
      level: 'info',
      msg: '[seller-notify] Cloud API template sent',
      to: phoneNumber,
      template: 'novo_lead_veiculo',
    }));

    return true;
  } catch (err) {
    console.log(JSON.stringify({
      level: 'error',
      msg: '[seller-notify] Cloud API template failed',
      to: phoneNumber,
      error: err instanceof Error ? err.message : String(err),
    }));
    return false;
  }
}

/**
 * Normalize a configured destination into an Evolution-ready recipient:
 *  - anything containing '@' (group ...@g.us or contact JID) → used as-is
 *  - otherwise → stripped to digits and treated as a phone number; Evolution
 *    accepts a bare international number (e.g. 5531999999999)
 *  - Brazilian numbers starting with 0 (e.g. 034999714473) get 55 prefix
 */
export function normalizeDestination(raw: string | null | undefined): string | null {
  const v = raw?.trim();
  if (!v) return null;
  if (v.includes('@')) return v;
  let digits = v.replace(/\D/g, '');
  if (digits.length < 8) return null;
  // Brazilian number starting with 0 (e.g. 034999714473) → add 55 and remove leading 0
  if (digits.startsWith('0') && digits.length >= 10 && digits.length <= 12) {
    digits = '55' + digits.slice(1);
  }
  // Brazilian number without country code (10-11 digits) → add 55
  if (digits.length >= 10 && digits.length <= 11 && !digits.startsWith('55')) {
    digits = '55' + digits;
  }
  return digits;
}

/**
 * Build a complete summary of a lead for the sellers group notification.
 * Includes all known fields, vehicle link, and a direct link to the CRM
 * conversation so the seller can jump straight in.
 */
export async function buildLeadSummary(
  leadId: string,
  sellerName?: string | null,
): Promise<string> {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    include: {
      stage: true,
      conversation: true,
      // Only include "ai" notes — these are conversation/interest summaries.
      // Internal automation notes use type "system" and stay out of the group.
      notes: {
        where: { type: 'ai' },
        orderBy: { createdAt: 'desc' },
        take: 3,
      },
    },
  });
  if (!lead) throw new Error(`Lead ${leadId} not found`);

  const agent = await getActiveAgent().catch(() => null);
  const shortUrl = buildShortVehicleUrl(
    lead.vehicleUrl,
    agent?.triggerVehicleUrls,
    agent?.triggerVehicleCodes,
  );

  const lines: string[] = [];

  // Header
  lines.push('📣 *LEAD DO PORTAL AUTOSCAR*');
  if (sellerName) {
    lines.push(`🏪 Loja: ${sellerName}`);
  }
  lines.push('');
  lines.push('🟢 LEAD QUALIFICADO');
  lines.push('');

  // Lead info
  lines.push(`👤 Nome: ${lead.name?.trim() || 'não informado'}`);
  const displayPhone =
    lead.contactPhone?.trim() ||
    (lead.phone.startsWith('web:') ? 'não informado' : lead.phone);
  lines.push(`📞 Telefone: ${displayPhone}`);
  lines.push(`📍 Cidade: ${lead.city?.trim() || 'não informada'}`);
  lines.push(`🚗 Veículo: ${shortUrl || 'não informado'}`);
  // Paid-traffic tag: present only when the lead arrived via an ad whose
  // pre-filled message carried a campaign code. 📢 avoids colliding with the
  // 📣 header above.
  if (lead.campaignCode) {
    lines.push(`📢 Campanha: ${lead.campaignCode}`);
  }
  if (lead.utmSource === 'whatsapp' && lead.utmMedium === 'grupo') {
    lines.push('👥 Origem: grupo de ofertas AutosCar');
  }
  // Meta click-to-WhatsApp ad that opened the chat.
  if (lead.adSourceId || lead.adHeadline) {
    lines.push(`📱 Anúncio Meta: ${lead.adHeadline?.trim() || lead.adSourceId}`);
  }

  // Interest notes
  if (lead.notes.length > 0) {
    lines.push('');
    lines.push('📝 Interesse do lead:');
    for (const note of lead.notes) {
      const snippet = note.content.length > 160 ? note.content.slice(0, 157) + '...' : note.content;
      lines.push(`• ${snippet}`);
    }
  }

  // CRM link
  if (lead.conversation) {
    lines.push('');
    lines.push(`💬 Conversa: ${publicCrmUrl()}/inbox?conversation=${lead.conversation.id}`);
  }

  return lines.join('\n');
}

/**
 * Schedule a seller notification with a 3-minute delay.
 * This allows the conversation to complete before notifying the seller.
 * If the vehicle URL changes before the delay, the notification is skipped
 * and a new one will be scheduled for the new vehicle.
 */
export async function scheduleSellerNotification(
  leadId: string,
  opts: { reason?: string } = {},
): Promise<{ scheduled: boolean; reason?: string }> {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { id: true, vehicleUrl: true, sellerNotifiedAt: true, name: true, phone: true, contactPhone: true },
  });

  if (!lead) {
    return { scheduled: false, reason: 'lead not found' };
  }

  // Check if already notified for this vehicle
  if (lead.sellerNotifiedAt) {
    console.log(JSON.stringify({
      level: 'info',
      msg: '[seller-notify] Already notified, skipping schedule',
      leadId,
      sellerNotifiedAt: lead.sellerNotifiedAt,
    }));
    return { scheduled: false, reason: 'already notified' };
  }

  // Check if lead has required data
  const hasUsablePhone = !!(
    lead.contactPhone?.trim() ||
    (lead.phone && !lead.phone.startsWith('web:'))
  );
  if (!lead.name?.trim() || !hasUsablePhone) {
    console.log(JSON.stringify({
      level: 'info',
      msg: '[seller-notify] Missing name or phone, skipping schedule',
      leadId,
      hasName: !!lead.name?.trim(),
      hasPhone: hasUsablePhone,
    }));
    return { scheduled: false, reason: 'missing name or phone' };
  }

  const queue = getSellerNotificationQueue();
  const jobId = `seller-notify-${leadId}`;

  // Remove any existing job for this lead (in case vehicle changed)
  try {
    const existingJob = await queue.getJob(jobId);
    if (existingJob) {
      await existingJob.remove();
      console.log(JSON.stringify({
        level: 'info',
        msg: '[seller-notify] Removed existing scheduled job',
        leadId,
        jobId,
      }));
    }
  } catch {
    // Job doesn't exist, that's fine
  }

  // Schedule new notification
  const jobData: SellerNotificationJobData = {
    leadId,
    vehicleUrl: lead.vehicleUrl,
    reason: opts.reason,
  };

  await queue.add(jobId, jobData, {
    jobId,
    delay: SELLER_NOTIFICATION_DELAY_MS,
    removeOnComplete: true,
    removeOnFail: false,
  });

  console.log(JSON.stringify({
    level: 'info',
    msg: '[seller-notify] Scheduled notification with delay',
    leadId,
    vehicleUrl: lead.vehicleUrl,
    delayMs: SELLER_NOTIFICATION_DELAY_MS,
    jobId,
  }));

  return { scheduled: true };
}

interface DeliveryContent {
  leadName: string | null;
  leadDisplayPhone: string | null;
  vehicleDescription: string;
  vehicleLink: string;
  summary: string;
  /** Instance used for phone destinations when the Cloud API template fails. */
  phoneInstance: { name: string; provider: string } | null;
}

/**
 * Deliver one lead to one destination. Phones get the Cloud API template
 * first; groups (and phones whose template failed) get the text summary via
 * Evolution — Cloud API can't post to groups. Throws when nothing was sent.
 */
async function deliverToDestination(
  leadId: string,
  dest: string,
  c: DeliveryContent,
): Promise<'cloud_api' | 'evolution'> {
  const isGroup = dest.includes('@');
  console.log(JSON.stringify({
    level: 'info',
    msg: '[seller-notify] Attempting to send to destination',
    leadId,
    dest,
    isGroup,
  }));

  if (!isGroup && c.leadName && c.leadDisplayPhone) {
    const cloudSent = await sendCloudApiSellerNotification(
      dest, c.leadName, c.leadDisplayPhone, c.vehicleDescription, c.vehicleLink,
    );
    console.log(JSON.stringify({ level: 'info', msg: '[seller-notify] Cloud API result', leadId, dest, cloudSent }));
    if (cloudSent) return 'cloud_api';
  }

  const instanceToUse = isGroup
    ? await getEvolutionSender()
    : c.phoneInstance;
  if (!instanceToUse) {
    throw new Error(isGroup ? 'No Evolution API instance for groups' : 'No WhatsApp instance');
  }

  console.log(JSON.stringify({
    level: 'info',
    msg: '[seller-notify] Using Evolution API fallback',
    leadId,
    dest,
    instanceName: instanceToUse.name,
    provider: instanceToUse.provider,
  }));
  await evolutionClient.sendText(instanceToUse.name, dest, c.summary);
  console.log(JSON.stringify({ level: 'info', msg: '[seller-notify] Evolution API success', leadId, dest }));
  return 'evolution';
}

interface HistoryRow extends SentRow {
  sellerName: string | null;
  sellerPhone: string | null;
  sellerEmail: string | null;
}

/** Envios (e falhas) deste telefone, em qualquer lead do CRM, do mais novo ao mais antigo. */
async function sentHistory(phone: string): Promise<HistoryRow[]> {
  const tail = (phoneKey(phone) ?? '').slice(-8);
  if (!tail) return [];
  return prisma.$queryRaw<HistoryRow[]>`
    SELECT "leadPhone", "vehicleUrl", "destinationType", status, "sellerName", "sellerPhone", "sellerEmail"
    FROM "SellerNotificationLog"
    WHERE right(regexp_replace("leadPhone", '[^0-9]', '', 'g'), 8) = ${tail}
    ORDER BY "createdAt" DESC
  `;
}

export interface NotifyResult {
  sent: boolean;
  /** Este telefone já tinha sido enviado com este mesmo veículo. */
  duplicate?: boolean;
  reason?: string;
}

const LOCK_MS = 3 * 60 * 1000;

/**
 * Envia o lead ao vendedor e ao grupo geral, uma única vez por telefone +
 * veículo. O mesmo telefone só é enviado de novo se o veículo for outro.
 * A trava no Redis evita dois envios quando a IA e a fila disparam juntas.
 */
export async function notifySellersGroupForLead(
  leadId: string,
  opts: { reason?: string; force?: boolean } = {},
): Promise<NotifyResult> {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { phone: true, contactPhone: true, vehicleUrl: true },
  });
  if (!lead) return { sent: false, reason: 'lead not found' };
  const who = phoneKey(lead.contactPhone?.trim() || lead.phone) ?? leadId;
  const key = `seller-notify-lock:${who}|${vehicleKey(lead.vehicleUrl) ?? 'sem-veiculo'}`;

  let locked = false;
  const redis = await Promise.race([
    getSellerNotificationQueue().client.catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 3000)),
  ]);
  if (redis) {
    try {
      locked = (await redis.set(key, leadId, 'PX', LOCK_MS, 'NX')) === 'OK';
      if (!locked) {
        console.log(JSON.stringify({ level: 'info', msg: '[seller-notify] send already in progress, skipping', leadId }));
        return { sent: false, reason: 'envio deste lead já está em andamento' };
      }
    } catch { /* sem Redis: o histórico ainda barra a repetição */ }
  }
  try {
    return await sendLeadToSellers(leadId, opts);
  } finally {
    if (locked && redis) await redis.del(key).catch(() => {});
  }
}

async function sendLeadToSellers(
  leadId: string,
  opts: { reason?: string; force?: boolean },
): Promise<NotifyResult> {
  console.log(JSON.stringify({
    level: 'info',
    msg: '[seller-notify] START - notifySellersGroupForLead called',
    leadId,
    opts,
  }));

  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { sent: false, reason: 'lead not found' };

  // HARD GATE — single chokepoint for every path (agent tool, post-turn,
  // reengagement, manual endpoint). NEVER notify the seller without BOTH a
  // name AND a usable phone. `force` does NOT bypass this.
  const hasUsablePhone = !!(
    lead.contactPhone?.trim() ||
    (lead.phone && !lead.phone.startsWith('web:'))
  );
  if (!lead.name?.trim() || !hasUsablePhone) {
    console.log(JSON.stringify({
      level: 'info',
      msg: '[seller-notify] blocked — missing name or phone',
      leadId,
      hasName: Boolean(lead.name?.trim()),
      hasPhone: hasUsablePhone,
    }));
    return { sent: false, reason: 'missing name or phone' };
  }

  // Regra de repetição: vale para todos os caminhos (IA, fila, envio manual) e
  // vem antes da API de leads, que registraria o lead de novo.
  const history = await sentHistory(lead.contactPhone?.trim() || lead.phone);
  const done = alreadySentTo(
    history,
    lead.contactPhone?.trim() || lead.phone,
    lead.vehicleUrl,
  );
  const duplicate = async (): Promise<NotifyResult> => {
    console.log(JSON.stringify({
      level: 'info',
      msg: '[seller-notify] duplicate blocked — same phone and vehicle already sent',
      leadId,
      vehicle: vehicleKey(lead.vehicleUrl),
      reason: opts.reason,
    }));
    if (!lead.sellerNotifiedAt) {
      await prisma.lead.update({ where: { id: leadId }, data: { sellerNotifiedAt: new Date() } });
    }
    await getFollowupQueue().remove(`followup-${lead.phone}`).catch(() => {});
    return { sent: false, duplicate: true, reason: 'lead já enviado para este veículo' };
  };
  if (done.group && (done.seller || !isVehicleUrl(lead.vehicleUrl))) return duplicate();

  const instance = await prisma.whatsAppInstance.findFirst({
    where: { status: 'connected' },
    orderBy: { createdAt: 'asc' },
  });
  if (!instance) return { sent: false, reason: 'no connected whatsapp instance' };

  const agent = await getActiveAgent().catch(() => null);

  // Send lead to API and get seller info
  let vehicleSellerPhone: string | null = null;
  let vehicleSellerName: string | null = null;
  const leadPhone = lead.contactPhone?.trim() || lead.phone;

  // Validate vehicle URL before sending to API
  const hasValidVehicleUrl = isVehicleUrl(lead.vehicleUrl);
  if (lead.vehicleUrl?.trim() && !hasValidVehicleUrl) {
    console.log(JSON.stringify({
      level: 'warn',
      msg: '[seller-notify] vehicle URL may be invalid (not a vehicle-specific URL)',
      leadId,
      vehicleUrl: lead.vehicleUrl,
      hint: 'Expected URL format: autoscar.com.br/carros/... or autoscar.com.br/comprar/...',
    }));
  }

  // Track if we should use a mapped group instead of direct phone
  let sellerGroupJid: string | null = null;
  let sellerGroupName: string | null = null;
  let vehicleSellerEmail: string | null = null;

  if (hasValidVehicleUrl && lead.name?.trim() && leadPhone) {
    // Nova tentativa após falha: o vendedor já é conhecido e o lead já está na
    // API, então não registra de novo.
    const known = history.find((r) =>
      phoneKey(r.leadPhone) === phoneKey(leadPhone) &&
      vehicleKey(r.vehicleUrl) === vehicleKey(lead.vehicleUrl) &&
      (r.sellerPhone || r.sellerEmail));
    let customer: SellerContact | null = known
      ? { name: known.sellerName, phone: known.sellerPhone, email: known.sellerEmail }
      : null;
    if (!customer) {
      const apiResult = await sendLeadToApi(leadPhone, lead.name, lead.vehicleUrl!);
      if (apiResult?.customer && (apiResult.customer.phone || apiResult.customer.email)) {
        customer = apiResult.customer;
      }
    }
    // Store-page leads (/loja/...) have no ad, so the leads API returns no
    // customer. Resolve the store itself so the lead goes to that store
    // instead of only the generic default group.
    if (!customer) {
      customer = await resolveStoreSeller(lead.vehicleUrl!, leadId);
    }
    if (customer) {
      vehicleSellerPhone = normalizeDestination(customer.phone);
      vehicleSellerEmail = customer.email?.trim().toLowerCase() || null;
      vehicleSellerName = customer.fantasyName?.trim() || customer.name?.trim() || null;
      console.log(JSON.stringify({
        level: 'info',
        msg: '[seller-notify] seller found for vehicle',
        leadId,
        vehicleUrl: lead.vehicleUrl,
        sellerPhone: vehicleSellerPhone,
        sellerEmail: vehicleSellerEmail,
        sellerName: vehicleSellerName,
      }));

      // Check if this seller has a mapped group
      // Priority: email first (more specific), then phone
      let groupMapping = null;

      // 1. Try to find by email first (more specific)
      if (vehicleSellerEmail) {
        groupMapping = await prisma.sellerGroupMapping.findUnique({
          where: { sellerEmail: vehicleSellerEmail },
        });
        if (groupMapping) {
          console.log(JSON.stringify({
            level: 'info',
            msg: '[seller-notify] Found group mapping by email',
            leadId,
            sellerEmail: vehicleSellerEmail,
          }));
        }
      }

      // 2. Fall back to phone if no email mapping found
      if (!groupMapping && vehicleSellerPhone) {
        groupMapping = await prisma.sellerGroupMapping.findFirst({
          where: { sellerPhone: vehicleSellerPhone },
        });
        if (groupMapping) {
          console.log(JSON.stringify({
            level: 'info',
            msg: '[seller-notify] Found group mapping by phone',
            leadId,
            sellerPhone: vehicleSellerPhone,
          }));
        }
      }

      if (groupMapping) {
        sellerGroupJid = groupMapping.groupJid;
        sellerGroupName = groupMapping.groupName;
        console.log(JSON.stringify({
          level: 'info',
          msg: '[seller-notify] Using mapped group for seller',
          leadId,
          sellerPhone: vehicleSellerPhone,
          sellerEmail: vehicleSellerEmail,
          sellerName: vehicleSellerName,
          groupJid: sellerGroupJid,
          groupName: groupMapping.groupName,
        }));
      }
    } else {
      console.log(JSON.stringify({
        level: 'warn',
        msg: '[seller-notify] no seller found for vehicle URL',
        leadId,
        vehicleUrl: lead.vehicleUrl,
      }));
    }
  }

  // Build destinations
  // If seller has a mapped group, use the group instead of direct phone
  // Determine the seller destination. A mapped group is authoritative; when
  // the API identifies a seller without a group mapping, notify that seller
  // directly. Only use the configured defaults when the vehicle seller cannot
  // be resolved, otherwise the lead may be sent to unrelated sellers too.
  const sellerDestination = sellerGroupJid || vehicleSellerPhone;

  console.log(JSON.stringify({
    level: 'info',
    msg: '[seller-notify] Building destinations',
    leadId,
    vehicleSellerPhone,
    sellerGroupJid,
    sellerDestination,
    agentSellersGroupJid: agent?.sellersGroupJid,
    agentSellersPhone: agent?.sellersPhone,
    envSellersGroupJid: process.env.SELLERS_GROUP_JID,
  }));

  // Never route a vehicle lead to a generic store group when the vehicle
  // seller could not be resolved. That fallback can send Rigonato leads to
  // whichever store happens to be configured as the global default (e.g. Saga).
  const destinations = Array.from(new Set(
    [
      done.seller ? null : sellerDestination,
      done.group ? null : DEFAULT_SELLERS_GROUP_JID,
    ].filter((d): d is string => !!d),
  ));
  if (destinations.length === 0) return duplicate();

  console.log(JSON.stringify({
    level: 'info',
    msg: '[seller-notify] Destinations resolved',
    leadId,
    destinations,
    count: destinations.length,
  }));

  const summary = await buildLeadSummary(leadId, vehicleSellerName);

  let anySent = false;
  const errors: string[] = [];

  // Persist one history row per destination attempt (powers seller reports).
  // Never let a logging failure break the notification itself.
  const logAttempt = async (
    dest: string,
    status: 'sent' | 'failed',
    channel: 'cloud_api' | 'evolution' | null,
    error?: string,
  ) => {
    try {
      await prisma.sellerNotificationLog.create({
        data: {
          leadId,
          leadName: lead.name,
          leadPhone: lead.contactPhone?.trim() || lead.phone,
          vehicleUrl: lead.vehicleUrl,
          sellerName: vehicleSellerName,
          sellerPhone: vehicleSellerPhone,
          sellerEmail: vehicleSellerEmail,
          groupJid: sellerGroupJid,
          groupName: sellerGroupName,
          destination: dest,
          destinationType: dest === sellerGroupJid
            ? 'seller_group'
            : dest === vehicleSellerPhone ? 'seller_phone' : 'default_group',
          channel,
          status,
          error,
          reason: opts.reason,
        },
      });
    } catch (err) {
      console.log(JSON.stringify({
        level: 'error',
        msg: '[seller-notify] failed to write notification log',
        leadId,
        dest,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  // Prepare lead data for Cloud API template
  const leadDisplayPhone = lead.contactPhone?.trim() || lead.phone;
  const shortUrl = buildShortVehicleUrl(
    lead.vehicleUrl,
    agent?.triggerVehicleUrls,
    agent?.triggerVehicleCodes,
  );
  const vehicleDescription = shortUrl || lead.vehicleUrl || 'Veiculo no portal';

  for (const dest of destinations) {
    try {
      const channel = await deliverToDestination(leadId, dest, {
        leadName: lead.name,
        leadDisplayPhone,
        vehicleDescription,
        vehicleLink: shortUrl || lead.vehicleUrl || 'https://autoscar.com.br',
        summary,
        phoneInstance: instance,
      });
      anySent = true;
      await logAttempt(dest, 'sent', channel);
    } catch (err) {
      console.log(JSON.stringify({
        level: 'error',
        msg: '[seller-notify] Failed to send to destination',
        leadId,
        dest,
        error: err instanceof Error ? err.message : String(err),
      }));
      errors.push(`${dest}: ${err instanceof Error ? err.message : String(err)}`);
      await logAttempt(dest, 'failed', null, err instanceof Error ? err.message : String(err));
    }
  }

  if (!anySent) {
    console.log(JSON.stringify({
      level: 'error',
      msg: '[seller-notify] failed to send',
      leadId,
      errors,
    }));
    return { sent: false, reason: 'send failed' };
  }

  await prisma.lead.update({
    where: { id: leadId },
    data: { sellerNotifiedAt: new Date() },
  });

  // Disable any pending follow-up for this lead — the sellers have it now.
  try {
    const followupQueue = getFollowupQueue();
    await followupQueue.remove(`followup-${lead.phone}`).catch(() => {});
  } catch { /* queue unavailable */ }

  console.log(JSON.stringify({
    level: 'info',
    msg: '[seller-notify] sent + follow-up disabled',
    leadId,
    reason: opts.reason,
  }));

  return { sent: true };
}

const RESENDABLE_TYPES = ['seller_group', 'seller_phone', 'default_group'];

/**
 * Retry one failed seller notification (from the per-seller report) to the
 * SAME destination that failed. Unlike notifySellersGroupForLead it does not
 * call the Autoscar leads API again (that would register a duplicate lead
 * with the advertiser) nor re-send to the default group, which already got
 * the lead. Each retry is logged as a new row with reason 'resend'.
 */
export async function resendSellerNotification(
  logId: string,
): Promise<{ sent: boolean; error?: string; status?: number }> {
  const log = await prisma.sellerNotificationLog.findUnique({ where: { id: logId } });
  if (!log) return { sent: false, error: 'Envio não encontrado', status: 404 };
  if (log.status !== 'failed') return { sent: false, error: 'Só envios com falha podem ser reenviados', status: 400 };
  if (!RESENDABLE_TYPES.includes(log.destinationType)) {
    return { sent: false, error: 'Destino não é de vendedor', status: 400 };
  }
  if (!log.leadId) return { sent: false, error: 'Envio sem lead associado', status: 400 };

  const done = log.leadPhone
    ? alreadySentTo(await sentHistory(log.leadPhone), log.leadPhone, log.vehicleUrl)
    : { seller: false, group: false };
  if (log.destinationType === 'default_group' ? done.group : done.seller) {
    return { sent: false, error: 'Este lead já foi enviado para esse destino com o mesmo veículo', status: 409 };
  }

  const lead = await prisma.lead.findUnique({ where: { id: log.leadId } });
  if (!lead) return { sent: false, error: 'Lead não encontrado', status: 404 };

  const [agent, phoneInstance] = await Promise.all([
    getActiveAgent().catch(() => null),
    prisma.whatsAppInstance.findFirst({ where: { status: 'connected' }, orderBy: { createdAt: 'asc' } }),
  ]);
  const shortUrl = buildShortVehicleUrl(lead.vehicleUrl, agent?.triggerVehicleUrls, agent?.triggerVehicleCodes);
  const leadDisplayPhone = lead.contactPhone?.trim() || lead.phone;

  const logRetry = (status: 'sent' | 'failed', channel: 'cloud_api' | 'evolution' | null, error?: string) =>
    prisma.sellerNotificationLog.create({
      data: {
        leadId: lead.id,
        leadName: lead.name,
        leadPhone: leadDisplayPhone,
        vehicleUrl: lead.vehicleUrl,
        sellerName: log.sellerName,
        sellerPhone: log.sellerPhone,
        sellerEmail: log.sellerEmail,
        groupJid: log.groupJid,
        groupName: log.groupName,
        destination: log.destination,
        destinationType: log.destinationType,
        channel,
        status,
        error,
        reason: 'resend',
      },
    });

  try {
    const channel = await deliverToDestination(lead.id, log.destination, {
      leadName: lead.name,
      leadDisplayPhone,
      vehicleDescription: shortUrl || lead.vehicleUrl || 'Veiculo no portal',
      vehicleLink: shortUrl || lead.vehicleUrl || 'https://autoscar.com.br',
      summary: await buildLeadSummary(lead.id, log.sellerName),
      phoneInstance,
    });
    await logRetry('sent', channel);
    await prisma.lead.update({ where: { id: lead.id }, data: { sellerNotifiedAt: new Date() } });
    console.log(JSON.stringify({ level: 'info', msg: '[seller-notify] resend ok', leadId: lead.id, logId, channel }));
    return { sent: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await logRetry('failed', null, error);
    console.log(JSON.stringify({ level: 'error', msg: '[seller-notify] resend failed', leadId: lead.id, logId, error }));
    return { sent: false, error, status: 502 };
  }
}

let bulkResendRunning = false;

/**
 * Retry every failed send (seller groups, seller phones and the default
 * group) created in the period, oldest first, one at a time. Runs in the
 * background: returns how many destinations will be retried. Skips pairs
 * (lead, destination) that were delivered later. Stops early when the
 * WhatsApp sender keeps failing (e.g. Evolution disconnected) so it doesn't
 * burn through the whole list with timeouts.
 */
export async function resendFailedInPeriod(
  from: string,
  to: string,
): Promise<{ started: boolean; total: number; error?: string }> {
  if (bulkResendRunning) return { started: false, total: 0, error: 'Já existe um reenvio em andamento' };

  const rows = await prisma.$queryRaw<Array<{ id: string; leadId: string; destination: string }>>`
    SELECT id, "leadId", destination
    FROM "SellerNotificationLog" f
    WHERE f.status = 'failed'
      AND f."leadId" IS NOT NULL
      AND f."destinationType" IN ('seller_group', 'seller_phone', 'default_group')
      AND ((f."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') >= ${from}::date
      AND ((f."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') < (${to}::date + 1)
      AND NOT EXISTS (
        SELECT 1 FROM "SellerNotificationLog" s
        WHERE s."leadId" = f."leadId" AND s.destination = f.destination
          AND s.status = 'sent' AND s."createdAt" > f."createdAt"
      )
    ORDER BY f."createdAt" DESC
  `;

  // Latest failure per (lead, destination), then oldest lead first.
  const seen = new Set<string>();
  const targets = rows.filter(r => {
    const k = `${r.leadId}|${r.destination}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).reverse();

  if (targets.length === 0) return { started: false, total: 0 };

  bulkResendRunning = true;
  void (async () => {
    let sent = 0;
    let failed = 0;
    let failStreak = 0;
    try {
      for (const t of targets) {
        const r = await resendSellerNotification(t.id);
        if (r.sent) { sent++; failStreak = 0; }
        else if (r.status === 409) { /* already delivered meanwhile */ }
        else { failed++; failStreak++; }
        if (failStreak >= 3) {
          console.log(JSON.stringify({ level: 'error', msg: '[seller-notify] bulk resend stopped after 3 failures in a row', sent, failed, total: targets.length }));
          return;
        }
        await new Promise(res => setTimeout(res, 1500)); // pace sends to WhatsApp
      }
      console.log(JSON.stringify({ level: 'info', msg: '[seller-notify] bulk resend done', sent, failed, total: targets.length }));
    } catch (err) {
      console.log(JSON.stringify({ level: 'error', msg: '[seller-notify] bulk resend crashed', error: err instanceof Error ? err.message : String(err) }));
    } finally {
      bulkResendRunning = false;
    }
  })();

  return { started: true, total: targets.length };
}
