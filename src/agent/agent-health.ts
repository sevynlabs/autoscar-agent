// Tracks whether the AI agent is currently able to answer leads, so the CRM
// panel can show an alert (e.g. OpenAI out of credits). Outages that stop the
// AI entirely also go to the admin's WhatsApp (ADMIN_ALERT_PHONE). Never sent
// to sellers or leads. State lives in Redis so it is shared by all workers and
// survives restarts.
import { Redis } from 'ioredis';
import { emit } from '../realtime/emitter.js';
import { sendAdminAlert } from './admin-alert.js';

const KEY = 'agent:health';
const LOGS_KEY = 'agent:logs';
const MAX_LOGS = 1000;
// Set while the admin has been alerted about the current outage; expires so a
// long outage is re-announced every ADMIN_REMINDER_SECONDS.
const ADMIN_ALERTED_KEY = 'agent:admin-alerted';
const ADMIN_REMINDER_SECONDS = 6 * 60 * 60;
// Outages that stop every AI reply — worth waking the admin up for.
const ADMIN_ALERT_KINDS: AgentFailureKind[] = ['no_credits', 'invalid_key', 'model_unavailable'];

export type AgentFailureKind = 'no_credits' | 'invalid_key' | 'model_unavailable' | 'rate_limited' | 'unknown';

export interface AgentHealth {
  ok: boolean;
  kind?: AgentFailureKind;
  message?: string; // human-readable, pt-BR
  detail?: string; // raw error
  since?: string; // ISO — first failure of the current outage
  lastAt?: string; // ISO — latest failure
  failedCount?: number; // lead messages that got no AI answer
}

let client: Redis | null = null;
export function agentRedis(): Redis {
  return redis();
}

function redis(): Redis {
  if (!client) {
    client = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });
  }
  return client;
}

export type AgentLogSource = 'message' | 'tool' | 'fallback' | 'send' | 'probe';

export interface AgentLogContext {
  phone?: string;
  leadId?: string;
  conversationId?: string;
  instance?: string;
  tool?: string;
}

export interface AgentLogEntry extends AgentLogContext {
  id: string;
  at: string; // ISO
  level: 'error' | 'warn';
  source: AgentLogSource;
  kind?: AgentFailureKind;
  message: string; // human-readable, pt-BR
  detail?: string; // raw error
}

export function classifyAgentError(err: unknown): { kind: AgentFailureKind; message: string } {
  const e = err as { status?: number; code?: string; error?: { code?: string }; message?: string };
  const status = e?.status;
  const code = e?.code ?? e?.error?.code;
  const text = String(e?.message ?? err).toLowerCase();

  if (
    code === 'insufficient_quota' ||
    text.includes('insufficient_quota') ||
    text.includes('exceeded your current quota') ||
    text.includes('no credits remaining') ||
    text.includes('add credits to continue')
  ) {
    return { kind: 'no_credits', message: 'A IA parou de responder: sem créditos na OpenAI. Adicione créditos em platform.openai.com.' };
  }
  if (status === 401 || code === 'invalid_api_key' || text.includes('openai_api_key must be set')) {
    return { kind: 'invalid_key', message: 'A IA parou de responder: chave da OpenAI inválida ou ausente.' };
  }
  if (status === 404 || code === 'model_not_found') {
    return { kind: 'model_unavailable', message: 'A IA parou de responder: o modelo configurado no Agente IA não está disponível. Escolha outro modelo.' };
  }
  if (status === 429) {
    return { kind: 'rate_limited', message: 'A IA está recebendo limite de uso da OpenAI (rate limit). Algumas mensagens não foram respondidas.' };
  }
  return { kind: 'unknown', message: 'A IA teve erro ao responder leads. Verifique os logs do servidor.' };
}

export async function getAgentHealth(): Promise<AgentHealth> {
  try {
    const raw = await redis().get(KEY);
    return raw ? (JSON.parse(raw) as AgentHealth) : { ok: true };
  } catch {
    return { ok: true };
  }
}

/** Append one entry to the panel's AI log (newest first, capped). */
export async function appendAgentLog(entry: Omit<AgentLogEntry, 'id' | 'at'>): Promise<void> {
  try {
    const full: AgentLogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      ...entry,
      detail: entry.detail?.slice(0, 2000),
    };
    await redis().multi().lpush(LOGS_KEY, JSON.stringify(full)).ltrim(LOGS_KEY, 0, MAX_LOGS - 1).exec();
    emit('agent:log', full);
  } catch { /* never break message handling */ }
}

export async function getAgentLogs(limit = 200): Promise<AgentLogEntry[]> {
  try {
    const raw = await redis().lrange(LOGS_KEY, 0, Math.min(Math.max(limit, 1), MAX_LOGS) - 1);
    return raw.map((r) => JSON.parse(r) as AgentLogEntry);
  } catch {
    return [];
  }
}

/** The AI could not answer a lead message: log it and raise the panel alert. */
export async function recordAgentFailure(err: unknown, ctx: AgentLogContext = {}): Promise<void> {
  await raiseAgentOutage(err, { source: 'message', countFailure: true, ctx });
}

/**
 * Log a failure, raise the panel alert and, for outages that stop the AI
 * entirely, WhatsApp the admin once (re-sent every few hours while it lasts).
 */
export async function raiseAgentOutage(
  err: unknown,
  opts: { source: AgentLogSource; countFailure: boolean; ctx?: AgentLogContext },
): Promise<void> {
  const { kind, message } = classifyAgentError(err);
  const detail = errorDetail(err);
  await appendAgentLog({ level: 'error', source: opts.source, kind, message, detail, ...opts.ctx });
  try {
    const prev = await getAgentHealth();
    const now = new Date().toISOString();
    const prevCount = prev.ok ? 0 : prev.failedCount ?? 0;
    const next: AgentHealth = {
      ok: false,
      kind,
      message,
      detail: detail.slice(0, 500),
      since: prev.ok ? now : prev.since ?? now,
      lastAt: now,
      failedCount: prevCount + (opts.countFailure ? 1 : 0),
    };
    await redis().set(KEY, JSON.stringify(next));
    emit('agent:health', next);
  } catch { /* never break message handling */ }

  if (ADMIN_ALERT_KINDS.includes(kind)) {
    try {
      const first = await redis().set(ADMIN_ALERTED_KEY, kind, 'EX', ADMIN_REMINDER_SECONDS, 'NX');
      if (first === 'OK') {
        const sent = await sendAdminAlert(`⚠️ *Autoscar — IA fora do ar*\n\n${message}\n\nOs leads estão recebendo "Desculpe, ocorreu um erro". Detalhes em Relatórios → Logs da IA no CRM.`);
        if (!sent) await redis().del(ADMIN_ALERTED_KEY); // retry on the next failure
      }
    } catch { /* never break message handling */ }
  }
}

export function errorDetail(err: unknown): string {
  if (err instanceof Error) {
    const status = (err as { status?: number }).status;
    return `${status ? `[${status}] ` : ''}${err.message}`;
  }
  return String(err);
}

export async function recordAgentSuccess(): Promise<void> {
  try {
    // Only touch Redis/socket when an outage is actually being cleared.
    const deleted = await redis().del(KEY);
    if (deleted > 0) emit('agent:health', { ok: true });
    const wasAlerted = await redis().del(ADMIN_ALERTED_KEY);
    if (wasAlerted > 0) {
      await sendAdminAlert('✅ *Autoscar — IA voltou*\n\nA IA voltou a responder os leads normalmente.');
    }
  } catch { /* ignore */ }
}
