// Espelho diário dos anúncios do portal autoscar.com.br na tabela CatalogAd.
// A API pública lista 12 anúncios por página; com order=1 a ordem é estável
// (sem ele, cada chamada vem embaralhada e a paginação repete/perde anúncios).
import type { Prisma } from '@prisma/client';
import prisma from '../db/prisma.js';

const API_BASE = 'https://dhqmwf73sb.execute-api.us-east-1.amazonaws.com/prd';
// As fotos dos anúncios (images/users/...) ficam no bucket autoscar-assets-prd;
// o autoscar-storage-prd responde 404 para elas.
const PHOTO_BASE = 'https://autoscar-assets-prd.s3.amazonaws.com/';
const MAX_PAGES = 1000;

function slug(s: string): string {
  return s.toLowerCase().trim().replace(/\s+/g, '-');
}

/** Mesma URL pública que o agente SDR monta em autoscar.search.ts. */
export function buildAdUrl(v: any): string {
  const model = v.model ?? {};
  const state = (v.state ?? '').toLowerCase();
  const city = slug(v.city ?? '');
  const brand = slug(model.brandName ?? '');
  const modelName = slug(model.name ?? '');
  const version = (model.version ?? '').toLowerCase().replace(/[./]+/g, '.').replace(/\s+/g, '-');
  return `https://www.autoscar.com.br/carros/${state}/${city}/id${v.user?.id ?? ''}/${brand}/${modelName}/${version}/${v.id}`;
}

function kmOf(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 0 || n >= 900_000) return null;
  return n;
}

async function fetchPage(page: number): Promise<any[] | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${API_BASE}/advertisement?page=${page}&order=1`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      // Depois da última página a API responde corpo vazio.
      if (!text) return [];
      const json = JSON.parse(text);
      return Array.isArray(json?.data) ? json.data : [];
    } catch {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  return null;
}

export interface SyncResult {
  pages: number;
  seen: number;
  created: number;
  priceDrops: number;
  deactivated: number;
  complete: boolean;
}

export async function syncCatalog(): Promise<SyncResult> {
  const startedAt = new Date();
  const result: SyncResult = { pages: 0, seen: 0, created: 0, priceDrops: 0, deactivated: 0, complete: false };

  const existing = new Map(
    (await prisma.catalogAd.findMany({ select: { id: true, price: true } })).map((a) => [a.id, a.price]),
  );
  const firstSync = existing.size === 0;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const items = await fetchPage(page);
    if (items === null) break; // falha de rede: não desativa nada
    if (items.length === 0) {
      result.complete = true;
      break;
    }
    result.pages = page;

    // Poucas consultas por página: novos em lote, preço mudado um a um,
    // e o resto só ganha "visto agora" num único updateMany.
    const toCreate: Prisma.CatalogAdCreateManyInput[] = [];
    const unchanged: number[] = [];

    for (const v of items) {
      const id = Number(v.id);
      const price = Math.round(Number(v.price) || 0);
      if (!id || price <= 0) continue;
      const m = v.model ?? {};
      // O grupo é de carros: motos (model.type "2") ficam de fora e, como não
      // são "vistas", são desativadas no fim de uma leitura completa.
      if (String(m.type ?? '1') !== '1') continue;
      result.seen++;
      const data = {
        title: `${m.brandName ?? ''} ${m.name ?? ''} ${m.version ?? ''}`.replace(/\s+/g, ' ').trim(),
        brand: m.brandName ?? null,
        model: m.name ?? null,
        version: m.version ?? null,
        year: m.fabricationYear || m.modelYear ? `${m.fabricationYear ?? ''}/${m.modelYear ?? ''}` : null,
        // Quilometragem absurda (ex.: 999.999) é placeholder de cadastro: não mostra.
        km: kmOf(v.mileage),
        photo: Array.isArray(v.photoUrl) && v.photoUrl[0] ? `${PHOTO_BASE}${v.photoUrl[0]}` : null,
        url: buildAdUrl(v),
        city: v.city ?? null,
        state: v.state ?? null,
        sellerName: v.user?.fantasyName || v.user?.name || null,
        adCreatedAt: v.create_date ? new Date(v.create_date) : null,
        lastSeenAt: new Date(),
        active: true,
      };

      const oldPrice = existing.get(id);
      if (oldPrice === undefined) {
        // Na primeira carga não existe "novo": marca como visto há muito tempo
        // para não despejar o catálogo inteiro como novidade.
        toCreate.push({ id, price, ...data, ...(firstSync ? { firstSeenAt: new Date(0) } : {}) });
        existing.set(id, price);
      } else if (price < oldPrice) {
        await prisma.catalogAd.update({
          where: { id },
          data: { ...data, price, previousPrice: oldPrice, priceDroppedAt: new Date() },
        });
        existing.set(id, price);
        result.priceDrops++;
      } else if (price !== oldPrice) {
        await prisma.catalogAd.update({ where: { id }, data: { ...data, price } });
        existing.set(id, price);
      } else {
        unchanged.push(id);
      }
    }

    if (toCreate.length) {
      result.created += (await prisma.catalogAd.createMany({ data: toCreate, skipDuplicates: true })).count;
    }
    if (unchanged.length) {
      await prisma.catalogAd.updateMany({ where: { id: { in: unchanged } }, data: { lastSeenAt: new Date(), active: true } });
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  if (result.complete) {
    const { count } = await prisma.catalogAd.updateMany({
      where: { active: true, lastSeenAt: { lt: startedAt } },
      data: { active: false },
    });
    result.deactivated = count;
  }

  console.log(JSON.stringify({ level: 'info', msg: '[community] catálogo sincronizado', ...result }));
  return result;
}

const DAY = 24 * 60 * 60 * 1000;

interface Rotatable {
  id: number;
  brand: string | null;
  model: string | null;
  sellerName: string | null;
}

const storeKey = (ad: Rotatable) => ad.sellerName?.trim().toLowerCase() || `#${ad.id}`;
const modelKey = (ad: Rotatable) => `${ad.brand ?? ''} ${ad.model ?? ''}`.trim().toLowerCase() || `#${ad.id}`;

/**
 * Rodízio: evita repetir loja e modelo no mesmo post e dá a vez à loja que está
 * há mais tempo sem aparecer no grupo (quem nunca apareceu vem primeiro).
 * `tiers` são listas em ordem de prioridade; dentro delas, a ordem desempata.
 */
export function rotateStores<T extends Rotatable>(
  tiers: T[][],
  limit: number,
  storeLastPosted: Map<string, number>,
  recentModels: Set<string> = new Set(),
): T[] {
  const pool = tiers.flatMap((ads, tier) => ads.map((ad) => ({ ad, tier, store: storeKey(ad), model: modelKey(ad) })));
  const stores = new Map<string, number>();
  const models = new Map<string, number>();
  const out: T[] = [];
  while (out.length < limit && pool.length) {
    const rank = (c: (typeof pool)[number]) => [
      stores.get(c.store) ?? 0,
      models.get(c.model) ?? 0,
      c.tier,
      recentModels.has(c.model) ? 1 : 0,
      storeLastPosted.get(c.store) ?? 0,
    ];
    let best = 0;
    let bestRank = rank(pool[0]);
    for (let i = 1; i < pool.length; i++) {
      const r = rank(pool[i]);
      const k = r.findIndex((v, x) => v !== bestRank[x]);
      if (k >= 0 && r[k] < bestRank[k]) {
        best = i;
        bestRank = r;
      }
    }
    const [c] = pool.splice(best, 1);
    out.push(c.ad);
    stores.set(c.store, (stores.get(c.store) ?? 0) + 1);
    models.set(c.model, (models.get(c.model) ?? 0) + 1);
  }
  return out;
}

/** Última vez que cada loja apareceu no grupo e modelos postados nos últimos 7 dias. */
async function rotationState() {
  const posted = await prisma.catalogAd.findMany({
    where: { lastPostedAt: { not: null } },
    select: { id: true, brand: true, model: true, sellerName: true, lastPostedAt: true },
  });
  const stores = new Map<string, number>();
  const recentModels = new Set<string>();
  for (const ad of posted) {
    const at = ad.lastPostedAt!.getTime();
    stores.set(storeKey(ad), Math.max(stores.get(storeKey(ad)) ?? 0, at));
    if (at >= Date.now() - 7 * DAY) recentModels.add(modelKey(ad));
  }
  return { stores, recentModels };
}

const notRecentlyPosted = () => ({
  OR: [{ lastPostedAt: null }, { lastPostedAt: { lt: new Date(Date.now() - 14 * DAY) } }],
});

/** Anúncios que entraram no portal nas últimas `hours` horas e ainda não foram postados. */
export async function findNewAds(limit: number, hours = 36) {
  const since = new Date(Date.now() - hours * 60 * 60 * 1000);
  const ads = await prisma.catalogAd.findMany({
    where: {
      active: true,
      lastPostedAt: null,
      photo: { not: null },
      OR: [{ firstSeenAt: { gte: since } }, { adCreatedAt: { gte: since } }],
    },
    orderBy: { adCreatedAt: 'desc' },
    take: 100,
  });
  const { stores } = await rotationState();
  return rotateStores([ads], limit, stores);
}

/**
 * Oportunidades: primeiro as quedas de preço recentes, depois os carros mais
 * baratos do catálogo que não foram postados nos últimos 14 dias.
 */
export async function findDeals(limit: number) {
  const drops = await prisma.catalogAd.findMany({
    where: {
      active: true,
      photo: { not: null },
      priceDroppedAt: { gte: new Date(Date.now() - 3 * DAY) },
      ...notRecentlyPosted(),
    },
    orderBy: { priceDroppedAt: 'desc' },
    take: 50,
  });
  const cheap = await prisma.catalogAd.findMany({
    where: {
      active: true,
      photo: { not: null },
      price: { gte: 10_000 }, // descarta preço simbólico/erro de cadastro
      id: { notIn: drops.map((d) => d.id) },
      ...notRecentlyPosted(),
    },
    orderBy: { price: 'asc' },
    take: 50,
  });
  const { stores } = await rotationState();
  return rotateStores([drops, cheap], limit, stores);
}

/** Ofertas variadas: qualquer carro do catálogo, sorteado, com rodízio de lojas e modelos. */
export async function findVariety(limit: number) {
  const ads = await prisma.catalogAd.findMany({
    where: { active: true, photo: { not: null }, price: { gte: 10_000 }, ...notRecentlyPosted() },
  });
  for (let i = ads.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ads[i], ads[j]] = [ads[j], ads[i]];
  }
  const { stores, recentModels } = await rotationState();
  return rotateStores([ads], limit, stores, recentModels);
}

/** Modelos mais anunciados — base para a enquete semanal. */
export async function popularModels(limit = 40): Promise<string[]> {
  const rows = await prisma.catalogAd.groupBy({
    by: ['brand', 'model'],
    where: { active: true, model: { not: null } },
    _count: { _all: true },
    orderBy: { _count: { id: 'desc' } },
    take: limit,
  });
  return rows.map((r) => `${r.brand ?? ''} ${r.model ?? ''}`.trim()).filter(Boolean);
}

export async function catalogStats() {
  const [active, newToday, drops] = await Promise.all([
    prisma.catalogAd.count({ where: { active: true } }),
    prisma.catalogAd.count({ where: { active: true, firstSeenAt: { gte: new Date(Date.now() - DAY) } } }),
    prisma.catalogAd.count({ where: { active: true, priceDroppedAt: { gte: new Date(Date.now() - 3 * DAY) } } }),
  ]);
  const last = await prisma.catalogAd.findFirst({ orderBy: { lastSeenAt: 'desc' }, select: { lastSeenAt: true } });
  return { active, newLast24h: newToday, priceDropsLast3d: drops, lastSyncAt: last?.lastSeenAt ?? null };
}
