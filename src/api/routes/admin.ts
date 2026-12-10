import { FastifyInstance } from 'fastify';
import prisma from '../../db/prisma.js';
import { resendSellerNotification, resendFailedInPeriod } from '../../crm/seller-notification.service.js';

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
      const res = await fetch('https://dhqmwf73sb.execute-api.us-east-1.amazonaws.com/prd/advertisementLeads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leadPhone: '5500000000000', // Dummy phone for lookup
          leadName: 'Consulta',
          link: url,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) {
        return reply.code(res.status).send({ error: 'API returned error', status: res.status });
      }

      const data = await res.json() as any;
      const seller = data.customer;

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
      }>>`
        SELECT id, "leadId", "leadName", "leadPhone", "vehicleUrl",
               "sellerName", "sellerPhone", "sellerEmail", "groupName",
               destination, "destinationType", channel, status, error, reason,
               "createdAt"
        FROM "SellerNotificationLog"
        WHERE "destinationType" NOT IN ('default_group', 'unknown')
          AND (("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') >= ${from}::date
          AND (("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') < (${to}::date + 1)
        ORDER BY "createdAt" DESC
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

  // GET /admin/unanswered-leads?from=YYYY-MM-DD&to=YYYY-MM-DD
  // Leads whose last message is theirs and got no AI reply (e.g. the AI was
  // down: out of OpenAI credits / invalid key) and were never sent to the
  // sellers. Only counts leads whose last message is 10+ minutes old, so a
  // conversation in progress doesn't show up.
  fastify.get<{ Querystring: { from?: string; to?: string } }>(
    '/admin/unanswered-leads',
    async (request, reply) => {
      const { from, to } = request.query;
      const isDate = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
      if (!isDate(from) || !isDate(to)) {
        return reply.code(400).send({ error: 'from and to are required (YYYY-MM-DD)' });
      }
      const rows = await prisma.$queryRaw<Array<{
        leadId: string;
        name: string | null;
        phone: string;
        contactPhone: string | null;
        vehicleUrl: string | null;
        stageName: string | null;
        lastMessage: string;
        lastAt: Date;
        unanswered: number;
      }>>`
        WITH last AS (
          SELECT DISTINCT ON (m."conversationId")
                 m."conversationId", m.role, m.content, m."createdAt"
          FROM "Message" m
          WHERE m.role IN ('lead', 'agent', 'human', 'admin')
          ORDER BY m."conversationId", m."createdAt" DESC
        )
        SELECT l.id AS "leadId", l.name, l.phone, l."contactPhone", l."vehicleUrl",
               s.name AS "stageName", last.content AS "lastMessage", last."createdAt" AS "lastAt",
               (SELECT COUNT(*)::int FROM "Message" m2
                 WHERE m2."conversationId" = c.id AND m2.role = 'lead'
                   AND m2."createdAt" > COALESCE((SELECT MAX(m3."createdAt") FROM "Message" m3
                     WHERE m3."conversationId" = c.id AND m3.role IN ('agent', 'human', 'admin')), 'epoch')
               ) AS unanswered
        FROM last
        JOIN "Conversation" c ON c.id = last."conversationId"
        JOIN "Lead" l ON l.id = c."leadId"
        LEFT JOIN "Stage" s ON s.id = l."stageId"
        WHERE last.role = 'lead'
          AND l."sellerNotifiedAt" IS NULL
          AND last."createdAt" < NOW() - INTERVAL '10 minutes'
          AND ((last."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') >= ${from}::date
          AND ((last."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo') < (${to}::date + 1)
        ORDER BY last."createdAt" DESC
        LIMIT 5000
      `;
      return { from, to, leads: rows };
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
