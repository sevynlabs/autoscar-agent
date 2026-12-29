// Conteúdo dos grupos: textos das ofertas, artigos do blog, notícias de
// lançamentos e textos do agente de IA. Tudo tem plano B sem IA, para os
// grupos não pararem quando a OpenAI falhar (ex.: créditos esgotados).
import OpenAI from 'openai';
import prisma from '../db/prisma.js';
import { cleanOption } from './poll-offers.js';

let openai: OpenAI | null = null;
function client(): OpenAI | null {
  if (!process.env.OPENAI_API_KEY) return null;
  if (!openai) openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return openai;
}

export const DEFAULT_AI_PROMPT = `Você é o agente dos grupos de ofertas da AutosCar (autoscar.com.br), o portal de carros seminovos e novos do Triângulo Mineiro e região.
Escreva para WhatsApp em português do Brasil: tom próximo, animado e confiável, frases curtas, no máximo 3 emojis, negrito com *asteriscos*.
Nunca invente preços, datas, números ou especificações que não estejam nos dados recebidos. Se não souber, não afirme.
Nada de política, religião ou polêmica. Nada de prometer financiamento aprovado.`;

async function ask(model: string, system: string, user: string, maxTokens = 400): Promise<string | null> {
  const c = client();
  if (!c) return null;
  try {
    const res = await c.chat.completions.create({
      model,
      temperature: 0.8,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    });
    const text = res.choices[0]?.message?.content?.trim();
    return text || null;
  } catch (err) {
    console.log(JSON.stringify({ level: 'warn', msg: '[community] OpenAI falhou', error: (err as Error).message }));
    return null;
  }
}

/**
 * Regra do grupo: a foto precisa mostrar o carro de verdade. Alguns anúncios
 * usam imagem ilustrativa (carro coberto com pano, logo, desenho, "sem
 * foto"): esses são descartados. A IA olha a foto e responde REAL ou NAO.
 * Se a IA estiver fora do ar, aceita a foto para não parar os posts.
 */
const photoVerdicts = new Map<string, boolean>();
export async function isRealCarPhoto(url: string): Promise<boolean> {
  const cached = photoVerdicts.get(url);
  if (cached !== undefined) return cached;
  const c = client();
  if (!c) return true;
  try {
    const res = await c.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0,
      max_tokens: 5,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Esta é a foto principal de um anúncio de carro usado. Responda só REAL se ela mostra o próprio carro à venda, visível (carroceria aparecendo). Responda só NAO se for imagem ilustrativa ou genérica: carro coberto com capa ou pano, silhueta, desenho, logotipo, banner, texto, "sem foto", foto de catálogo/estúdio de montadora, ou se o carro não aparece.',
            },
            { type: 'image_url', image_url: { url, detail: 'low' } },
          ],
        },
      ],
    });
    const answer = (res.choices[0]?.message?.content ?? '').trim().toUpperCase();
    const ok = !answer.startsWith('NAO') && !answer.startsWith('NÃO');
    photoVerdicts.set(url, ok);
    return ok;
  } catch (err) {
    console.log(JSON.stringify({ level: 'warn', msg: '[community] checagem da foto falhou', error: (err as Error).message }));
    return true;
  }
}

// ---------------------------------------------------------------------------
// Ofertas
// ---------------------------------------------------------------------------

export interface AdLike {
  id: number;
  title: string;
  year: string | null;
  km: number | null;
  price: number;
  previousPrice: number | null;
  city: string | null;
  state: string | null;
  url: string;
  photo: string | null;
}

export function brl(n: number): string {
  return `R$ ${n.toLocaleString('pt-BR')}`;
}

export function waLink(phone: string, text: string): string {
  return `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
}

/** Link curto do anúncio; abre a mesma página do link longo. */
export function shortAdUrl(id: number): string {
  return `https://www.autoscar.com.br/carros/${id}`;
}

export function adCaption(ad: AdLike, ctaPhone: string): string {
  const lines = [`🚗 *${ad.title}*`];
  const specs = [ad.year, ad.km != null && ad.km > 0 ? `${ad.km.toLocaleString('pt-BR')} km` : ad.km === 0 ? '0 km' : null]
    .filter(Boolean)
    .join(' · ');
  if (specs) lines.push(`📅 ${specs}`);
  if (ad.city) lines.push(`📍 ${ad.city}${ad.state ? `/${ad.state}` : ''}`);
  if (ad.previousPrice && ad.previousPrice > ad.price) {
    lines.push(`💰 *${brl(ad.price)}*  ~${brl(ad.previousPrice)}~  📉 baixou ${brl(ad.previousPrice - ad.price)}`);
  } else {
    lines.push(`💰 *${brl(ad.price)}*`);
  }
  // Um único link: o curto do anúncio (sem link de WhatsApp).
  void ctaPhone;
  lines.push('', `🔗 ${shortAdUrl(ad.id)}`);
  return lines.join('\n');
}

export type OfferType = 'new_offers' | 'deals' | 'variety';

const OFFER_THEME: Record<OfferType, string> = {
  new_offers: 'carros anunciados nos últimos dias (não diga que entraram hoje)',
  deals: 'carros entre os mais em conta do portal',
  variety: 'carros variados, de modelos e lojas diferentes (não diga que são novidade nem que baixaram de preço)',
};

const OFFER_INTROS: Record<OfferType, string[]> = {
  variety: [
    '🚗 *Tem carro para todo gosto!* Olha essa seleção do portal AutosCar 👇',
    '🔎 *Modelos e lojas diferentes* para você comparar 👇',
    '🔥 *Mais ofertas do portal!* Separei estas para você 👇',
  ],
  new_offers: [
    '🔥 *Chegaram há pouco no portal!* Confira as novidades da AutosCar 👇',
    '🆕 *Novidades da semana!* Separei carros recém-anunciados no portal 👇',
    '🚘 *Chegou carro novo no pedaço!* Olha só o que entrou esses dias na AutosCar 👇',
  ],
  deals: [
    '💸 *Oportunidades do dia!* Carros com preço lá embaixo no portal AutosCar 👇',
    '💰 *Cabe no bolso!* Separei boas oportunidades do portal 👇',
    '🏷️ *Achados do dia:* os carros mais em conta do portal agora 👇',
  ],
};

const dropped = (a: AdLike) => a.previousPrice != null && a.previousPrice > a.price;
const DROP_CLAIM = /\b(baix(ou|aram|ando)|ca(iu|íram|iram)|redu(ziu|ziram|ção|zido|zidos)|queda|desconto|descontos|promoç(ão|ões)|promocion(al|ais)|abaixou|abaixaram)(?![\p{L}])/iu;

/** O texto fala em queda de preço ou desconto? Só pode quando todos os carros do post baixaram. */
export function claimsPriceDrop(text: string): boolean {
  return DROP_CLAIM.test(text);
}

export async function offerIntro(type: OfferType, ads: AdLike[], model: string, prompt: string): Promise<string> {
  const allDropped = ads.length > 0 && ads.every(dropped);
  const list = ads.map((a) => `${a.title} ${a.year ?? ''} por ${brl(a.price)}${dropped(a) ? ` (antes ${brl(a.previousPrice!)})` : ''}`).join('; ');
  const rule = allDropped
    ? 'Todos estes carros baixaram de preço: pode dizer isso.'
    : 'Não diga que os carros baixaram de preço nem fale em desconto, promoção ou queda.';
  const ai = await ask(
    model,
    prompt || DEFAULT_AI_PROMPT,
    `Escreva UMA chamada curta (até 2 linhas) para abrir um post de ${OFFER_THEME[type]} no grupo. Carros: ${list}. ${rule} Termine com 👇. Não liste os carros, eles vêm em seguida.`,
    120,
  );
  // A IA às vezes ignora a regra: nesse caso usa um texto pronto.
  if (ai && (allDropped || !claimsPriceDrop(ai))) return ai;
  const pool = OFFER_INTROS[type];
  return pool[new Date().getDate() % pool.length];
}

// ---------------------------------------------------------------------------
// Blog da AutosCar
// ---------------------------------------------------------------------------

export interface Article {
  url: string;
  title: string;
  description: string;
  image: string;
}

function metaContent(html: string, prop: string): string {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, 'i');
  const m = html.match(re) ?? html.match(re2);
  return m ? decodeEntities(m[1]) : '';
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&hellip;/g, '…')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#8217;|&rsquo;/g, '’')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .trim();
}

export async function fetchArticle(url: string): Promise<Article | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const html = await res.text();
    const title = metaContent(html, 'og:title').replace(/\s*\|\s*Blog AUTOSCAR\s*$/i, '');
    if (!title) return null;
    return {
      url,
      title,
      description: metaContent(html, 'og:description') || metaContent(html, 'description'),
      image: metaContent(html, 'og:image'),
    };
  } catch {
    return null;
  }
}

/**
 * Capa em JPEG/PNG leve, convertida pelo próprio blog. O WhatsApp não aceita
 * AVIF nem WebP como foto; sem versão compatível devolve '' (vai só o texto).
 */
export async function whatsappCover(image: string): Promise<string> {
  if (!image) return '';
  // Quando a conversão não diminui o arquivo, o blog devolve o original: tenta
  // tamanhos menores antes de desistir.
  const converted = [1200, 828, 640].map(
    (w) => `https://blog.autoscar.com.br/_next/image?url=${encodeURIComponent(image)}&w=${w}&q=75`,
  );
  for (const url of [...converted, image]) {
    try {
      const res = await fetch(url, { headers: { Accept: 'image/jpeg,image/png' }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) continue;
      const head = new Uint8Array(await res.arrayBuffer()).subarray(0, 4);
      const jpeg = head[0] === 0xff && head[1] === 0xd8;
      const png = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
      if (jpeg || png) return url;
    } catch {}
  }
  return '';
}

/**
 * Artigo mais novo do blog ainda não compartilhado (ou não compartilhado há 90
 * dias). Quando todos já saíram, repete o que foi compartilhado há mais tempo.
 */
export async function pickBlogArticle(): Promise<Article | null> {
  let urls: { loc: string; lastmod: string }[] = [];
  try {
    const res = await fetch('https://blog.autoscar.com.br/sitemap.xml', { signal: AbortSignal.timeout(15_000) });
    const xml = await res.text();
    urls = [...xml.matchAll(/<url>\s*<loc>([^<]+)<\/loc>\s*(?:<lastmod>([^<]+)<\/lastmod>)?/g)]
      .map((m) => ({ loc: m[1].trim(), lastmod: m[2] ?? '' }))
      .filter((u) => /blog\.autoscar\.com\.br\/[^/]+$/.test(u.loc) && !/\/categor/i.test(u.loc))
      .sort((a, b) => b.lastmod.localeCompare(a.lastmod));
  } catch {
    return null;
  }

  const recent = await prisma.communityPost.findMany({
    where: {
      type: { in: ['blog', 'content'] },
      status: { in: ['sent', 'partial'] },
      createdAt: { gte: new Date(Date.now() - 90 * 86400_000) },
    },
    select: { payload: true },
    orderBy: { createdAt: 'asc' },
  });
  // Posição do último envio de cada artigo: quanto menor, mais antigo.
  const shared = new Map<string, number>();
  recent.forEach((p, i) => {
    const url = (p.payload as any)?.articleUrl;
    if (url) shared.set(url, i);
  });
  const queue = [
    ...urls.filter((u) => !shared.has(u.loc)),
    ...urls.filter((u) => shared.has(u.loc)).sort((a, b) => shared.get(a.loc)! - shared.get(b.loc)!),
  ];

  for (const u of queue) {
    const art = await fetchArticle(u.loc);
    if (art) return { ...art, image: await whatsappCover(art.image) };
  }
  return null;
}

export async function blogPostText(art: Article, model: string, prompt: string): Promise<string> {
  const ai = await ask(
    model,
    prompt || DEFAULT_AI_PROMPT,
    `Escreva um post curto (até 4 linhas) convidando o grupo a ler este artigo do blog da AutosCar. Título: "${art.title}". Resumo: "${art.description}". Desperte curiosidade, sem entregar tudo. Não coloque o link (ele vai junto).`,
    220,
  );
  return `${ai ?? `📰 *Novo no blog da AutosCar:* ${art.title}\n\n${art.description}`}\n\n👉 ${art.url}`;
}

// ---------------------------------------------------------------------------
// Lançamentos (notícias reais do Google Notícias) e curiosidades
// ---------------------------------------------------------------------------

interface NewsItem {
  title: string;
  link: string;
  source: string;
}

export async function fetchLaunchNews(): Promise<NewsItem[]> {
  const q = encodeURIComponent('lançamento carro OR SUV OR picape OR hatch OR sedã Brasil when:7d -F1 -Fórmula');
  try {
    const res = await fetch(`https://news.google.com/rss/search?q=${q}&hl=pt-BR&gl=BR&ceid=BR:pt-419`, {
      signal: AbortSignal.timeout(15_000),
    });
    const xml = await res.text();
    return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 15).map((m) => {
      const raw = decodeEntities(m[1].match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '');
      const link = m[1].match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? '';
      const source = decodeEntities(m[1].match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1] ?? '');
      return { title: raw.replace(/\s+-\s+[^-]+$/, ''), link, source };
    });
  } catch {
    return [];
  }
}

export interface ContentPiece {
  kind: 'launch' | 'curiosity' | 'tip' | 'blog';
  text: string;
  imageUrl?: string;
  articleUrl?: string;
  link?: { url: string; title: string; description: string; imageUrl: string };
}

async function launchPost(model: string, prompt: string, recentTitles: Set<string>): Promise<ContentPiece | null> {
  const news = (await fetchLaunchNews()).filter((n) => !recentTitles.has(n.title));
  if (news.length === 0) return null;
  const list = news.map((n, i) => `${i + 1}. ${n.title} (${n.source})`).join('\n');
  const ai = await ask(
    model,
    prompt || DEFAULT_AI_PROMPT,
    `Notícias reais desta semana:\n${list}\n\nEscolha a notícia mais interessante sobre lançamento de CARRO de passeio, SUV ou picape vendido no Brasil (ignore automobilismo, motos e caminhões). Responda exatamente neste formato:\nN: <número da notícia>\nPOST: <post de até 5 linhas para o grupo, começando com 🚀 *Lançamento*, usando só as informações do título; termine com uma pergunta para o grupo>\nSe nenhuma servir, responda só: NENHUMA`,
    350,
  );
  if (!ai || /NENHUMA/i.test(ai)) return null;
  const n = Number(ai.match(/N:\s*(\d+)/)?.[1]);
  const post = ai.split(/POST:\s*/)[1]?.trim();
  const item = news[n - 1];
  if (!item || !post) return null;
  return { kind: 'launch', text: item.source ? `${post}\n\n📰 Fonte: ${item.source}` : post, articleUrl: item.title };
}

async function aiPiece(kind: 'curiosity' | 'tip', model: string, prompt: string, recent: string[]): Promise<ContentPiece | null> {
  const avoid = recent.length ? `\nNão repita estes temas recentes: ${recent.slice(0, 15).join(' | ')}` : '';
  const ask_ =
    kind === 'curiosity'
      ? `Escreva uma CURIOSIDADE sobre carros (história, tecnologia, recordes, cultura automotiva, manutenção) que seja verdadeira e bem conhecida. Formato: primeira linha "🤓 *Você sabia?*", depois até 4 linhas, termine com uma pergunta para o grupo responder.${avoid}\nNa última linha escreva TEMA: <tema em até 6 palavras>`
      : `Escreva uma DICA prática para quem vai comprar ou vender carro seminovo (vistoria, documentação, test drive, financiamento, revisão, negociação). Formato: primeira linha "💡 *Dica AutosCar*", depois até 5 linhas objetivas.${avoid}\nNa última linha escreva TEMA: <tema em até 6 palavras>`;
  const ai = await ask(model, prompt || DEFAULT_AI_PROMPT, ask_, 350);
  if (!ai) return null;
  const topic = ai.match(/TEMA:\s*(.+)$/m)?.[1]?.trim() ?? '';
  const text = ai.replace(/\n?TEMA:.*$/m, '').trim();
  return { kind, text: `${text}\n\n🔎 Ache seu próximo carro: https://www.autoscar.com.br`, articleUrl: topic };
}

const FALLBACK_TIPS = [
  '💡 *Dica AutosCar*\nAntes de fechar negócio, peça o laudo cautelar e confira se o chassi e o motor batem com o documento. Isso evita dor de cabeça com sinistro e leilão.',
  '💡 *Dica AutosCar*\nNo test drive, rode com o rádio desligado: barulhos na suspensão, no câmbio e no motor aparecem na hora.',
  '💡 *Dica AutosCar*\nConsulte débitos de IPVA, multas e restrições pelo site do Detran antes de pagar qualquer sinal.',
  '💡 *Dica AutosCar*\nCompare o preço com a tabela FIPE e com anúncios parecidos no portal: é o melhor argumento numa negociação.',
];

/**
 * Conteúdo do dia, em rodízio: lançamento → curiosidade → blog → dica.
 * Se um tipo não tiver material, tenta o próximo; a dica fixa é o último recurso.
 */
export async function dailyContent(model: string, prompt: string): Promise<ContentPiece> {
  const recentPosts = await prisma.communityPost.findMany({
    where: { type: { in: ['content', 'blog'] }, createdAt: { gte: new Date(Date.now() - 60 * 86400_000) } },
    select: { payload: true },
    orderBy: { createdAt: 'desc' },
  });
  const recentKeys = recentPosts.map((p) => (p.payload as any)?.articleUrl).filter(Boolean) as string[];
  const recentSet = new Set(recentKeys);

  const order: ContentPiece['kind'][] = ['launch', 'curiosity', 'blog', 'tip'];
  const dayIndex = Math.floor(Date.now() / 86400_000);
  const start = dayIndex % order.length;

  for (let i = 0; i < order.length; i++) {
    const kind = order[(start + i) % order.length];
    let piece: ContentPiece | null = null;
    if (kind === 'launch') piece = await launchPost(model, prompt, recentSet);
    else if (kind === 'curiosity' || kind === 'tip') piece = await aiPiece(kind, model, prompt, recentKeys);
    else {
      const art = await pickBlogArticle();
      if (art) {
        piece = {
          kind: 'blog',
          text: await blogPostText(art, model, prompt),
          articleUrl: art.url,
          link: { url: art.url, title: art.title, description: art.description, imageUrl: art.image },
        };
      }
    }
    if (piece) return piece;
  }
  return { kind: 'tip', text: FALLBACK_TIPS[dayIndex % FALLBACK_TIPS.length] };
}

/**
 * Pedido sem modelo conhecido no comando do painel ("SUVs", "onyx"): a IA
 * aponta quais modelos do portal servem. Só vale nome que existe na lista.
 */
export async function modelsForRequest(text: string, names: string[], model: string): Promise<string[]> {
  const ai = await ask(
    model,
    'Você relaciona pedidos de carros com uma lista de modelos. Responda só com nomes copiados da lista, um por linha, sem numeração. Se nada servir, responda NENHUM.',
    `Pedido: "${text}"\n\nQuais modelos desta lista atendem ao tipo ou modelo pedido? Corrija erros de digitação e ignore ano, preço, cidade e quantidade.\n\nLista:\n${names.join('\n')}`,
    600,
  );
  const wanted = new Set((ai ?? '').split('\n').map((l) => l.replace(/^[\s\-*•]+/, '').trim().toLowerCase()));
  return names.filter((n) => wanted.has(n.toLowerCase()));
}

// ---------------------------------------------------------------------------
// Enquete semanal
// ---------------------------------------------------------------------------

export async function pollOptions(candidates: string[], recentOptions: string[], model: string): Promise<string[]> {
  const recent = new Set(recentOptions.map((o) => o.toLowerCase()));
  const fresh = candidates.filter((c) => !recent.has(c.toLowerCase()));

  const ai = await ask(
    model,
    DEFAULT_AI_PROMPT,
    `Monte 5 opções para a enquete semanal "Qual carro você mais gostaria de ver aqui?". Misture categorias (hatch, sedã, SUV, picape) e faixas de preço. Use nomes curtos "Marca Modelo" (máximo 25 caracteres cada).
Prefira modelos desta lista (os mais anunciados no portal): ${fresh.slice(0, 30).join(', ') || '(lista vazia)'}.
NÃO use estes, que já apareceram nas últimas semanas: ${recentOptions.join(', ') || '(nenhum)'}.
Responda só com as 5 opções, uma por linha, sem numeração.`,
    120,
  );
  let options = (ai ?? '')
    .split('\n')
    .map((l) => cleanOption(l.replace(/^[\s\-*\d.)]+/, '')))
    .filter((l) => l.length > 1 && l.length <= 40 && !recent.has(l.toLowerCase()));
  options = [...new Set(options)].slice(0, 5);

  if (options.length < 5) {
    const pool = [...fresh].sort(() => Math.random() - 0.5);
    for (const c of pool) {
      if (options.length >= 5) break;
      if (!options.some((o) => o.toLowerCase() === c.toLowerCase())) options.push(c);
    }
  }
  return options.slice(0, 5);
}
