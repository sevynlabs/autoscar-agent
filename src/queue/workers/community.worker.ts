// Relógio do agente dos grupos: um job a cada minuto confere a agenda (horário
// de Brasília) e dispara o que estiver na hora. Cada horário vira um slotKey
// único no banco, então reinícios e minutos repetidos não duplicam posts.
import { Worker, type Job } from 'bullmq';
import { getCommunityQueue } from '../queues.js';
import {
  activeGroup,
  checkCapacity,
  getConfig,
  runCatalogSync,
  runCommand,
  runDuePollOffers,
  runPost,
  scheduleOf,
  sendManual,
  type PostType,
} from '../../community/community.service.js';

const TICK_JOB_ID = 'community-tick';
const WINDOW_MIN = 90; // atraso máximo aceito para um horário perdido (ex.: deploy)

let worker: Worker | null = null;

function nowInBrasilia() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: weekdays.indexOf(parts.weekday),
  };
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** O horário já chegou e ainda está dentro da janela de tolerância? */
function isDue(time: string, nowMin: number): boolean {
  const t = toMinutes(time);
  return nowMin >= t && nowMin - t <= WINDOW_MIN;
}

async function tick() {
  const cfg = await getConfig();
  if (!cfg.enabled) return;
  const now = nowInBrasilia();

  // Lotação a cada 30 minutos; sem grupo ativo, tenta a cada minuto (um tick
  // atrasado por um job longo não pode adiar a criação em meia hora).
  if (now.minutes % 30 === 0 || !(await activeGroup())) {
    await checkCapacity().catch((err) =>
      console.log(JSON.stringify({ level: 'warn', msg: '[community] checagem de lotação falhou', error: (err as Error).message })),
    );
  }

  if (isDue(cfg.catalogSyncTime, now.minutes)) {
    await runCatalogSync(`${now.date} ${cfg.catalogSyncTime} catalog_sync`).catch(() => {});
  }

  if (now.weekday === cfg.pollDay && isDue(cfg.pollTime, now.minutes)) {
    await runPost('poll', `${now.date} ${cfg.pollTime} poll`);
  }

  // Carros mais votados 24 horas depois da enquete, só das 8h às 21h.
  if (now.minutes >= 8 * 60 && now.minutes < 21 * 60 && now.minutes % 5 === 0) {
    await runDuePollOffers().catch((err) =>
      console.log(JSON.stringify({ level: 'warn', msg: '[community] ofertas da enquete falharam', error: (err as Error).message })),
    );
  }

  for (const item of scheduleOf(cfg)) {
    if (item.days?.length && !item.days.includes(now.weekday)) continue;
    if (!isDue(item.time, now.minutes)) continue;
    await runPost(item.type, `${now.date} ${item.time} ${item.type}`);
  }
}

export async function scheduleCommunityTick() {
  const queue = getCommunityQueue();
  await queue.add('tick', {}, { repeat: { pattern: '* * * * *' }, jobId: TICK_JOB_ID, removeOnComplete: true, removeOnFail: 50 });
}

export function startCommunityWorker(): Worker {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) throw new Error('REDIS_URL must be set');

  worker = new Worker(
    'community',
    async (job: Job) => {
      switch (job.name) {
        case 'tick':
          return tick();
        case 'run':
          return runPost(job.data.type as PostType, null);
        case 'sync':
          return runCatalogSync(null);
        case 'capacity':
          return checkCapacity();
        case 'command':
          return runCommand(job.data);
        case 'manual':
          return sendManual(job.data.text, job.data.imageUrl || undefined);
      }
    },
    // Uma coisa por vez: posts longos seguram os próximos ticks em vez de
    // mandar mensagens em paralelo nos mesmos grupos.
    { connection: { url: redisUrl }, concurrency: 1, lockDuration: 15 * 60_000 },
  );

  worker.on('failed', (job, err) => {
    console.log(JSON.stringify({ level: 'error', msg: '[community] job falhou', job: job?.name, error: err.message }));
  });

  scheduleCommunityTick().catch((err) =>
    console.log(JSON.stringify({ level: 'error', msg: '[community] falha ao agendar o relógio', error: err.message })),
  );
  return worker;
}

export async function stopCommunityWorker() {
  if (worker) await worker.close();
  worker = null;
}
