// Agente dos grupos de ofertas: cria os grupos numerados (#01, #02...),
// acompanha a lotação, abre o próximo quando um enche e publica o conteúdo
// em todos os grupos pela instância Evolution GO configurada.
import type { CommunityConfig, CommunityGroup, Prisma } from '@prisma/client';
import prisma from '../db/prisma.js';
import { evolutionClient } from '../whatsapp/evolution.client.js';
import { getEvolutionSender } from '../whatsapp/evolution-sender.js';
import { composePost, findDeals, findNewAds, isHomeCity, mixPool, popularModels, publishable, refreshLive, syncCatalog } from './catalog.js';
import { composeMix } from './mix.js';
import { hotModels, offerLink, syncMembers } from './tracking.js';
import {
  DEFAULT_AI_PROMPT,
  adCaption,
  brl,
  shortAdUrl,
  dailyContent,
  offerIntro,
  pickBlogArticle,
  blogPostText,
  pollOptions,
  isRealCarPhoto,
  type AdLike,
  type OfferType,
} from './content.js';

export const POST_TYPES = ['new_offers', 'deals', 'variety', 'content', 'blog', 'poll'] as const;
export type PostType = (typeof POST_TYPES)[number];

export interface ScheduleItem {
  time: string; // "HH:MM" no horário de Brasília
  type: PostType;
  days?: number[]; // 0 = domingo ... 6 = sábado; vazio = todos os dias
}

// Uma rodada sortida a cada 2 horas; artigo do blog terça e sexta às 18h.
export const DEFAULT_SCHEDULE: ScheduleItem[] = [
  { time: '09:00', type: 'variety' },
  { time: '11:00', type: 'variety' },
  { time: '13:00', type: 'variety' },
  { time: '15:00', type: 'variety' },
  { time: '17:00', type: 'variety' },
  { time: '18:00', type: 'blog', days: [2, 5] },
  { time: '19:00', type: 'variety' },
];

const DEFAULT_DESCRIPTION = `🚗 Grupo oficial de ofertas da AutosCar (autoscar.com.br)

Todo dia: carros que acabaram de chegar no portal e oportunidades com preço baixo. Duas vezes por semana: artigo do blog AutosCar. Toda semana: enquete para você escolher o que quer ver aqui.

Só os administradores enviam mensagens. Gostou de um carro? Toque no link do anúncio ou fale com nosso consultor.`;

const PACE_MS = 2500;
/** Intervalo entre ofertas da mesma rodada: 55 a 85 s (20 ofertas em ~25 min). */
const offerGapMs = () => 55_000 + Math.floor(Math.random() * 30_000);
export const MAX_CARS = 30;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function log(msg: string, extra: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ level: 'info', msg: `[community] ${msg}`, ...extra }));
}

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

export async function getConfig(): Promise<CommunityConfig> {
  const found = await prisma.communityConfig.findUnique({ where: { id: 'default' } });
  if (found) return found;
  const cloud = await prisma.whatsAppInstance.findFirst({ where: { provider: 'cloud_api', phoneNumber: { not: null } } });
  return prisma.communityConfig.create({
    data: {
      id: 'default',
      schedule: DEFAULT_SCHEDULE as unknown as Prisma.InputJsonValue,
      description: DEFAULT_DESCRIPTION,
      aiPrompt: DEFAULT_AI_PROMPT,
      ctaPhone: (cloud?.phoneNumber ?? '').replace(/\D/g, ''),
      adminPhones: [],
    },
  });
}

export function scheduleOf(cfg: CommunityConfig): ScheduleItem[] {
  const raw = Array.isArray(cfg.schedule) ? (cfg.schedule as unknown as ScheduleItem[]) : [];
  return raw.filter((s) => /^\d{2}:\d{2}$/.test(s?.time ?? '') && POST_TYPES.includes(s.type));
}

/** Instância que fala nos grupos: a configurada, ou a Evolution conectada mais nova. */
export async function resolveInstance(cfg: CommunityConfig): Promise<string> {
  if (cfg.instanceName) return cfg.instanceName;
  const sender = await getEvolutionSender();
  if (!sender) throw new Error('Nenhuma instância Evolution conectada para os grupos');
  return sender.name;
}

export function groupName(cfg: CommunityConfig, n: number): string {
  return `${cfg.namePrefix.trim()} #${String(n).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Grupos
// ---------------------------------------------------------------------------

/** Cria o próximo grupo da sequência, já configurado e com link de convite. */
export async function createNextGroup(): Promise<CommunityGroup> {
  const cfg = await getConfig();
  const instance = await resolveInstance(cfg);
  const last = await prisma.communityGroup.findFirst({ orderBy: { number: 'desc' } });
  const number = (last?.number ?? 0) + 1;
  const name = groupName(cfg, number);
  const typed = cfg.adminPhones.map((p) => p.replace(/\D/g, '')).filter((p) => p.length >= 10);
  const admins = await evolutionClient.resolveWhatsAppNumbers(instance, typed);

  // Se uma tentativa anterior estourou o tempo mas o WhatsApp criou o grupo,
  // adota esse grupo em vez de criar um duplicado.
  const existing = (await evolutionClient.fetchGroups(instance)).find((g) => g.subject === name && g.id);
  const jid = existing?.id ?? (await evolutionClient.createGroup(instance, name, admins));
  log(existing ? 'grupo existente adotado' : 'grupo criado', { number, jid, admins });

  // Ajustes: cada um é independente, uma falha não derruba a criação.
  const steps: [string, () => Promise<unknown>][] = [
    ['admins', () => evolutionClient.promoteToAdmin(instance, jid, admins)],
    ['somente admins', () => evolutionClient.setGroupSetting(instance, jid, cfg.adminsOnly ? 'announcement' : 'not_announcement')],
    ['dados do grupo só por admins', () => evolutionClient.setGroupSetting(instance, jid, 'locked')],
    ['descrição', () => (cfg.description ? evolutionClient.setGroupDescription(instance, jid, cfg.description) : Promise.resolve())],
    ['foto', () => (cfg.photoUrl ? evolutionClient.setGroupPhoto(instance, jid, cfg.photoUrl) : Promise.resolve())],
    // A Evolution GO só guarda votos de enquete de grupos com ignoreGroups=false.
    ['eventos de grupo (votos)', () => evolutionClient.allowGroupEvents(instance)],
  ];
  for (const [label, run] of steps) {
    await run().catch((err) => log(`falha ao ajustar ${label}`, { jid, error: (err as Error).message }));
    await sleep(800);
  }

  let inviteLink: string | null = null;
  try {
    inviteLink = await evolutionClient.getGroupInviteLink(instance, jid);
  } catch (err) {
    log('falha ao obter link de convite', { jid, error: (err as Error).message });
  }

  await prisma.communityGroup.updateMany({ where: { status: 'active' }, data: { status: 'full' } });
  return prisma.communityGroup.create({
    data: { number, name, jid, inviteLink, memberCount: admins.length + 1, status: 'active', lastCheckedAt: new Date() },
  });
}

/**
 * Atualiza a contagem de membros; quando o grupo aberto chega na lotação,
 * cria o próximo. Também cria o #01 se ainda não houver nenhum.
 */
export async function checkCapacity(): Promise<{ created: CommunityGroup | null }> {
  const cfg = await getConfig();
  const instance = await resolveInstance(cfg);
  const groups = await prisma.communityGroup.findMany({ where: { status: { in: ['active', 'full'] } } });

  for (const g of groups) {
    try {
      const info = await evolutionClient.getGroupInfo(instance, g.jid);
      const data: Prisma.CommunityGroupUpdateInput = { memberCount: info.size, lastCheckedAt: new Date() };
      if (g.status === 'active' && !g.inviteLink) {
        data.inviteLink = await evolutionClient.getGroupInviteLink(instance, g.jid).catch(() => null);
      }
      await prisma.communityGroup.update({ where: { id: g.id }, data });
      g.memberCount = info.size;
      await syncMembers(g.number, info.phones).catch((err) => log('falha ao gravar membros', { error: (err as Error).message }));
    } catch (err) {
      log('falha ao ler grupo', { jid: g.jid, error: (err as Error).message });
    }
    await sleep(500);
  }

  await savePollResults().catch((err) => log('falha ao ler enquetes', { error: (err as Error).message }));

  const active = groups.find((g) => g.status === 'active');
  if (!active || active.memberCount >= cfg.capacity) {
    const created = await createNextGroup();
    return { created };
  }
  return { created: null };
}

/** Grupo que recebe novos membros (para o link fixo de entrada). */
export async function activeGroup(): Promise<CommunityGroup | null> {
  return prisma.communityGroup.findFirst({ where: { status: 'active' }, orderBy: { number: 'desc' } });
}

export async function updateGroup(id: string, data: { name?: string; status?: string }) {
  const cfg = await getConfig();
  const g = await prisma.communityGroup.findUniqueOrThrow({ where: { id } });
  if (data.name && data.name !== g.name) {
    await evolutionClient.setGroupName(await resolveInstance(cfg), g.jid, data.name);
  }
  return prisma.communityGroup.update({ where: { id }, data });
}

export async function resetInviteLink(id: string) {
  const cfg = await getConfig();
  const g = await prisma.communityGroup.findUniqueOrThrow({ where: { id } });
  const inviteLink = await evolutionClient.getGroupInviteLink(await resolveInstance(cfg), g.jid, true);
  return prisma.communityGroup.update({ where: { id }, data: { inviteLink } });
}

/** Reaplica nome, descrição, foto e "somente admins" da configuração em todos os grupos. */
export async function applySettingsToGroups(): Promise<number> {
  const cfg = await getConfig();
  const instance = await resolveInstance(cfg);
  const groups = await prisma.communityGroup.findMany({ where: { status: { in: ['active', 'full'] } } });
  for (const g of groups) {
    await evolutionClient.setGroupSetting(instance, g.jid, cfg.adminsOnly ? 'announcement' : 'not_announcement').catch(() => {});
    if (cfg.description) await evolutionClient.setGroupDescription(instance, g.jid, cfg.description).catch(() => {});
    if (cfg.photoUrl) await evolutionClient.setGroupPhoto(instance, g.jid, cfg.photoUrl).catch(() => {});
    await sleep(1000);
  }
  return groups.length;
}

// ---------------------------------------------------------------------------
// Publicação
// ---------------------------------------------------------------------------

type Message =
  | { kind: 'text'; text: string }
  | { kind: 'image'; url: string; caption: string; adId?: number }
  | { kind: 'link'; text: string; url: string; title: string; description: string; imageUrl: string }
  | { kind: 'poll'; question: string; options: string[] };

interface GroupSend {
  groupJid: string;
  number: number;
  ok: number;
  failed: number;
  pollMessageId?: string;
  error?: string;
}

async function sendOne(instance: string, jid: string, m: Message): Promise<string> {
  switch (m.kind) {
    case 'text':
      return (await evolutionClient.sendText(instance, jid, m.text)).key.id;
    case 'image':
      // Regra: oferta só vai com foto. Se a foto falhar, a oferta é
      // descartada (conta como falha), nunca enviada só com o texto.
      return evolutionClient.sendImage(instance, jid, m.url, m.caption);
    case 'link':
      try {
        return await evolutionClient.sendLink(instance, jid, m);
      } catch {
        return (await evolutionClient.sendText(instance, jid, m.text)).key.id;
      }
    case 'poll':
      return evolutionClient.sendPoll(instance, jid, m.question, m.options);
  }
}

/**
 * Envia a sequência para todos os grupos (ativos e cheios): cada mensagem vai a
 * todos antes da próxima. Entre ofertas há uma pausa de cerca de 1 minuto. O
 * link de cada oferta leva o UTM do grupo em que foi postada.
 */
async function broadcast(messages: Message[], onOffer?: (adId: number) => Promise<unknown>): Promise<GroupSend[]> {
  const cfg = await getConfig();
  const instance = await resolveInstance(cfg);
  const groups = await prisma.communityGroup.findMany({
    where: { status: { in: ['active', 'full'] } },
    orderBy: { number: 'asc' },
  });
  if (groups.length === 0) throw new Error('Nenhum grupo criado ainda');

  const results: GroupSend[] = groups.map((g) => ({ groupJid: g.jid, number: g.number, ok: 0, failed: 0 }));
  for (const [i, m] of messages.entries()) {
    const adId = m.kind === 'image' ? m.adId : undefined;
    if (adId && i > 1) await sleep(offerGapMs());
    let delivered = false;
    for (const r of results) {
      const msg =
        m.kind === 'image' && adId
          ? { ...m, caption: m.caption.replace(shortAdUrl(adId), offerLink(adId, r.number, cfg.linkMode)) }
          : m;
      try {
        const id = await sendOne(instance, r.groupJid, msg);
        if (m.kind === 'poll') r.pollMessageId = id;
        r.ok++;
        delivered = true;
      } catch (err) {
        r.failed++;
        r.error = (err as any)?.response?.data?.error ?? (err as Error).message;
      }
      await sleep(PACE_MS);
    }
    if (adId && delivered) await onOffer?.(adId).catch(() => {});
  }
  return results;
}

/** Reinício no meio de uma rodada: fecha o registro com o que já tinha saído. */
export async function closeInterruptedPosts(): Promise<void> {
  await prisma.communityPost.updateMany({
    where: { status: 'running', createdAt: { lt: new Date(Date.now() - 60_000) } },
    data: { status: 'partial', error: 'Interrompido por reinício do servidor', finishedAt: new Date() },
  });
}

/** Aumento gradual: +2 ofertas por rodada a cada dia, até a meta. */
export async function rampUpOffers(): Promise<void> {
  const cfg = await getConfig();
  if (cfg.carsPerPost >= cfg.carsTarget) return;
  const carsPerPost = Math.min(cfg.carsPerPost + 2, cfg.carsTarget);
  await prisma.communityConfig.update({ where: { id: 'default' }, data: { carsPerPost } });
  log('ofertas por rodada aumentadas', { carsPerPost, meta: cfg.carsTarget });
}

function toAdLike(a: any): AdLike {
  return {
    id: a.id,
    title: a.title,
    year: a.year,
    km: a.km,
    price: a.price,
    previousPrice: a.previousPrice,
    city: a.city,
    state: a.state,
    url: a.url,
    photo: a.photo,
  };
}

interface Built {
  messages: Message[];
  title: string;
  body: string;
  imageUrl?: string;
  payload: Record<string, unknown>;
}

/** A foto do anúncio existe, abre e mostra o carro de verdade? */
async function hasWorkingPhoto(ad: { photo: string | null }): Promise<boolean> {
  if (!ad.photo) return false;
  try {
    const res = await fetch(ad.photo, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
    // O S3 do portal responde "Content-Type: jpeg" (sem "image/"): basta
    // não ser página de erro.
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    const size = Number(res.headers.get('content-length') ?? '1');
    if (!res.ok || size <= 0 || /text|html|xml|json/.test(type)) return false;
    // Imagem ilustrativa (carro coberto, logo, "sem foto"): descarta.
    if (await isRealCarPhoto(ad.photo)) return true;
    log('oferta descartada: foto ilustrativa', { photo: ad.photo });
    return false;
  } catch {
    return false; // foto fora do ar
  }
}

async function buildOffers(type: OfferType, cfg: CommunityConfig): Promise<Built | null> {
  const n = Math.max(1, Math.min(cfg.carsPerPost, MAX_CARS));
  // Regra do grupo: só sai oferta no ar, com o preço de agora e foto do carro.
  const accept = async (ad: { id: number; price: number; previousPrice: number | null; photo: string | null }) =>
    (await refreshLive(ad)) && (await hasWorkingPhoto(ad));
  let ads;
  if (type === 'variety') {
    const [{ pool, state }, hot] = await Promise.all([mixPool(), hotModels().catch(() => new Set<string>())]);
    ads = await composeMix(pool, n, { isHome: isHomeCity, state, hot, accept });
  } else {
    ads = await composePost(await (type === 'deals' ? findDeals : findNewAds)(n * 3), n, accept);
    if (type === 'new_offers' && ads.length === 0) {
      // Dia sem anúncio novo: vira post de oportunidades.
      ads = await composePost(await findDeals(n * 3), n, accept);
      type = 'deals';
    }
  }
  if (ads.length === 0) return null;

  const list = ads.map(toAdLike);
  const intro = await offerIntro(type, list.slice(0, 8), cfg.aiModel, cfg.aiPrompt);
  const messages: Message[] = [{ kind: 'text', text: intro }];
  for (const ad of list) {
    const caption = adCaption(ad, cfg.ctaPhone);
    messages.push({ kind: 'image', url: ad.photo as string, caption, adId: ad.id });
  }
  return {
    messages,
    title: { new_offers: 'Novidades do portal', deals: 'Oportunidades do dia', variety: 'Ofertas variadas' }[type],
    body: intro,
    imageUrl: list[0]?.photo ?? undefined,
    payload: { ads: list.map((a) => ({ id: a.id, title: a.title, price: a.price, url: a.url })), postedAs: type },
  };
}

async function buildContent(cfg: CommunityConfig): Promise<Built> {
  const piece = await dailyContent(cfg.aiModel, cfg.aiPrompt);
  const messages: Message[] = piece.link
    ? [{ kind: 'link', text: piece.text, ...piece.link }]
    : [{ kind: 'text', text: piece.text }];
  const titles: Record<string, string> = { launch: 'Lançamento', curiosity: 'Curiosidade', tip: 'Dica', blog: 'Artigo do blog' };
  return {
    messages,
    title: titles[piece.kind],
    body: piece.text,
    imageUrl: piece.link?.imageUrl,
    payload: { kind: piece.kind, articleUrl: piece.articleUrl },
  };
}

async function buildBlog(cfg: CommunityConfig): Promise<Built | null> {
  const art = await pickBlogArticle();
  if (!art) return null;
  const text = await blogPostText(art, cfg.aiModel, cfg.aiPrompt);
  return {
    messages: [{ kind: 'link', text, url: art.url, title: art.title, description: art.description, imageUrl: art.image }],
    title: 'Artigo do blog',
    body: text,
    imageUrl: art.image,
    payload: { kind: 'blog', articleUrl: art.url },
  };
}

/** Resultado da enquete anterior somado em todos os grupos. */
export async function pollResults(postId: string): Promise<{ voters: number; counts: Record<string, number> } | null> {
  const post = await prisma.communityPost.findUnique({ where: { id: postId } });
  const payload = (post?.payload ?? {}) as any;
  const options: string[] = payload.options ?? [];
  const sends: GroupSend[] = payload.sends ?? [];
  if (!post || options.length === 0) return null;
  const cfg = await getConfig();
  const instance = await resolveInstance(cfg);
  const total: Record<string, number> = Object.fromEntries(options.map((o) => [o, 0]));
  let voters = 0;
  for (const s of sends) {
    if (!s.pollMessageId) continue;
    try {
      const r = await evolutionClient.getPollResults(instance, s.pollMessageId, options);
      voters += r.voters;
      for (const [k, v] of Object.entries(r.counts)) total[k] = (total[k] ?? 0) + v;
    } catch {}
  }
  return { voters, counts: total };
}

/** Guarda no banco o resultado das enquetes dos últimos 14 dias, para o painel. */
async function savePollResults(): Promise<void> {
  const polls = await prisma.communityPost.findMany({
    where: { type: 'poll', status: { in: ['sent', 'partial'] }, createdAt: { gte: new Date(Date.now() - 14 * 86400_000) } },
  });
  for (const p of polls) {
    const r = await pollResults(p.id);
    if (!r) continue;
    const old = (p.payload as any)?.results;
    if (old && r.voters < old.voters) continue; // leitura incompleta não apaga votos
    await prisma.communityPost.update({
      where: { id: p.id },
      data: { payload: { ...(p.payload as object), results: { ...r, updatedAt: new Date().toISOString() } } as unknown as Prisma.InputJsonValue },
    });
  }
}

async function buildPoll(cfg: CommunityConfig): Promise<Built> {
  const previous = await prisma.communityPost.findMany({
    where: { type: 'poll', status: { in: ['sent', 'partial'] } },
    orderBy: { createdAt: 'desc' },
    take: 4,
  });
  const recentOptions = previous.flatMap((p) => ((p.payload as any)?.options ?? []) as string[]);
  const messages: Message[] = [];
  let lastResult: Record<string, unknown> | null = null;

  // Resultado da semana passada + carros do vencedor no portal.
  if (previous[0]) {
    const r = await pollResults(previous[0].id);
    if (r && r.voters > 0) {
      const ranking = Object.entries(r.counts).sort((a, b) => b[1] - a[1]);
      const [winner] = ranking[0];
      lastResult = { pollId: previous[0].id, voters: r.voters, counts: r.counts, winner };
      const header = `📊 *Resultado da enquete da semana passada*\n\n${ranking
        .map(([o, c], i) => `${i === 0 ? '🏆' : '▫️'} ${o}: ${c} voto${c === 1 ? '' : 's'}`)
        .join('\n')}`;
      const modelName = winner.split(/\s+/).slice(1).join(' ') || winner;
      const found = await prisma.catalogAd.findMany({
        where: { ...publishable(), model: { contains: modelName, mode: 'insensitive' } },
        orderBy: { price: 'asc' },
        take: 9,
      });
      const ads: typeof found = [];
      for (const ad of found) {
        if (ads.length < 3 && (await refreshLive(ad)) && (await hasWorkingPhoto(ad))) ads.push(ad);
      }
      if (ads.length > 0) {
        messages.push({ kind: 'text', text: `${header}\n\nVocês pediram, a gente trouxe: olha os *${winner}* disponíveis no portal 👇` });
        for (const ad of ads.map(toAdLike)) {
          messages.push({ kind: 'image', url: ad.photo!, caption: adCaption(ad, cfg.ctaPhone), adId: ad.id });
        }
      } else {
        // Sem carro do vencedor no portal: não promete o que não tem.
        messages.push({ kind: 'text', text: `${header}\n\nObrigado por votar! Vamos ficar de olho nos *${winner}* para trazer aqui 👀` });
      }
    }
  }

  const options = await pollOptions(await popularModels(40), recentOptions, cfg.aiModel);
  const question = 'Qual carro você mais gostaria de ver aqui? 🚗';
  messages.push({ kind: 'poll', question, options });
  return {
    messages,
    title: 'Enquete da semana',
    body: `${question}\n${options.map((o) => `• ${o}`).join('\n')}`,
    payload: { question, options, lastResult },
  };
}

/**
 * Gera e publica um post. slotKey (agenda) garante uma única publicação por
 * horário mesmo com o worker reiniciando; posts manuais não têm slotKey.
 */
export async function runPost(type: PostType, slotKey: string | null = null): Promise<string | null> {
  const cfg = await getConfig();
  let post;
  try {
    post = await prisma.communityPost.create({ data: { slotKey, type, status: 'running' } });
  } catch {
    return null; // esse horário já foi publicado
  }

  try {
    let built: Built | null;
    if (type === 'new_offers' || type === 'deals' || type === 'variety') built = await buildOffers(type, cfg);
    else if (type === 'blog') built = await buildBlog(cfg);
    else if (type === 'poll') built = await buildPoll(cfg);
    else built = await buildContent(cfg);

    if (!built) {
      await prisma.communityPost.update({
        where: { id: post.id },
        data: { status: 'skipped', error: 'Sem material para publicar', finishedAt: new Date() },
      });
      return post.id;
    }

    // A rodada leva ~25 min: registra cada oferta na hora em que sai, para um
    // reinício no meio não repetir carro nem perder o histórico.
    const postId = post.id;
    const planned = (built.payload.ads ?? []) as { id: number }[];
    const sentIds = new Set<number>();
    await prisma.communityPost.update({ where: { id: postId }, data: { title: built.title, body: built.body, imageUrl: built.imageUrl ?? null } });
    const sends = await broadcast(built.messages, async (adId) => {
      sentIds.add(adId);
      await prisma.catalogAd.updateMany({ where: { id: adId }, data: { lastPostedAt: new Date() } });
      if (planned.length) {
        await prisma.communityPost.update({
          where: { id: postId },
          data: { payload: { ...built!.payload, ads: planned.filter((a) => sentIds.has(a.id)) } as unknown as Prisma.InputJsonValue },
        });
      }
    });
    if (planned.length) built.payload.ads = planned.filter((a) => sentIds.has(a.id));
    const okGroups = sends.filter((s) => s.failed === 0).length;
    const status = okGroups === sends.length ? 'sent' : sends.some((s) => s.ok > 0) ? 'partial' : 'failed';

    await prisma.communityPost.update({
      where: { id: post.id },
      data: {
        status,
        title: built.title,
        body: built.body,
        imageUrl: built.imageUrl ?? null,
        payload: { ...built.payload, sends } as unknown as Prisma.InputJsonValue,
        error: sends.find((s) => s.error)?.error ?? null,
        finishedAt: new Date(),
      },
    });
    log('post publicado', { type, status, groups: sends.length });
    return post.id;
  } catch (err) {
    await prisma.communityPost.update({
      where: { id: post.id },
      data: { status: 'failed', error: (err as Error).message, finishedAt: new Date() },
    });
    log('post falhou', { type, error: (err as Error).message });
    return post.id;
  }
}

/** Sincronização do catálogo registrada no histórico (uma por dia pela agenda). */
export async function runCatalogSync(slotKey: string | null = null) {
  let post;
  try {
    post = await prisma.communityPost.create({ data: { slotKey, type: 'catalog_sync', status: 'running' } });
  } catch {
    return null;
  }
  try {
    const r = await syncCatalog();
    if (slotKey && r.complete) await rampUpOffers().catch(() => {});
    await prisma.communityPost.update({
      where: { id: post.id },
      data: {
        status: r.complete ? 'sent' : 'partial',
        title: 'Catálogo sincronizado',
        body: `${r.seen} anúncios lidos · ${r.created} novos · ${r.priceDrops} baixaram de preço · ${r.deactivated} saíram do portal`,
        payload: r as unknown as Prisma.InputJsonValue,
        finishedAt: new Date(),
      },
    });
    return r;
  } catch (err) {
    await prisma.communityPost.update({
      where: { id: post.id },
      data: { status: 'failed', error: (err as Error).message, finishedAt: new Date() },
    });
    throw err;
  }
}

/** Mensagem avulsa escrita no painel (texto, ou imagem com legenda). */
export async function sendManual(text: string, imageUrl?: string) {
  const post = await prisma.communityPost.create({ data: { type: 'manual', status: 'running', body: text, imageUrl } });
  const sends = await broadcast([imageUrl ? { kind: 'image', url: imageUrl, caption: text } : { kind: 'text', text }]);
  const status = sends.every((s) => s.failed === 0) ? 'sent' : sends.some((s) => s.ok > 0) ? 'partial' : 'failed';
  return prisma.communityPost.update({
    where: { id: post.id },
    data: {
      status,
      title: 'Mensagem manual',
      payload: { sends } as unknown as Prisma.InputJsonValue,
      error: sends.find((s) => s.error)?.error ?? null,
      finishedAt: new Date(),
    },
  });
}

export { brl };
