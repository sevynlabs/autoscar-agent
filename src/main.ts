import 'dotenv/config';
import { buildServer } from './api/server.js';
import { startMessageWorker, getMessageWorker } from './queue/workers/message.worker.js';
import { startFollowupWorker, getFollowupWorker } from './queue/workers/followup.worker.js';
import { startFollowupWorkflowWorker, getFollowupWorkflowWorker } from './queue/workers/followup-workflow.worker.js';
import { startReengagementWorker, getReengagementWorker } from './queue/workers/reengagement.worker.js';
import { startSellerNotificationWorker, stopSellerNotificationWorker } from './queue/workers/seller-notification.worker.js';
import { startCommunityWorker, stopCommunityWorker } from './queue/workers/community.worker.js';
import { ensureSeedData } from './db/seed.js';
import { startDbKeepalive, stopDbKeepalive } from './db/keepalive.js';
import { startAgentProbe, stopAgentProbe } from './agent/agent-probe.js';

async function main() {
  const server = await buildServer();

  const port = server.config.APP_PORT || 3000;

  try {
    await server.listen({ port, host: '0.0.0.0' });
    server.log.info(`Server listening on port ${port}`);
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }

  // Seed runs in background — the port is already open so /health and routes
  // respond immediately instead of returning 504 while Postgres warms up.
  ensureSeedData().catch((err) => {
    server.log.error({ err }, '[seed] Failed to seed data');
  });

  // Start BullMQ workers
  startMessageWorker();
  server.log.info('Message worker started (concurrency: 5)');

  startFollowupWorker();
  server.log.info('Follow-up worker started (concurrency: 3)');

  startFollowupWorkflowWorker();
  server.log.info('Follow-up workflow started (daily at 9am)');

  startReengagementWorker();
  server.log.info('Re-engagement worker started (scanning silent Novo leads every minute)');

  startSellerNotificationWorker();
  server.log.info('Seller notification worker started (3-min delay)');

  startCommunityWorker();
  server.log.info('Community groups worker started (agenda checked every minute)');

  startDbKeepalive();
  server.log.info('DB keepalive started (4 min interval)');

  const probeMinutes = startAgentProbe();
  server.log.info(probeMinutes > 0 ? `OpenAI health probe started (every ${probeMinutes} min)` : 'OpenAI health probe disabled');

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    server.log.info(`Received ${signal}, shutting down gracefully...`);

    stopDbKeepalive();
    stopAgentProbe();

    const messageWorker = getMessageWorker();
    if (messageWorker) { await messageWorker.close(); server.log.info('Message worker closed'); }

    const followupWorker = getFollowupWorker();
    if (followupWorker) { await followupWorker.close(); server.log.info('Follow-up worker closed'); }

    const wfWorker = getFollowupWorkflowWorker();
    if (wfWorker) { await wfWorker.close(); server.log.info('Follow-up workflow worker closed'); }

    const reengageWorker = getReengagementWorker();
    if (reengageWorker) { await reengageWorker.close(); server.log.info('Re-engagement worker closed'); }

    await stopSellerNotificationWorker();
    server.log.info('Seller notification worker closed');

    await stopCommunityWorker();
    server.log.info('Community groups worker closed');

    await server.close();
    server.log.info('Server closed');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
