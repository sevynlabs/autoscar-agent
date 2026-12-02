// Periodic OpenAI check: a 1-token request every AGENT_PROBE_MINUTES so an
// out-of-credits / invalid-key outage is caught even when no lead is writing
// (e.g. overnight). Costs a fraction of a cent per day with gpt-4o-mini.
import OpenAI from 'openai';
import {
  agentRedis,
  appendAgentLog,
  classifyAgentError,
  errorDetail,
  getAgentHealth,
  raiseAgentOutage,
  recordAgentSuccess,
} from './agent-health.js';

const LOCK_KEY = 'agent:probe:lock';
const STARTUP_DELAY_MS = 60_000;

let timer: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;

function intervalMinutes(): number {
  const n = Number(process.env.AGENT_PROBE_MINUTES ?? 30);
  return Number.isFinite(n) && n >= 0 ? n : 30;
}

async function probe(intervalMs: number): Promise<void> {
  // One probe per interval across all processes/replicas.
  try {
    const got = await agentRedis().set(LOCK_KEY, '1', 'PX', Math.max(intervalMs - 5_000, 30_000), 'NX');
    if (got !== 'OK') return;
  } catch { /* Redis down: still probe */ }

  try {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('OPENAI_API_KEY must be set');
    const client = new OpenAI({ apiKey, maxRetries: 0, timeout: 30_000 });
    await client.chat.completions.create({
      model: process.env.AGENT_PROBE_MODEL || 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
    });

    // Only clear outages this probe can actually vouch for.
    const health = await getAgentHealth();
    if (!health.ok && (health.kind === 'no_credits' || health.kind === 'invalid_key')) {
      await recordAgentSuccess();
    }
  } catch (err) {
    const { kind, message } = classifyAgentError(err);
    if (kind === 'no_credits' || kind === 'invalid_key') {
      await raiseAgentOutage(err, { source: 'probe', countFailure: false });
    } else {
      // Transient (rate limit, network, ...): log only, no alert.
      await appendAgentLog({ level: 'warn', source: 'probe', kind, message, detail: errorDetail(err) });
    }
  }
}

export function startAgentProbe(): number {
  const minutes = intervalMinutes();
  if (timer || minutes === 0) return minutes;
  const ms = minutes * 60_000;
  const run = () => { probe(ms).catch(() => { /* never crash */ }); };
  timer = setInterval(run, ms);
  timer.unref?.();
  startupTimer = setTimeout(run, STARTUP_DELAY_MS);
  startupTimer.unref?.();
  return minutes;
}

export function stopAgentProbe(): void {
  if (timer) { clearInterval(timer); timer = null; }
  if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
}
