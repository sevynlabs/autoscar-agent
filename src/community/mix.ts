// Rodada sortida: mistura faixas de ano, preço, lojas, modelos e cidades.
import type { RotationState } from './catalog.js';

export interface MixAd {
  id: number;
  brand: string | null;
  model: string | null;
  sellerName: string | null;
  city: string | null;
  year: string | null;
  price: number;
  /** Anúncio novo ou que acabou de baixar de preço: tem a preferência. */
  fresh: boolean;
}

export type YearBand = '2023+' | '2020-22' | '2018-19' | '2015-17' | '2012-14';

/** Ano de fabricação ("2012/2013" → 2012). */
export const fabricationYear = (year: string | null): number => Number(year?.match(/\d{4}/)?.[0] ?? 0);

export function yearBand(year: string | null): YearBand {
  const y = fabricationYear(year);
  if (y >= 2023) return '2023+';
  if (y >= 2020) return '2020-22';
  if (y >= 2018) return '2018-19';
  if (y >= 2015) return '2015-17';
  return '2012-14';
}

export function priceBand(price: number): string {
  if (price < 50_000) return 'até R$ 50 mil';
  if (price < 80_000) return 'R$ 50 a 80 mil';
  if (price < 120_000) return 'R$ 80 a 120 mil';
  if (price < 180_000) return 'R$ 120 a 180 mil';
  return 'acima de R$ 180 mil';
}

/** Ordem das faixas de ano em 20 ofertas: nunca duas iguais seguidas. */
const YEAR_PATTERN: YearBand[] = [
  '2023+', '2015-17', '2020-22', '2018-19', '2012-14',
  '2023+', '2020-22', '2015-17', '2018-19', '2023+',
  '2020-22', '2015-17', '2023+', '2018-19', '2020-22',
  '2012-14', '2023+', '2015-17', '2020-22', '2018-19',
];

export const modelName = (a: { brand: string | null; model: string | null }) => `${a.brand ?? ''} ${a.model ?? ''}`.trim();

/**
 * Escolhe `limit` carros. A cada 3, 2 são da cidade principal e 1 de outra; a
 * faixa de ano segue o padrão acima. Dentro disso evita repetir loja, modelo,
 * ano e faixa de preço. Uma em cada 5 vagas dá preferência ao que o público
 * mais clicou, chamou ou votou (`hot`). `accept` confere foto e preço ao vivo.
 */
export async function composeMix<T extends MixAd>(
  ads: T[],
  limit: number,
  opts: { isHome: (ad: T) => boolean; state: RotationState; hot?: Set<string>; accept: (ad: T) => Promise<boolean>; random?: () => number },
): Promise<T[]> {
  const random = opts.random ?? Math.random;
  const low = (s: string | null | undefined) => s?.trim().toLowerCase() ?? '';
  const pool = new Set(
    ads.map((ad) => ({
      ad,
      home: opts.isHome(ad),
      band: yearBand(ad.year),
      store: low(ad.sellerName) || `#${ad.id}`,
      model: low(modelName(ad)) || `#${ad.id}`,
      year: fabricationYear(ad.year),
      price: priceBand(ad.price),
      dice: random(),
    })),
  );
  type Item = typeof pool extends Set<infer U> ? U : never;
  const used = new Map<string, number>();
  const count = (k: string) => used.get(k) ?? 0;
  const out: T[] = [];
  let checks = 0;

  while (out.length < limit && pool.size && checks < limit * 6) {
    const i = out.length;
    const band = YEAR_PATTERN[i % YEAR_PATTERN.length];
    const home = i % 3 !== 1;
    const wantHot = i % 5 === 2;
    const rank = (c: Item) => [
      count(`s:${c.store}`),
      count(`m:${c.model}`),
      (c.band === band ? 0 : 2) + (c.home === home ? 0 : 1),
      wantHot && !opts.hot?.has(c.model) ? 1 : 0,
      count(`y:${c.year}`),
      count(`p:${c.price}`),
      c.ad.fresh ? 0 : 1,
      opts.state.recentModels.has(c.model) ? 1 : 0,
      c.home ? 0 : (opts.state.cities.get(low(c.ad.city)) ?? 0),
      opts.state.stores.get(c.store) ?? 0,
      c.dice,
    ];
    let best: Item | null = null;
    let bestRank: number[] = [];
    for (const c of pool) {
      const r = rank(c);
      const k = best ? r.findIndex((v, x) => v !== bestRank[x]) : 0;
      if (!best || (k >= 0 && r[k] < bestRank[k])) {
        best = c;
        bestRank = r;
      }
    }
    if (!best) break;
    pool.delete(best);
    checks++;
    if (!(await opts.accept(best.ad))) continue;
    out.push(best.ad);
    for (const k of [`s:${best.store}`, `m:${best.model}`, `y:${best.year}`, `p:${best.price}`]) used.set(k, count(k) + 1);
  }
  return out;
}
