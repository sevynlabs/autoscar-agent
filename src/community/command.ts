// Comando escrito no painel ("envie 5 Onix 2023 até 80 mil em Uberlândia"):
// vira filtros sobre o catálogo. Não depende de IA, então o mesmo pedido
// sempre dá o mesmo resultado.
import type { CatalogModel } from './poll-offers.js';

export interface CommandTarget {
  brand: string | null;
  model: string | null;
  /** Palavras que precisam estar no título (versão: "LTZ", "XEI", "Plus"). */
  terms: string[];
  /** Nomes do mesmo pedido ("Pulse" e "PULSE") dividem o grupo. */
  group: number;
  /** Quantos carros deste modelo ("3 HR-V e 2 Compass"). */
  quantity: number | null;
}

export type CommandSort = 'price' | 'newest' | 'km' | null;

export interface Command {
  targets: CommandTarget[];
  /** Palavras que não casaram com marca, modelo nem filtro, sem modelo antes delas. */
  terms: string[];
  years: number[];
  yearMin: number | null;
  yearMax: number | null;
  priceMin: number | null;
  priceMax: number | null;
  kmMax: number | null;
  cities: string[];
  quantity: number | null;
  sort: CommandSort;
  onlyDrops: boolean;
}

export interface CommandAd {
  title: string;
  brand: string | null;
  model: string | null;
  year: string | null;
  km: number | null;
  price: number;
  previousPrice: number | null;
  city: string | null;
}

const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const compact = (s: string) => plain(s).replace(/[^a-z0-9+]/g, '');
const words = (s: string) => plain(s).split(/[^a-z0-9+]+/).filter(Boolean);

const BRAND_ALIASES: Record<string, string> = {
  vw: 'volkswagen', volks: 'volkswagen', wolksvagen: 'volkswagen', gm: 'chevrolet', chevy: 'chevrolet',
  mercedes: 'mercedesbenz', mercedez: 'mercedesbenz', kia: 'kiamotors', chery: 'caoachery', caoa: 'caoachery', citroen: 'citroen',
};
/** O portal corta alguns nomes ("Grand" para Grand Siena): só valem com a palavra seguinte. */
const CUT_MODELS = new Set(['grand', 'santa', 'new', 'range', 'classe']);
/** Modelos só de números que não se confundem com ano nem quantidade. */
const SAFE_NUMERIC = new Set(['207', '208', '308', '408', '3008']);

const NUMBER_WORDS: Record<string, number> = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, doze: 12, quinze: 15, vinte: 20,
};

const STOP = new Set(
  `a o as os e ou de do da dos das em no na nos nas para pra pro pros por com sem que se ao aos ate mais menos so somente apenas
  envie envia enviar manda mande mandar poste posta postar publique publica publicar coloque coloca colocar mostre mostra mostrar busque busca buscar
  procure procura procurar separe separa separar selecione solte solta soltar divulgue divulga divulgar traga traz quero queria preciso gostaria pode poderia favor porfavor
  agente grupo grupos agora hoje ai la aqui me nos gente galera pessoal membros todos todas ola oi bom boa dia tarde noite
  carro carros veiculo veiculos automovel automoveis modelo modelos marca marcas ano anos versao versoes cidade cidades regiao loja lojas
  oferta ofertas opcao opcoes anuncio anuncios unidade unidades oportunidade oportunidades seminovo seminovos usado usados portal autoscar site
  preco precos valor valores reais real mil r km kms rodado rodados quilometros quilometragem barato baratos barata baratas novo novos nova novas
  exemplo tipo qualquer uns umas alguns algumas varios varias disponivel disponiveis entre partir acima abaixo cima diante frente menor maior conta desde maximo minimo
  estao esteja estejam sejam seja tenha tenham custando custa fabricacao fabricados`
    .split(/\s+/)
    .filter(Boolean),
);

function toNumber(raw: string, unit: string | undefined): number {
  const n = Number(raw.replace(/\.(?=\d{3}\b)/g, '').replace(',', '.'));
  return Math.round(unit ? n * 1000 : n);
}

export function parseCommand(text: string, models: CatalogModel[], cityNames: string[]): Command {
  const cmd: Command = {
    targets: [], terms: [], years: [], yearMin: null, yearMax: null, priceMin: null, priceMax: null,
    kmMax: null, cities: [], quantity: null, sort: null, onlyDrops: false,
  };
  let s = ` ${plain(text).replace(/\s+/g, ' ')} `;
  /** Tira o trecho do texto quando a função aceita (não devolve false). */
  const eat = (re: RegExp, use: (m: string[]) => boolean | void) => {
    s = s.replace(re, (...m) => (use(m as string[]) === false ? m[0] : ' '));
  };

  // Cidade primeiro: "Santa Vitória" não é modelo. Nomes maiores antes.
  for (const city of [...cityNames].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![a-z0-9])(?:(?:em|de|da|do|na|no) )?${plain(city).replace(/[^a-z0-9]+/g, '[^a-z0-9]+')}(?![a-z0-9])`, 'g');
    eat(re, () => { if (!cmd.cities.includes(city)) cmd.cities.push(city); });
  }

  // "Peugeot 2008" é modelo, não ano.
  s = s.replace(/peugeot 2008(?!\d)/g, 'peugeot modelo2008');

  // Ordem e queda de preço.
  eat(/\b(?:os |as )?(?:mais (?:baratos?|baratas?|em conta)|baratinhos?|menor(?:es)? precos?)\b/g, () => { cmd.sort = 'price'; });
  eat(/\b(?:os |as )?(?:menos rodad[oa]s?|menor(?:es)? (?:km|quilometragem)|baixa (?:km|quilometragem)|pouco rodad[oa]s?)\b/g, () => { cmd.sort = 'km'; });
  eat(/\b(?:os |as )?mais nov[oa]s\b/g, () => { cmd.sort = 'newest'; });
  eat(/\b(?:que )?(?:baix(?:ou|aram)|abaix(?:ou|aram)|caiu|cairam)(?: (?:de|o|no))?(?: preco)?\b|\b(?:queda de preco|com desconto|em promocao)\b/g, () => { cmd.onlyDrops = true; });

  // Quilometragem antes de preço: "até 50 mil km".
  const num = '(\\d[\\d.]*(?:,\\d+)?)(?: ?(mil|k)(?![a-z]))?';
  eat(new RegExp(`(?:com )?(?:ate|menos de|abaixo de|no maximo|maximo(?: de)?) ${num} ?(?:km|kms|quilometros)\\b(?: rodados)?`, 'g'), (m) => {
    cmd.kmMax = toNumber(m[1], m[2]);
  });

  // Preço: exige "mil", "R$" ou valor alto, para não confundir com ano ou quantidade.
  const cash = '(?:por )?(r\\$ ?)?';
  const isPrice = (value: number, rs: string | undefined, unit: string | undefined) =>
    Boolean(rs || unit) ? value >= 1000 : value >= 5000;
  eat(new RegExp(`(?:entre|de) ${cash}${num} (?:e|a|ate) ${cash}${num}(?: reais)?`, 'g'), (m) => {
    const unit2 = m[6];
    const hi = toNumber(m[5], unit2);
    const lo = toNumber(m[2], m[3] ?? (unit2 && Number(m[2].replace(/\D/g, '')) < 1000 ? unit2 : undefined));
    if (!isPrice(hi, m[4], unit2) || lo < 1000) return false;
    cmd.priceMin = Math.min(lo, hi);
    cmd.priceMax = Math.max(lo, hi);
  });
  eat(new RegExp(`(?:ate|abaixo de|menos de|no maximo|maximo(?: de)?|por menos de) ${cash}${num}(?: reais)?`, 'g'), (m) => {
    const v = toNumber(m[2], m[3]);
    if (!isPrice(v, m[1], m[3])) return false;
    cmd.priceMax = v;
  });
  eat(new RegExp(`(?:a partir de|acima de|mais de|no minimo|minimo(?: de)?) ${cash}${num}(?: reais)?`, 'g'), (m) => {
    const v = toNumber(m[2], m[3]);
    if (!isPrice(v, m[1], m[3])) return false;
    cmd.priceMin = v;
  });

  // Anos.
  const y = '((?:19|20)\\d\\d)(?!\\d)';
  eat(new RegExp(`(?:(?:entre|de|do) )?(?<!\\d)${y} ?(?:a|e|ate|/|-) ?(?:o )?${y}`, 'g'), (m) => {
    if (/ e /.test(m[0]) && !/entre/.test(m[0])) {
      cmd.years.push(Number(m[1]), Number(m[2])); // "2022 e 2023" são dois anos
      return;
    }
    cmd.yearMin = Math.min(Number(m[1]), Number(m[2]));
    cmd.yearMax = Math.max(Number(m[1]), Number(m[2]));
  });
  eat(new RegExp(`(?:a partir de|a partir do|acima de|desde|de) ?(?:ano )?${y} (?:pra|para) (?:cima|frente)|(?<!\\d)${y} (?:(?:pra|para) (?:cima|frente)|em diante|ou mais novos?)`, 'g'), (m) => {
    cmd.yearMin = Number(m[1] ?? m[2]);
  });
  eat(new RegExp(`(?:a partir d[eo]|desde|acima de)(?: ano)? ${y}`, 'g'), (m) => { cmd.yearMin = Number(m[1]); });
  eat(new RegExp(`(?:depois de|mais novos? que) ${y}`, 'g'), (m) => { cmd.yearMin = Number(m[1]) + 1; });
  eat(new RegExp(`(?:antes de|abaixo de) ${y}`, 'g'), (m) => { cmd.yearMax = Number(m[1]) - 1; });
  eat(new RegExp(`ate(?: o)?(?: ano)? ${y}`, 'g'), (m) => { cmd.yearMax = Number(m[1]); });
  eat(new RegExp(`(?<![a-z0-9])${y}`, 'g'), (m) => { cmd.years.push(Number(m[1])); });
  cmd.years = [...new Set(cmd.years)].sort();

  // Marca, modelo, quantidade e palavras de versão.
  const byModel = new Map<string, CatalogModel[]>();
  const byBrand = new Map<string, string[]>();
  for (const m of models) {
    if (m.model) byModel.set(compact(m.model), [...(byModel.get(compact(m.model)) ?? []), m]);
    if (m.brand) byBrand.set(compact(m.brand), [...new Set([...(byBrand.get(compact(m.brand)) ?? []), m.brand])]);
  }
  const tokens = words(s).map((t) => (t === 'modelo2008' ? '2008' : t));
  const brandAt = (i: number): { names: string[]; size: number } | null => {
    for (const size of [2, 1]) {
      const key = tokens.slice(i, i + size).join('');
      const names = tokens.length >= i + size ? byBrand.get(BRAND_ALIASES[key] ?? key) : undefined;
      if (names) return { names, size };
    }
    return null;
  };
  const modelAt = (i: number, brands: string[] | null): { found: CatalogModel[]; size: number; next?: string } | null => {
    for (const size of [4, 3, 2, 1]) {
      if (i + size > tokens.length) continue;
      const key = tokens.slice(i, i + size).join('');
      // "25 Stradas": sem modelo com esse nome, tenta o singular.
      const named = byModel.get(key) ?? (/[a-z]{3,}s$/.test(key) ? byModel.get(key.slice(0, -1)) : undefined) ?? [];
      const found = named.filter((m) => !brands || brands.includes(m.brand ?? ''));
      if (!found.length) continue;
      // "2 500" ou "1500" soltos não são modelo; com a marca antes, são.
      if (/^\d+$/.test(key) && !brands && !(size === 1 && SAFE_NUMERIC.has(key))) continue;
      if (CUT_MODELS.has(key)) {
        const next = tokens[i + 1];
        if (!next || STOP.has(next) || /^\d+$/.test(next)) continue;
        return { found, size: 2, next: `${key} ${next}` };
      }
      return { found, size };
    }
    return null;
  };

  let last: CommandTarget[] = [];
  let group = 0;
  let pending: number | null = null;
  const addTargets = (list: { brand: string | null; model: string | null; terms: string[] }[]) => {
    last = list.map((t) => ({ ...t, group, quantity: pending }));
    cmd.targets.push(...last);
    group++;
    pending = null;
  };
  for (let i = 0; i < tokens.length; ) {
    // Antes da marca: "Dolphin Mini" e "Mini Cooper" usam a mesma palavra.
    const direct = modelAt(i, null);
    const brand = brandAt(i);
    const withBrand = brand ? modelAt(i + brand.size, brand.names) : null;
    const hit = withBrand ?? direct;
    if (hit) {
      addTargets(hit.found.map((m) => ({ brand: m.brand, model: m.model, terms: hit.next ? [hit.next] : [] })));
      i += hit.size + (withBrand ? brand!.size : 0);
      continue;
    }
    if (brand) {
      addTargets(brand.names.map((b) => ({ brand: b, model: null, terms: [] })));
      i += brand.size;
      continue;
    }
    const t = tokens[i++];
    const n = /^\d{1,3}$/.test(t) ? Number(t) : NUMBER_WORDS[t];
    if (n && pending === null) {
      pending = n;
      if (cmd.quantity === null) cmd.quantity = n;
      continue;
    }
    if (STOP.has(t) || t in NUMBER_WORDS) continue;
    if (last.length) last.forEach((x) => x.terms.push(t));
    else if (!cmd.terms.includes(t)) cmd.terms.push(t);
  }
  // Um número só vale para o pedido todo ("6 Onix e HB20"); um por modelo, para cada um.
  const counted = new Set(cmd.targets.filter((t) => t.quantity !== null).map((t) => t.group));
  if (counted.size < 2) cmd.targets.forEach((t) => { t.quantity = null; });
  return cmd;
}

/** Como o portal abrevia no título o que as pessoas escrevem por extenso. */
const AUTO = ['aut', 'at6', 'at8', 'at9', 'automatico', 'automatica', 'at', 'cvt', 'dct', 'tiptronic', 'tronic'];
const MANUAL = ['mec', 'manual'];
const TERM_ALIASES: Record<string, string[]> = {
  automatico: AUTO, automatica: AUTO, automaticos: AUTO, automaticas: AUTO, aut: AUTO,
  manual: MANUAL, manuais: MANUAL, mecanico: MANUAL,
};
const hasTerm = (title: string, term: string) => {
  const t = ` ${words(title).join(' ')} `;
  return (TERM_ALIASES[term] ?? [term]).some((w) => t.includes(` ${w} `));
};

export interface CommandMatch<T> {
  ads: T[];
  /** O que foi pedido e não existe no portal (ou não foi entendido). */
  ignored: string[];
  /** Alvos que têm anúncio ("Grand Siena" não é Jeep Grand). */
  targets: CommandTarget[];
}

/** O anúncio é deste alvo? */
export const isTarget = (t: CommandTarget, a: { brand: string | null; model: string | null }) =>
  a.brand === t.brand && (t.model === null || a.model === t.model);

/**
 * Aplica o comando aos anúncios. Uma palavra que nenhum anúncio do modelo tem
 * no título ("Onix bonito") não zera a busca: sai em `ignored`, e o painel avisa.
 */
export function applyCommand<T extends CommandAd>(cmd: Command, ads: T[]): CommandMatch<T> {
  const ignored = new Set<string>();
  const narrow = (list: T[], terms: string[]) =>
    terms.reduce((left, term) => {
      const kept = left.filter((a) => hasTerm(a.title, term));
      if (kept.length) return kept;
      ignored.add(term);
      return left;
    }, list);

  let pool: T[];
  let live: CommandTarget[] = [];
  if (cmd.targets.length) {
    const byTarget = cmd.targets.map((t) => ({
      t,
      list: ads.filter((a) => isTarget(t, a)),
    }));
    const chosen = new Set<T>();
    for (const { t, list } of byTarget) {
      // O portal grava o mesmo modelo de dois jeitos ("Pulse"/"PULSE", "CR-V"/"CRV"):
      // a palavra só é desconhecida se não existir em nenhum deles.
      const known = t.terms.filter((term) => {
        const group = byTarget.filter((o) => o.t.group === t.group);
        if (group.some((o) => o.list.some((a) => hasTerm(a.title, term)))) return true;
        ignored.add(term);
        return false;
      });
      const kept = list.filter((a) => known.every((term) => hasTerm(a.title, term)));
      kept.forEach((a) => chosen.add(a));
      if (kept.length) live.push(t);
    }
    if (!live.length) live = cmd.targets;
    pool = ads.filter((a) => chosen.has(a));
  } else {
    pool = narrow(ads, cmd.terms);
  }
  if (cmd.targets.length) cmd.terms.forEach((t) => ignored.add(t));

  const yearsOf = (a: T) => (a.year ?? '').split('/').map(Number).filter(Boolean);
  pool = pool.filter((a) => {
    const ys = yearsOf(a);
    // "2023" aceita o ano de fabricação ou o do modelo (2022/2023 e 2023/2024).
    if (cmd.years.length && !ys.some((v) => cmd.years.includes(v))) return false;
    if (cmd.yearMin !== null || cmd.yearMax !== null) {
      if (!ys.some((v) => v >= (cmd.yearMin ?? 0) && v <= (cmd.yearMax ?? 9999))) return false;
    }
    if (cmd.priceMin !== null && a.price < cmd.priceMin) return false;
    if (cmd.priceMax !== null && a.price > cmd.priceMax) return false;
    if (cmd.kmMax !== null && (a.km === null || a.km > cmd.kmMax)) return false;
    if (cmd.cities.length && !cmd.cities.includes(a.city ?? '')) return false;
    if (cmd.onlyDrops && !(a.previousPrice && a.previousPrice > a.price)) return false;
    return true;
  });

  if (cmd.sort === 'price') pool.sort((a, b) => a.price - b.price);
  if (cmd.sort === 'km') pool.sort((a, b) => (a.km ?? Infinity) - (b.km ?? Infinity));
  if (cmd.sort === 'newest') pool.sort((a, b) => Math.max(0, ...yearsOf(b)) - Math.max(0, ...yearsOf(a)));
  return { ads: pool, ignored: [...ignored], targets: live };
}

const money = (n: number) => `R$ ${n.toLocaleString('pt-BR')}`;
/** Sigla fica em maiúsculas (LTZ, XEI); palavra, só a inicial (Plus). */
const nice = (w: string) =>
  w.startsWith('automatic') ? 'automático' : w.length <= 3 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1);
const join = (l: string[]) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} e ${l[l.length - 1]}` : (l[0] ?? ''));

/** O pedido em uma linha, como foi entendido: "Chevrolet Onix 2023 até R$ 80.000 em Uberlândia". */
export function describeCommand(cmd: Command, ignored: string[] = []): string {
  const names = new Map<string, string>();
  for (const t of cmd.targets) {
    const cut = t.terms.find((x) => x.includes(' '));
    const base = cut ? `${t.brand} ${cut.replace(/\b[a-z]/g, (c) => c.toUpperCase())}` : [t.brand, t.model].filter(Boolean).join(' ');
    const extra = t.terms.filter((x) => x !== cut && !ignored.includes(x)).map(nice);
    const name = [base, ...extra].join(' ');
    if (!names.has(compact(name))) names.set(compact(name), name);
  }
  const free = cmd.targets.length ? [] : cmd.terms.filter((t) => !ignored.includes(t)).map(nice);
  const parts = [join([...names.values()]) || free.join(' ') || (cmd.sort === 'price' ? 'Carros em conta' : 'Carros variados')];
  if (cmd.years.length) parts.push(join(cmd.years.map(String)));
  if (cmd.yearMin !== null && cmd.yearMax !== null) parts.push(`de ${cmd.yearMin} a ${cmd.yearMax}`);
  else if (cmd.yearMin !== null) parts.push(`de ${cmd.yearMin} em diante`);
  else if (cmd.yearMax !== null) parts.push(`até ${cmd.yearMax}`);
  if (cmd.priceMin !== null && cmd.priceMax !== null) parts.push(`de ${money(cmd.priceMin)} a ${money(cmd.priceMax)}`);
  else if (cmd.priceMax !== null) parts.push(`até ${money(cmd.priceMax)}`);
  else if (cmd.priceMin !== null) parts.push(`acima de ${money(cmd.priceMin)}`);
  if (cmd.kmMax !== null) parts.push(`com até ${cmd.kmMax.toLocaleString('pt-BR')} km`);
  if (cmd.onlyDrops) parts.push('que baixaram de preço');
  if (cmd.cities.length) parts.push(`em ${join(cmd.cities)}`);
  return parts.join(' ');
}

export function commandIntro(label: string, count: number): string {
  return `🔎 *${label}*\n\n${count === 1 ? 'Separei esta opção' : 'Separei estas opções'} no portal AutosCar 👇`;
}
