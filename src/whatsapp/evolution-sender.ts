import prisma from '../db/prisma.js';
import { evolutionClient } from './evolution.client.js';

/**
 * The Evolution instance to post to groups / admin phones with. Asks the
 * Evolution API which instance is really open instead of trusting the DB
 * status, which goes stale when an instance drops and a new one (e.g.
 * autoscar-grupo4) is connected in its place. Newest open instance wins;
 * DB statuses are corrected along the way. Falls back to the DB when the
 * Evolution API can't be reached.
 */
export async function getEvolutionSender(): Promise<{ name: string; provider: string } | null> {
  const instances = await prisma.whatsAppInstance.findMany({
    where: { provider: 'evolution' },
    orderBy: { createdAt: 'desc' },
  });

  for (const inst of instances) {
    const state = await evolutionClient.getConnectionState(inst.name);
    const status = state === 'open' ? 'connected' : state;
    if (status !== inst.status && state !== 'disconnected') {
      // 'disconnected' here also means "request failed" — don't overwrite on that.
      await prisma.whatsAppInstance.update({ where: { id: inst.id }, data: { status } }).catch(() => {});
    }
    if (state === 'open') return { name: inst.name, provider: inst.provider };
  }

  return instances.find(i => i.status === 'connected') ?? null;
}
