// Espelho diário dos anúncios do portal autoscar.com.br na tabela CatalogAd.
// A API pública lista 12 anúncios por página; com order=1 a ordem é estável
// (sem ele, cada chamada vem embaralhada e a paginação repete/perde anúncios).
import type { Prisma } from '@prisma/client';
import prisma from '../db/prisma.js';
import { matchModels, type CatalogModel } from './poll-offers.js';
import { applyCommand, type Command } from './command.js';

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

/** Cidade principal do grupo: a maioria das ofertas de cada post sai dela. */
export const HOME_CITY = 'Uberlândia';
/** Só entram carros fabricados deste ano em diante. */
export const MIN_YEAR = 2012;

/**
 * Regras que valem para todo carro publicado no grupo. `year` é texto
 * "fabricação/modelo" ("2012/2013"): a comparação de texto olha a fabricação.
 */
export const publishable = () => ({
  active: true,
  photo: { not: null },
  year: { gte: String(MIN_YEAR) },
});

const inHome = { city: { equals: HOME_CITY, mode: 'insensitive' as const } };
const inAway = { city: { not: null }, NOT: inHome };

interface Rotatable {
  id: number;
  brand: string | null;
  model: string | null;
  sellerName: string | null;
  city?: string | null;
}

const storeKey = (ad: Rotatable) => ad.sellerName?.trim().toLowerCase() || `#${ad.id}`;
const modelKey = (ad: Rotatable) => `${ad.brand ?? ''} ${ad.model ?? ''}`.trim().toLowerCase() || `#${ad.id}`;
const cityKey = (ad: Rotatable) => ad.city?.trim().toLowerCase() ?? '';

export interface RotationState {
  stores: Map<string, number>;
  cities: Map<string, number>;
  recentModels: Set<string>;
}

/**
 * Rodízio: evita repetir loja, modelo e cidade na mesma lista e dá a vez à
 * cidade e à loja que estão há mais tempo sem aparecer no grupo (quem nunca
 * apareceu vem primeiro). `tiers` são listas em ordem de prioridade; dentro
 * delas, a ordem desempata.
 */
export function rotateStores<T extends Rotatable>(tiers: T[][], limit: number, state: RotationState): T[] {
  const pool = tiers.flatMap((ads, tier) =>
    ads.map((ad) => ({ ad, tier, store: storeKey(ad), model: modelKey(ad), city: cityKey(ad) })),
  );
  const stores = new Map<string, number>();
  const models = new Map<string, number>();
  const cities = new Map<string, number>();
  const out: T[] = [];
  while (out.length < limit && pool.length) {
    const rank = (c: (typeof pool)[number]) => [
      stores.get(c.store) ?? 0,
      models.get(c.model) ?? 0,
      c.tier,
      cities.get(c.city) ?? 0,
      state.cities.get(c.city) ?? 0,
      state.recentModels.has(c.model) ? 1 : 0,
      state.stores.get(c.store) ?? 0,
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
    cities.set(c.city, (cities.get(c.city) ?? 0) + 1);
  }
  return out;
}

/** Candidatos em ordem de preferência: cidade principal e demais cidades. */
export interface Candidates<T> {
  home: T[];
  away: T[];
}

/**
 * Monta o post intercalando as cidades: a cada 3 carros, 2 da cidade principal
 * e 1 de outra (principal, outra, principal...). `accept` confere a foto. Se um
 * dos lados acabar, o outro completa. Só repete loja ou modelo se não houver opção.
 */
export async function composePost<T extends Rotatable>(
  { home, away }: Candidates<T>,
  limit: number,
  accept: (ad: T) => Promise<boolean>,
): Promise<T[]> {
  const out: T[] = [];
  const rejected = new Set<number>();
  const take = async (queue: T[], allowRepeat: boolean): Promise<T | null> => {
    for (const ad of queue) {
      if (rejected.has(ad.id) || out.some((o) => o.id === ad.id)) continue;
      if (!allowRepeat && out.some((o) => storeKey(o) === storeKey(ad) || modelKey(o) === modelKey(ad))) continue;
      if (await accept(ad)) return ad;
      rejected.add(ad.id);
    }
    return null;
  };
  while (out.length < limit) {
    const [first, second] = out.length % 3 === 1 ? [away, home] : [home, away];
    const ad =
      (await take(first, false)) ?? (await take(first, true)) ?? (await take(second, false)) ?? (await take(second, true));
    if (!ad) break;
    out.push(ad);
  }
  return out;
}

/** Última vez que cada loja e cidade apareceu no grupo e modelos dos últimos 7 dias. */
async function rotationState(): Promise<RotationState> {
  const posted = await prisma.catalogAd.findMany({
    where: { lastPostedAt: { not: null } },
    select: { id: true, brand: true, model: true, sellerName: true, city: true, lastPostedAt: true },
  });
  const state: RotationState = { stores: new Map(), cities: new Map(), recentModels: new Set() };
  for (const ad of posted) {
    const at = ad.lastPostedAt!.getTime();
    state.stores.set(storeKey(ad), Math.max(state.stores.get(storeKey(ad)) ?? 0, at));
    state.cities.set(cityKey(ad), Math.max(state.cities.get(cityKey(ad)) ?? 0, at));
    if (at >= Date.now() - 7 * DAY) state.recentModels.add(modelKey(ad));
  }
  return state;
}

const notRecentlyPosted = () => ({
  OR: [{ lastPostedAt: null }, { lastPostedAt: { lt: new Date(Date.now() - 14 * DAY) } }],
});

type CityFilter = typeof inHome | typeof inAway;

/** Roda a mesma busca para a cidade principal e para as demais. */
async function byCity<T extends Rotatable>(limit: number, tiersFor: (city: CityFilter) => Promise<T[][]>): Promise<Candidates<T>> {
  const [state, home, away] = await Promise.all([rotationState(), tiersFor(inHome), tiersFor(inAway)]);
  return { home: rotateStores(home, limit, state), away: rotateStores(away, limit, state) };
}

/**
 * Anúncios novos no portal ainda não postados: primeiro os das últimas 36
 * horas, depois os da última semana (há dias sem anúncio novo na cidade principal).
 */
export async function findNewAds(limit: number) {
  const fresh = Date.now() - 1.5 * DAY;
  const since = new Date(Date.now() - 7 * DAY);
  return byCity(limit, async (city) => {
    const ads = await prisma.catalogAd.findMany({
      where: {
        ...publishable(),
        ...city,
        lastPostedAt: null,
        OR: [{ firstSeenAt: { gte: since } }, { adCreatedAt: { gte: since } }],
      },
      orderBy: { adCreatedAt: 'desc' },
      take: 300,
    });
    const isFresh = (a: (typeof ads)[number]) => Math.max(a.firstSeenAt.getTime(), a.adCreatedAt?.getTime() ?? 0) >= fresh;
    return [ads.filter(isFresh), ads.filter((a) => !isFresh(a))];
  });
}

/**
 * Oportunidades: primeiro as quedas de preço recentes, depois os carros mais
 * baratos do catálogo que não foram postados nos últimos 14 dias.
 */
export async function findDeals(limit: number) {
  return byCity(limit, async (city) => {
    const drops = await prisma.catalogAd.findMany({
      where: {
        ...publishable(),
        ...city,
        priceDroppedAt: { gte: new Date(Date.now() - 3 * DAY) },
        ...notRecentlyPosted(),
      },
      orderBy: { priceDroppedAt: 'desc' },
      take: Math.max(50, limit * 2),
    });
    const cheap = await prisma.catalogAd.findMany({
      where: {
        ...publishable(),
        ...city,
        price: { gte: 10_000 }, // descarta preço simbólico/erro de cadastro
        id: { notIn: drops.map((d) => d.id) },
        ...notRecentlyPosted(),
      },
      orderBy: { price: 'asc' },
      take: Math.max(50, limit * 2),
    });
    return [drops, cheap];
  });
}

/** Ofertas variadas: qualquer carro do catálogo, sorteado, com rodízio de cidades, lojas e modelos. */
export async function findVariety(limit: number) {
  return byCity(limit, async (city) => {
    const ads = await prisma.catalogAd.findMany({
      where: { ...publishable(), ...city, price: { gte: 10_000 }, ...notRecentlyPosted() },
    });
    for (let i = ads.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ads[i], ads[j]] = [ads[j], ads[i]];
    }
    return [ads];
  });
}

/** Carros de um modelo pedido na enquete ("Jeep Compass"), com o mesmo rodízio das outras rodadas. */
export async function findRequested(option: string, limit: number) {
  const models = await prisma.catalogAd.groupBy({ by: ['brand', 'model'], where: { ...publishable(), model: { not: null } } });
  const wanted = matchModels(option, models);
  if (wanted.length === 0) return { home: [], away: [] };
  return byCity(limit, async (city) => {
    const ads = await prisma.catalogAd.findMany({
      where: {
        ...publishable(),
        ...city,
        price: { gte: 10_000 },
        AND: [{ OR: wanted.map((m) => ({ brand: m.brand, model: m.model })) }, notRecentlyPosted()],
      },
    });
    for (let i = ads.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ads[i], ads[j]] = [ads[j], ads[i]];
    }
    return [ads];
  });
}

/** Modelos e cidades que existem hoje no portal, para entender o comando do painel. */
export async function commandVocabulary(): Promise<{ models: CatalogModel[]; cities: string[] }> {
  const [models, cities] = await Promise.all([
    prisma.catalogAd.groupBy({ by: ['brand', 'model'], where: { active: true, model: { not: null } } }),
    prisma.catalogAd.groupBy({ by: ['city'], where: { active: true, city: { not: null } } }),
  ]);
  return { models, cities: cities.map((c) => c.city!) };
}

/**
 * Carros de um comando do painel. Valem as regras do grupo (foto, 2012 em
 * diante) e o carro enviado nos últimos 14 dias fica de fora (`recent` conta
 * quantos). Com ordem pedida ("mais baratos") ela manda; sem ordem, vale o
 * mesmo rodízio de cidades e lojas das outras rodadas.
 */
export async function findByCommand(cmd: Command) {
  const all = await prisma.catalogAd.findMany({ where: { ...publishable(), price: { gte: 10_000 } } });
  const { ads: matched, ignored, targets } = applyCommand(cmd, all);
  const cutoff = Date.now() - 14 * DAY;
  const free = matched.filter((a) => !a.lastPostedAt || a.lastPostedAt.getTime() < cutoff);
  let candidates: Candidates<(typeof all)[number]>;
  if (cmd.sort) {
    candidates = { home: free, away: [] };
  } else {
    for (let i = free.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [free[i], free[j]] = [free[j], free[i]];
    }
    const state = await rotationState();
    const isHome = (a: (typeof all)[number]) => a.city?.trim().toLowerCase() === HOME_CITY.toLowerCase();
    candidates = {
      home: rotateStores([free.filter(isHome)], free.length, state),
      away: rotateStores([free.filter((a) => !isHome(a))], free.length, state),
    };
  }
  return { candidates, ordered: cmd.sort !== null, total: free.length, recent: matched.length - free.length, ignored, targets };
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
