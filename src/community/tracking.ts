// Rastreio do grupo: link das ofertas, cliques, membros e resultado no painel.
import { createHash } from 'node:crypto';
import prisma from '../db/prisma.js';
import { phoneKey, vehicleKey } from '../crm/vehicle-url.js';
import type { Utm } from '../whatsapp/campaign.js';
import { shortAdUrl } from './content.js';
import { modelName, priceBand, yearBand } from './mix.js';

const DAY = 24 * 60 * 60 * 1000;
const LINK_BASE = (process.env.COMMUNITY_LINK_BASE || 'https://crm.autoscar.com.br').replace(/\/+$/, '');

export const groupCampaign = (n: number) => `ofertas-${String(n).padStart(2, '0')}`;

/** Página do carro no portal, com o UTM do grupo. */
export function siteLink(adId: number, group: number): string {
  return `${shortAdUrl(adId)}?utm_source=whatsapp&utm_medium=grupo&utm_campaign=${groupCampaign(group)}`;
}

/** Link que vai na oferta. "tracked" passa pelo nosso servidor e conta o clique. */
export function offerLink(adId: number, group: number, mode: string): string {
  return mode === 'tracked' ? `${LINK_BASE}/c/${adId}-${group}` : siteLink(adId, group);
}

const BOT = /bot|crawl|spider|preview|facebookexternalhit|whatsapp\/|curl|wget|python|headless|monitor/i;

export interface ClickInput {
  kind: 'ad' | 'join';
  adId?: number;
  groupNumber?: number;
  source?: string;
  ip: string;
  userAgent: string;
}

/** Registra o clique; ignora robôs e o mesmo aparelho repetindo em 30 minutos. */
export async function recordClick(c: ClickInput): Promise<boolean> {
  if (!c.userAgent || BOT.test(c.userAgent)) return false;
  const day = new Date().toISOString().slice(0, 10);
  const visitor = createHash('sha256')
    .update(`${process.env.JWT_SECRET ?? ''}|${day}|${c.ip}|${c.userAgent}`)
    .digest('hex')
    .slice(0, 16);
  const repeated = await prisma.communityClick.findFirst({
    where: { visitor, kind: c.kind, adId: c.adId ?? null, createdAt: { gte: new Date(Date.now() - 30 * 60_000) } },
    select: { id: true },
  });
  if (repeated) return false;
  await prisma.communityClick.create({
    data: { kind: c.kind, adId: c.adId, groupNumber: c.groupNumber, source: c.source, visitor },
  });
  return true;
}

/** Atualiza quem entrou e quem saiu de um grupo. */
export async function syncMembers(groupNumber: number, phones: string[]): Promise<void> {
  const now = [...new Set(phones.map((p) => phoneKey(p)).filter((k): k is string => !!k))];
  if (now.length === 0) return; // leitura sem telefones: não marca ninguém como saído
  await prisma.communityMember.createMany({ data: now.map((k) => ({ groupNumber, phoneKey: k })), skipDuplicates: true });
  await prisma.communityMember.updateMany({ where: { groupNumber, phoneKey: { in: now }, leftAt: { not: null } }, data: { leftAt: null } });
  await prisma.communityMember.updateMany({ where: { groupNumber, phoneKey: { notIn: now }, leftAt: null }, data: { leftAt: new Date() } });
}

/** "ad:319208" → 319208 */
function adIdOf(url: string | null): number | null {
  const m = vehicleKey(url)?.match(/^ad:(\d+)$/);
  return m ? Number(m[1]) : null;
}

/**
 * Contato que chegou pelo link do grupo. Um registro por pessoa e carro: quem
 * já era lead e volta pelo grupo também conta, e quem chama por 2 carros conta 2.
 */
export async function recordGroupContact(leadId: string, message: string, utm: Utm): Promise<void> {
  if (utm.utmSource !== 'whatsapp' || utm.utmMedium !== 'grupo') return;
  const adId = adIdOf(message.match(/https?:\/\/\S+/)?.[0] ?? null);
  const seen = await prisma.communityClick.findFirst({ where: { kind: 'lead', visitor: leadId, adId }, select: { id: true } });
  if (seen) return;
  const groupNumber = Number(utm.utmCampaign?.match(/^ofertas-(\d+)$/)?.[1]) || null;
  await prisma.communityClick.create({ data: { kind: 'lead', visitor: leadId, adId, groupNumber } });
}

/** Modelos com mais interesse em 14 dias (contato vale 3, clique 1, voto 1). */
export async function hotModels(limit = 10): Promise<Set<string>> {
  const since = new Date(Date.now() - 14 * DAY);
  const [clicks, polls] = await Promise.all([
    prisma.communityClick.findMany({ where: { kind: { in: ['ad', 'lead'] }, createdAt: { gte: since } }, select: { kind: true, adId: true } }),
    prisma.communityPost.findMany({ where: { type: 'poll', createdAt: { gte: since } }, select: { payload: true } }),
  ]);
  const points = new Map<number, number>();
  for (const c of clicks) if (c.adId) points.set(c.adId, (points.get(c.adId) ?? 0) + (c.kind === 'lead' ? 3 : 1));
  const ads = await prisma.catalogAd.findMany({ where: { id: { in: [...points.keys()] } }, select: { id: true, brand: true, model: true } });
  const score = new Map<string, number>();
  const add = (k: string, n: number) => k && score.set(k, (score.get(k) ?? 0) + n);
  for (const a of ads) add(modelName(a).toLowerCase(), points.get(a.id) ?? 0);
  for (const p of polls) {
    for (const [o, n] of Object.entries(((p.payload as any)?.results?.counts ?? {}) as Record<string, number>)) if (n > 0) add(o.toLowerCase(), n);
  }
  return new Set([...score].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([k]) => k));
}

interface Tally {
  label: string;
  offers: number;
  clicks: number;
  leads: number;
}

/** Tudo que o painel mostra na aba Resultados. */
export async function insights(days: number) {
  const since = new Date(Date.now() - days * DAY);
  const [posts, clicks, leads, activeMembers, joined, left, config] = await Promise.all([
    prisma.communityPost.findMany({
      where: { createdAt: { gte: since }, status: { in: ['sent', 'partial', 'running'] }, type: { not: 'catalog_sync' } },
      select: { id: true, type: true, payload: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.communityClick.findMany({ where: { createdAt: { gte: since } } }),
    prisma.lead.findMany({
      where: { createdAt: { gte: since } },
      select: { id: true, phone: true, contactPhone: true },
    }),
    prisma.communityMember.findMany({ where: { leftAt: null }, select: { phoneKey: true, firstSeenAt: true } }),
    prisma.communityMember.count({ where: { firstSeenAt: { gte: since } } }),
    prisma.communityMember.count({ where: { leftAt: { gte: since } } }),
    prisma.communityConfig.findUnique({ where: { id: 'default' }, select: { linkMode: true } }),
  ]);

  const offered = new Map<number, number>();
  for (const p of posts) for (const a of ((p.payload as any)?.ads ?? []) as { id: number }[]) offered.set(a.id, (offered.get(a.id) ?? 0) + 1);
  const adClicks = new Map<number, number>();
  for (const c of clicks) if (c.kind === 'ad' && c.adId) adClicks.set(c.adId, (adClicks.get(c.adId) ?? 0) + 1);
  const contacts = clicks.filter((c) => c.kind === 'lead');
  const adLeads = new Map<number, number>();
  for (const c of contacts) if (c.adId) adLeads.set(c.adId, (adLeads.get(c.adId) ?? 0) + 1);
  const groupLeadIds = [...new Set(contacts.map((c) => c.visitor))];
  const leadsToSeller = await prisma.lead.count({ where: { id: { in: groupLeadIds }, sellerNotifiedAt: { gte: since } } });
  const memberKeys = new Set(activeMembers.map((m) => m.phoneKey));
  const memberLeads = leads.filter((l) => !groupLeadIds.includes(l.id) && memberKeys.has(phoneKey(l.contactPhone?.trim() || l.phone) ?? '')).length;

  const ads = await prisma.catalogAd.findMany({
    where: { id: { in: [...new Set([...offered.keys(), ...adClicks.keys(), ...adLeads.keys()])] } },
  });
  const rows = ads.map((a) => ({ ad: a, offers: offered.get(a.id) ?? 0, clicks: adClicks.get(a.id) ?? 0, leads: adLeads.get(a.id) ?? 0 }));
  const byInterest = <X extends { clicks: number; leads: number; offers: number }>(a: X, b: X) => b.leads - a.leads || b.clicks - a.clicks || b.offers - a.offers;
  const tally = (label: (a: (typeof ads)[number]) => string, limit = 10): Tally[] => {
    const m = new Map<string, Tally>();
    for (const r of rows) {
      const k = label(r.ad) || 'Não informado';
      const t = m.get(k) ?? { label: k, offers: 0, clicks: 0, leads: 0 };
      t.offers += r.offers;
      t.clicks += r.clicks;
      t.leads += r.leads;
      m.set(k, t);
    }
    return [...m.values()].sort(byInterest).slice(0, limit);
  };

  const joins = clicks.filter((c) => c.kind === 'join');
  const joinSources = new Map<string, number>();
  for (const j of joins) joinSources.set(j.source ?? 'sem origem', (joinSources.get(j.source ?? 'sem origem') ?? 0) + 1);

  return {
    days,
    linkMode: config?.linkMode ?? 'site',
    funnel: {
      joinClicks: joins.length,
      members: activeMembers.length,
      joined,
      left,
      offers: [...offered.values()].reduce((a, b) => a + b, 0),
      adClicks: [...adClicks.values()].reduce((a, b) => a + b, 0),
      carsClicked: adClicks.size,
      contacts: contacts.length,
      leads: groupLeadIds.length,
      leadsToSeller,
      memberLeads,
    },
    joinSources: [...joinSources].map(([source, n]) => ({ source, n })).sort((a, b) => b.n - a.n),
    cars: rows
      .filter((r) => r.clicks || r.leads)
      .sort(byInterest)
      .slice(0, 20)
      .map(({ ad, ...n }) => ({ id: ad.id, title: ad.title, year: ad.year, price: ad.price, city: ad.city, sellerName: ad.sellerName, photo: ad.photo, active: ad.active, ...n })),
    models: tally((a) => modelName(a)),
    years: tally((a) => yearBand(a.year)),
    prices: tally((a) => priceBand(a.price)),
    cities: tally((a) => a.city ?? ''),
    polls: posts
      .filter((p) => p.type === 'poll')
      .map((p) => {
        const x = (p.payload ?? {}) as any;
        const counts = (x.results?.counts ?? {}) as Record<string, number>;
        return {
          id: p.id,
          createdAt: p.createdAt,
          question: x.question ?? 'Enquete',
          voters: x.results?.voters ?? 0,
          updatedAt: x.results?.updatedAt ?? null,
          options: ((x.options ?? []) as string[]).map((o) => ({ label: o, votes: counts[o] ?? 0 })).sort((a, b) => b.votes - a.votes),
        };
      }),
  };
}
