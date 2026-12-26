import { FastifyInstance } from 'fastify';
import prisma from '../../db/prisma.js';
import { lookupSellerReadOnly, resendSellerNotification, resendFailedInPeriod } from '../../crm/seller-notification.service.js';

/**
 * Normalize phone to digits only with Brazil country code
 */
function normalizePhone(phone: string): string {
  let digits = phone.replace(/\D/g, '');
  if (digits.startsWith('0') && digits.length >= 10 && digits.length <= 12) {
    digits = '55' + digits.slice(1);
  }
  if (digits.length >= 10 && digits.length <= 11 && !digits.startsWith('55')) {
    digits = '55' + digits;
  }
  return digits;
}

export default async function adminRoutes(fastify: FastifyInstance) {
  // POST /admin/reset-crm — delete all messages, conversations, notes, leads
  fastify.post('/admin/reset-crm', async (request, reply) => {
    const { confirm } = request.body as { confirm?: string };
    if (confirm !== 'RESET') {
      return reply.code(400).send({ error: 'Send { "confirm": "RESET" } to proceed' });
    }

    // Delete in order respecting foreign keys
    const messages = await prisma.message.deleteMany({});
    const conversations = await prisma.conversation.deleteMany({});
    const notes = await prisma.leadNote.deleteMany({});
    const leads = await prisma.lead.deleteMany({});

    return {
      deleted: {
        messages: messages.count,
        conversations: conversations.count,
        notes: notes.count,
        leads: leads.count,
      },
    };
  });

  // ========== Seller Group Mappings ==========

  // GET /admin/seller-groups — List all seller-to-group mappings
  fastify.get('/admin/seller-groups', async () => {
    return prisma.sellerGroupMapping.findMany({
      orderBy: { createdAt: 'desc' },
    });
  });

  // POST /admin/seller-groups — Create a new seller-to-group mapping
  // Supports mapping by email (priority) or phone
  fastify.post<{
    Body: {
      sellerPhone?: string;
      sellerEmail?: string;
      sellerName?: string;
      groupJid: string;
      groupName?: string;
    };
  }>('/admin/seller-groups', async (request, reply) => {
    const { sellerPhone, sellerEmail, sellerName, groupJid, groupName } = request.body;

    if (!groupJid) {
      return reply.code(400).send({ error: 'groupJid is required' });
    }

    if (!sellerPhone && !sellerEmail) {
      return reply.code(400).send({ error: 'sellerPhone or sellerEmail is required' });
    }

    const normalizedPhone = sellerPhone ? normalizePhone(sellerPhone) : null;
    const normalizedEmail = sellerEmail?.trim().toLowerCase() || null;

    try {
      const mapping = await prisma.sellerGroupMapping.create({
        data: {
          sellerPhone: normalizedPhone,
          sellerEmail: normalizedEmail,
          sellerName,
          groupJid,
          groupName,
        },
      });
      return reply.code(201).send(mapping);
    } catch (err: any) {
      if (err.code === 'P2002') {
        return reply.code(409).send({ error: 'Seller phone or email already mapped' });
      }
      throw err;
    }
  });

  // PUT /admin/seller-groups/:id — Update a mapping
  fastify.put<{
    Params: { id: string };
    Body: {
      sellerPhone?: string;
      sellerEmail?: string;
      sellerName?: string;
      groupJid?: string;
      groupName?: string;
    };
  }>('/admin/seller-groups/:id', async (request, reply) => {
    const { id } = request.params;
    const { sellerPhone, sellerEmail, sellerName, groupJid, groupName } = request.body;

    const data: any = {};
    if (sellerPhone !== undefined) data.sellerPhone = sellerPhone ? normalizePhone(sellerPhone) : null;
    if (sellerEmail !== undefined) data.sellerEmail = sellerEmail?.trim().toLowerCase() || null;
    if (sellerName !== undefined) data.sellerName = sellerName;
    if (groupJid) data.groupJid = groupJid;
    if (groupName !== undefined) data.groupName = groupName;

    try {
      const mapping = await prisma.sellerGroupMapping.update({
        where: { id },
        data,
      });
      return mapping;
    } catch (err: any) {
      if (err.code === 'P2025') {
        return reply.code(404).send({ error: 'Mapping not found' });
      }
      throw err;
    }
  });

  // DELETE /admin/seller-groups/:id — Delete a mapping
  fastify.delete<{ Params: { id: string } }>('/admin/seller-groups/:id', async (request, reply) => {
    const { id } = request.params;

    try {
      await prisma.sellerGroupMapping.delete({ where: { id } });
      return { deleted: true };
    } catch (err: any) {
      if (err.code === 'P2025') {
        return reply.code(404).send({ error: 'Mapping not found' });
      }
      throw err;
    }
  });

  // GET /admin/vehicle-seller?url=... — Lookup seller info for a vehicle URL
  fastify.get<{ Querystring: { url: string } }>('/admin/vehicle-seller', async (request, reply) => {
    const { url } = request.query;

    if (!url) {
      return reply.code(400).send({ error: 'url query parameter is required' });
    }

    try {
      const seller = await lookupSellerReadOnly(url);

      if (!seller) {
        return { found: false, message: 'No seller found for this vehicle' };
      }

      const sellerPhoneNormalized = normalizePhone(seller.phone || '');
      const sellerEmailNormalized = seller.email?.trim().toLowerCase() || null;

      // Check if seller has a group mapping (email takes priority)
      let mapping = null;
      let mappedBy: 'email' | 'phone' | null = null;

      if (sellerEmailNormalized) {
        mapping = await prisma.sellerGroupMapping.findUnique({
          where: { sellerEmail: sellerEmailNormalized },
        });
        if (mapping) mappedBy = 'email';
      }

      if (!mapping && sellerPhoneNormalized) {
        mapping = await prisma.sellerGroupMapping.findFirst({
          where: { sellerPhone: sellerPhoneNormalized },
        });
        if (mapping) mappedBy = 'phone';
      }

      return {
        found: true,
        seller: {
          name: seller.name,
          fantasyName: seller.fantasyName,
          companyName: seller.companyName,
          phone: seller.phone,
          phoneNormalized: sellerPhoneNormalized,
          email: seller.email,
          emailNormalized: sellerEmailNormalized,
        },
        hasGroupMapping: !!mapping,
        mappedBy,
        groupMapping: mapping || null,
      };
    } catch (err: any) {
      return reply.code(500).send({ error: err.message });
    }
  });

  // ========== Seller Notification Report ==========

  // GET /admin/seller-notifications/report?from=YYYY-MM-DD&to=YYYY-MM-DD
  // Leads successfully sent per seller in the period (inclusive, America/Sao_Paulo).
  // Excludes the generic default group (receives every lead) and backfilled
  // rows whose seller could not be resolved (destinationType 'unknown').
  fastify.get<{ Querystring: { from?: string; to?: string } }>(
    '/admin/seller-notifications/report',
    async (request, reply) => {
      const { from, to } = request.query;
      const isDate = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
      if (!isDate(from) || !isDate(to)) {
        return reply.code(400).send({ error: 'from and to are required (YYYY-MM-DD)' });
      }

      const rows = await prisma.$queryRaw<Array<{
        sellerName: string | null;
        sellerEmail: string | null;
        groupName: string | null;
        leads: bigint;
        notifications: bigint;
      }>>`
        SELECT "sellerName", "sellerEmail", "groupName",
               count(DISTINCT coalesce("leadId", "leadPhone")) AS leads,
               count(*) AS notifications
        FROM "SellerNotificationLog"
        WHERE status = 'sent'
          AND "destinationType" NOT IN ('default_group', 'unknown')
          AND (("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') >= ${from}::date
          AND (("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') < (${to}::date + 1)
        GROUP BY "sellerName", "sellerEmail", "groupName"
        ORDER BY leads DESC
      `;

      const sellers = rows.map((r) => ({
        ...r,
        leads: Number(r.leads),
        notifications: Number(r.notifications),
      }));

      return {
        from,
        to,
        totalLeads: sellers.reduce((sum, r) => sum + r.leads, 0),
        sellers,
      };
    },
  );

  // GET /admin/seller-notifications?from=YYYY-MM-DD&to=YYYY-MM-DD
  // Every send attempt to a seller (phone template or mapped group) in the
  // period, newest first — powers the per-seller report page. Includes failed
  // attempts so template delivery problems are visible. Excludes the generic
  // default group and unresolved backfill rows (destinationType 'unknown').
  fastify.get<{ Querystring: { from?: string; to?: string } }>(
    '/admin/seller-notifications',
    async (request, reply) => {
      const { from, to } = request.query;
      const isDate = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
      if (!isDate(from) || !isDate(to)) {
        return reply.code(400).send({ error: 'from and to are required (YYYY-MM-DD)' });
      }

      const LIMIT = 5000;
      const rows = await prisma.$queryRaw<Array<{
        id: string;
        leadId: string | null;
        leadName: string | null;
        leadPhone: string | null;
        vehicleUrl: string | null;
        sellerName: string | null;
        sellerPhone: string | null;
        sellerEmail: string | null;
        groupName: string | null;
        destination: string;
        destinationType: string;
        channel: string | null;
        status: string;
        error: string | null;
        reason: string | null;
        createdAt: Date;
        apiStatus: string | null;
        apiLeadId: string | null;
        apiError: string | null;
      }>>`
        SELECT n.id, n."leadId", n."leadName", n."leadPhone", n."vehicleUrl",
               n."sellerName", n."sellerPhone", n."sellerEmail", n."groupName",
               n.destination, n."destinationType", n.channel, n.status, n.error, n.reason,
               n."createdAt",
               a.status AS "apiStatus", a."apiLeadId", a.error AS "apiError"
        FROM "SellerNotificationLog" n
        LEFT JOIN LATERAL (
          SELECT l.status, l."apiLeadId", l.error
          FROM "LeadApiLog" l
          WHERE l."leadId" = n."leadId"
            AND l."vehicleUrl" = n."vehicleUrl"
            AND l."createdAt" <= n."createdAt"
          ORDER BY l."createdAt" DESC
          LIMIT 1
        ) a ON true
        WHERE n."destinationType" NOT IN ('default_group', 'unknown')
          AND ((n."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') >= ${from}::date
          AND ((n."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') < (${to}::date + 1)
        ORDER BY n."createdAt" DESC
        LIMIT ${LIMIT + 1}
      `;

      return {
        from,
        to,
        truncated: rows.length > LIMIT,
        notifications: rows.slice(0, LIMIT),
      };
    },
  );

  // GET /admin/lead-api-logs?from=YYYY-MM-DD&to=YYYY-MM-DD
  // Resposta da API da AutosCar por lead: totais do período e a lista do que
  // não foi confirmado (inclui leads sem vendedor, que não saem no relatório).
  fastify.get<{ Querystring: { from?: string; to?: string } }>(
    '/admin/lead-api-logs',
    async (request, reply) => {
      const { from, to } = request.query;
      const isDate = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
      if (!isDate(from) || !isDate(to)) {
        return reply.code(400).send({ error: 'from and to are required (YYYY-MM-DD)' });
      }
      const start = new Date(`${from}T00:00:00-03:00`);
      const end = new Date(new Date(`${to}T00:00:00-03:00`).getTime() + 86_400_000);
      const createdAt = { gte: start, lt: end };
      const [groups, problems] = await Promise.all([
        prisma.leadApiLog.groupBy({ by: ['status'], where: { createdAt }, _count: { _all: true } }),
        prisma.leadApiLog.findMany({
          where: { createdAt, status: { not: 'registered' } },
          orderBy: { createdAt: 'desc' },
          take: 200,
        }),
      ]);
      const count = (s: string) => groups.find((g) => g.status === s)?._count._all ?? 0;
      return {
        from,
        to,
        registered: count('registered'),
        unconfirmed: count('unconfirmed'),
        failed: count('failed'),
        problems,
      };
    },
  );

  // POST /admin/seller-notifications/resend-failed { from, to } — retry every
  // failed send in the period in the background (groups, phones, default group).
  fastify.post<{ Body: { from?: string; to?: string } }>(
    '/admin/seller-notifications/resend-failed',
    async (request, reply) => {
      const { from, to } = request.body ?? {};
      const isDate = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
      if (!isDate(from) || !isDate(to)) {
        return reply.code(400).send({ error: 'from and to are required (YYYY-MM-DD)' });
      }
      const result = await resendFailedInPeriod(from!, to!);
      if (result.error) return reply.code(409).send({ error: result.error });
      return result;
    },
  );

  // POST /admin/seller-notifications/:id/resend — retry a failed send to the
  // same seller destination (e.g. "No Evolution API instance for groups").
  fastify.post<{ Params: { id: string } }>(
    '/admin/seller-notifications/:id/resend',
    async (request, reply) => {
      const result = await resendSellerNotification(request.params.id);
      if (!result.sent) {
        return reply.code(result.status ?? 500).send({ error: result.error });
      }
      return { sent: true };
    },
  );
}
