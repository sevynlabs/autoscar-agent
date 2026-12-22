import { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import prisma from '../../db/prisma.js';
import { getCommunityQueue } from '../../queue/queues.js';
import { catalogStats } from '../../community/catalog.js';
import { insights, recordClick, siteLink } from '../../community/tracking.js';
import {
  POST_TYPES,
  activeGroup,
  applySettingsToGroups,
  getConfig,
  pollResults,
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
  carsPerPost: z.number().int().min(1).max(30).optional(),
  carsTarget: z.number().int().min(1).max(30).optional(),
  linkMode: z.enum(['site', 'tracked']).optional(),
  schedule: z
    .array(z.object({ time: hhmm, type: z.enum(POST_TYPES), days: z.array(z.number().int().min(0).max(6)).optional() }))
    .max(12)
    .optional(),
  pollDay: z.number().int().min(0).max(6).optional(),
  pollTime: hhmm.optional(),
  catalogSyncTime: hhmm.optional(),
  aiModel: z.string().min(2).max(60).optional(),
  aiPrompt: z.string().max(4000).optional(),
});

const JOIN_PATH = '/community/join';

const visitorOf = (request: FastifyRequest) => ({
  ip: String(request.headers['x-forwarded-for'] ?? request.ip).split(',')[0].trim(),
  userAgent: String(request.headers['user-agent'] ?? ''),
});

export default async function communityRoutes(fastify: FastifyInstance) {
  // Link fixo e público: sempre leva ao grupo que está recebendo membros.
  // ?origem=story|bio|site... separa de onde vêm os cliques no convite.
  fastify.get(JOIN_PATH, async (request, reply) => {
    const g = await activeGroup();
    const raw = String((request.query as { origem?: string }).origem ?? '').toLowerCase();
    recordClick({ kind: 'join', groupNumber: g?.number, source: raw.match(/^[a-z0-9_-]{1,40}$/)?.[0], ...visitorOf(request) }).catch(() => {});
    if (!g?.inviteLink) return reply.code(503).type('text/html; charset=utf-8').send('<p>Grupo temporariamente indisponível. Tente de novo em alguns minutos.</p>');
    return reply.redirect(g.inviteLink, 302);
  });

  // Link da oferta que conta o clique e leva à página do carro (modo "tracked").
  // O registro nunca segura nem impede a abertura do anúncio.
  fastify.get('/community/c/:code', async (request, reply) => {
    const m = (request.params as { code: string }).code.match(/^(\d{4,9})-(\d{1,3})$/);
    if (!m) return reply.redirect('https://www.autoscar.com.br', 302);
    const [adId, groupNumber] = [Number(m[1]), Number(m[2])];
    recordClick({ kind: 'ad', adId, groupNumber, ...visitorOf(request) }).catch(() => {});
    return reply.header('Cache-Control', 'no-store').redirect(siteLink(adId, groupNumber), 302);
  });

  fastify.get('/community/insights', async (request) => {
    const days = Number((request.query as { days?: string }).days);
    return insights([7, 30, 90].includes(days) ? days : 30);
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
