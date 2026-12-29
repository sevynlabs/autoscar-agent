import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import prisma from '../../db/prisma.js';
import { getCommunityQueue } from '../../queue/queues.js';
import { catalogStats } from '../../community/catalog.js';
import {
  POST_TYPES,
  activeGroup,
  applySettingsToGroups,
  getConfig,
  pollResults,
  previewCommand,
  resetInviteLink,
  updateGroup,
} from '../../community/community.service.js';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');

const configSchema = z.object({
  enabled: z.boolean().optional(),
  instanceName: z.string().trim().min(1).nullable().optional(),
  namePrefix: z.string().trim().min(2).max(60).optional(),
  capacity: z.number().int().min(10).max(1024).optional(),
  adminsOnly: z.boolean().optional(),
  description: z.string().max(2048).optional(),
  photoUrl: z.string().url().nullable().or(z.literal('')).optional(),
  adminPhones: z.array(z.string()).max(20).optional(),
  ctaPhone: z.string().max(20).optional(),
  carsPerPost: z.number().int().min(1).optional(),
  schedule: z
    .array(z.object({ time: hhmm, type: z.enum(POST_TYPES), days: z.array(z.number().int().min(0).max(6)).optional() }))
    .optional(),
  pollDay: z.number().int().min(0).max(6).optional(),
  pollTime: hhmm.optional(),
  catalogSyncTime: hhmm.optional(),
  aiModel: z.string().min(2).max(60).optional(),
  aiPrompt: z.string().max(4000).optional(),
});

const JOIN_PATH = '/community/join';

export default async function communityRoutes(fastify: FastifyInstance) {
  // Link fixo e público: sempre leva ao grupo que está recebendo membros.
  fastify.get(JOIN_PATH, async (_request, reply) => {
    const g = await activeGroup();
    if (!g?.inviteLink) return reply.code(503).type('text/html; charset=utf-8').send('<p>Grupo temporariamente indisponível. Tente de novo em alguns minutos.</p>');
    return reply.redirect(g.inviteLink, 302);
  });

  fastify.get('/community/overview', async () => {
    const [config, groups, stats, last] = await Promise.all([
      getConfig(),
      prisma.communityGroup.findMany({ orderBy: { number: 'asc' } }),
      catalogStats(),
      prisma.communityPost.findFirst({ where: { type: { not: 'catalog_sync' } }, orderBy: { createdAt: 'desc' } }),
    ]);
    const members = groups.filter((g) => g.status !== 'archived').reduce((s, g) => s + g.memberCount, 0);
    const since = new Date(Date.now() - 7 * 86400_000);
    const postsLast7d = await prisma.communityPost.count({
      where: { createdAt: { gte: since }, status: { in: ['sent', 'partial'] }, type: { not: 'catalog_sync' } },
    });
    return {
      config,
      groups,
      totals: { groups: groups.filter((g) => g.status !== 'archived').length, members, postsLast7d },
      catalog: stats,
      lastPost: last,
      joinPath: JOIN_PATH,
    };
  });

  fastify.patch('/community/config', async (request, reply) => {
    const parsed = configSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Dados inválidos', details: parsed.error.flatten() });
    await getConfig();
    const d = parsed.data;
    const data: Prisma.CommunityConfigUpdateInput = {
      ...d,
      photoUrl: d.photoUrl === '' ? null : d.photoUrl,
      adminPhones: d.adminPhones?.map((p) => p.replace(/\D/g, '')).filter((p) => p.length >= 10),
      ctaPhone: d.ctaPhone?.replace(/\D/g, ''),
      schedule: d.schedule as unknown as Prisma.InputJsonValue | undefined,
    };
    const config = await prisma.communityConfig.update({ where: { id: 'default' }, data });

    // Ligou e ainda não há grupo: cria o #01 agora, sem esperar o relógio.
    if (d.enabled && (await prisma.communityGroup.count()) === 0) {
      await getCommunityQueue().add('capacity', {}, { removeOnComplete: true });
    }
    return config;
  });

  fastify.get('/community/posts', async (request) => {
    const q = request.query as { limit?: string; type?: string };
    const limit = Math.min(Number(q.limit) || 50, 200);
    return prisma.communityPost.findMany({
      where: q.type ? { type: q.type } : {},
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  });

  fastify.get('/community/polls/:id/results', async (request, reply) => {
    const { id } = request.params as { id: string };
    const r = await pollResults(id);
    if (!r) return reply.code(404).send({ error: 'Enquete não encontrada' });
    return r;
  });

  // Ações manuais: entram na mesma fila do relógio para nunca rodarem em paralelo.
  fastify.post('/community/run', async (request, reply) => {
    const parsed = z.object({ type: z.enum(POST_TYPES) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Tipo inválido' });
    await getCommunityQueue().add('run', { type: parsed.data.type }, { removeOnComplete: true, removeOnFail: 50 });
    return { queued: true };
  });

  fastify.post('/community/sync-catalog', async () => {
    await getCommunityQueue().add('sync', {}, { removeOnComplete: true, removeOnFail: 50 });
    return { queued: true };
  });

  fastify.post('/community/groups', async () => {
    // Força a abertura do próximo grupo mesmo antes da lotação.
    await prisma.communityGroup.updateMany({ where: { status: 'active' }, data: { status: 'full' } });
    await getCommunityQueue().add('capacity', {}, { removeOnComplete: true, removeOnFail: 50 });
    return { queued: true };
  });

  fastify.post('/community/check', async () => {
    await getCommunityQueue().add('capacity', {}, { removeOnComplete: true, removeOnFail: 50 });
    return { queued: true };
  });

  fastify.post('/community/apply-settings', async () => {
    return { groups: await applySettingsToGroups() };
  });

  fastify.post('/community/message', async (request, reply) => {
    const parsed = z
      .object({ text: z.string().trim().min(1).max(4000), imageUrl: z.string().url().optional().or(z.literal('')) })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Mensagem inválida' });
    await getCommunityQueue().add('manual', parsed.data, { removeOnComplete: true, removeOnFail: 50 });
    return { queued: true };
  });

  // Comando ao agente: a prévia só busca; nada vai ao grupo sem o envio.
  fastify.post('/community/command/preview', async (request, reply) => {
    const parsed = z.object({ text: z.string().trim().min(2).max(500) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Escreva o que o agente deve enviar' });
    return previewCommand(parsed.data.text);
  });

  fastify.post('/community/command/send', async (request, reply) => {
    const parsed = z
      .object({
        text: z.string().trim().min(2).max(500),
        intro: z.string().trim().min(1).max(1000),
        adIds: z.array(z.number().int().positive()).min(1),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Escolha pelo menos um carro e preencha a mensagem de abertura' });
    const adIds = [...new Set(parsed.data.adIds)];
    await getCommunityQueue().add('command', { ...parsed.data, adIds }, { removeOnComplete: true, removeOnFail: 50 });
    return { queued: true };
  });

  fastify.patch('/community/groups/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z
      .object({ name: z.string().trim().min(2).max(100).optional(), status: z.enum(['active', 'full', 'archived']).optional() })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Dados inválidos' });
    if (parsed.data.status === 'active') {
      await prisma.communityGroup.updateMany({ where: { status: 'active', NOT: { id } }, data: { status: 'full' } });
    }
    return updateGroup(id, parsed.data);
  });

  fastify.post('/community/groups/:id/reset-link', async (request) => {
    const { id } = request.params as { id: string };
    return resetInviteLink(id);
  });
}
