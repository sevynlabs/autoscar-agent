// Agente dos grupos de ofertas: cria os grupos numerados (#01, #02...),
// acompanha a lotação, abre o próximo quando um enche e publica o conteúdo
// em todos os grupos pela instância Evolution GO configurada.
import type { CommunityConfig, CommunityGroup, Prisma } from '@prisma/client';
import prisma from '../db/prisma.js';
import { evolutionClient } from '../whatsapp/evolution.client.js';
import { getEvolutionSender } from '../whatsapp/evolution-sender.js';
import { MIN_YEAR, commandVocabulary, composePost, findByCommand, findDeals, findNewAds, findRequested, findVariety, popularModels, publishable, syncCatalog } from './catalog.js';
import { commandIntro, describeCommand, isTarget, parseCommand } from './command.js';
import { cleanOption, interleave, pollOffersIntro, shareSlots, votedOptions } from './poll-offers.js';
import { savePollSecret, tallyPoll } from './poll-votes.js';
import {
  DEFAULT_AI_PROMPT,
  adCaption,
  brl,
  dailyContent,
  offerIntro,
  pickBlogArticle,
  blogPostText,
  pollOptions,
  isRealCarPhoto,
  modelsForRequest,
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

export const DEFAULT_SCHEDULE: ScheduleItem[] = [
  // Artigo do blog AutosCar todo dia de manhã.
  { time: '07:00', type: 'blog' },
  { time: '09:00', type: 'new_offers' },
  { time: '11:00', type: 'variety' },
  { time: '12:30', type: 'deals' },
  { time: '15:00', type: 'variety' },
  { time: '17:00', type: 'deals' },
  { time: '19:00', type: 'variety' },
];

const DEFAULT_DESCRIPTION = `🚗 Grupo oficial de ofertas da AutosCar (autoscar.com.br)

Todo dia: carros que acabaram de chegar no portal e oportunidades com preço baixo. Toda manhã: artigo do blog AutosCar. Toda semana: enquete para você escolher o que quer ver aqui.

Só os administradores enviam mensagens. Gostou de um carro? Toque no link do anúncio ou fale com nosso consultor.`;

const PACE_MS = 2500;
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
    } catch (err) {
      log('falha ao ler grupo', { jid: g.jid, error: (err as Error).message });
    }
    await sleep(500);
  }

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
  | { kind: 'image'; url: string; caption: string }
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
      // Vai como foto com legenda, igual às ofertas. O /send/link da Evolution GO
      // embute a imagem inteira como miniatura: com capa grande ele responde
      // "enviado", mas a mensagem não aparece no grupo.
      if (m.imageUrl) {
        try {
          return await evolutionClient.sendImage(instance, jid, m.imageUrl, m.text);
        } catch (err) {
          log('capa do artigo falhou, enviando só o texto', { jid, error: (err as Error).message });
        }
      }
      return (await evolutionClient.sendText(instance, jid, m.text)).key.id;
    case 'poll': {
      const sent = await evolutionClient.sendPoll(instance, jid, m.question, m.options);
      // A enquete já está no grupo: um erro aqui não pode contar como falha de envio.
      try {
        if (!sent.id || !sent.secret) throw new Error('a Evolution não devolveu o segredo da enquete');
        await savePollSecret(sent.id, sent.secret, sent.sender);
      } catch (err) {
        log('enquete enviada, mas os votos não poderão ser lidos', { jid, error: (err as Error).message });
      }
      return sent.id;
    }
  }
}

/** Envia a sequência de mensagens para todos os grupos (ativos e cheios). */
async function broadcast(messages: Message[]): Promise<GroupSend[]> {
  const cfg = await getConfig();
  const instance = await resolveInstance(cfg);
  const groups = await prisma.communityGroup.findMany({
    where: { status: { in: ['active', 'full'] } },
    orderBy: { number: 'asc' },
  });
  if (groups.length === 0) throw new Error('Nenhum grupo criado ainda');

  const results: GroupSend[] = [];
  for (const g of groups) {
    const r: GroupSend = { groupJid: g.jid, number: g.number, ok: 0, failed: 0 };
    for (const m of messages) {
      try {
        const id = await sendOne(instance, g.jid, m);
        if (m.kind === 'poll') r.pollMessageId = id;
        r.ok++;
      } catch (err) {
        r.failed++;
        r.error = (err as any)?.response?.data?.error ?? (err as Error).message;
      }
      await sleep(PACE_MS);
    }
    results.push(r);
  }
  return results;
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
  adIds?: number[];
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
  const n = Math.max(1, cfg.carsPerPost);
  // Busca candidatos a mais e descarta os que estão sem foto ou com a foto
  // fora do ar: regra do grupo, oferta só com foto.
  const find = { new_offers: findNewAds, deals: findDeals, variety: findVariety };
  const pick = async (t: OfferType) => composePost(await find[t](n * 3), n, hasWorkingPhoto);
  let ads = await pick(type);
  if (type === 'new_offers' && ads.length === 0) {
    // Dia sem anúncio novo: vira post de oportunidades.
    ads = await pick('deals');
    type = 'deals';
  }
  if (ads.length === 0) return null;

  const list = ads.map(toAdLike);
  const intro = await offerIntro(type, list, cfg.aiModel, cfg.aiPrompt);
  const messages: Message[] = [{ kind: 'text', text: intro }];
  for (const ad of list) {
    const caption = adCaption(ad, cfg.ctaPhone);
    messages.push({ kind: 'image', url: ad.photo as string, caption });
  }
  return {
    messages,
    title: { new_offers: 'Novidades do portal', deals: 'Oportunidades do dia', variety: 'Ofertas variadas' }[type],
    body: intro,
    imageUrl: list[0]?.photo ?? undefined,
    payload: { ads: list.map((a) => ({ id: a.id, title: a.title, price: a.price, url: a.url })), postedAs: type },
    adIds: list.map((a) => a.id),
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

export interface PollResults {
  voters: number;
  counts: Record<string, number>;
  /** Votos que chegaram e não puderam ser lidos. */
  unread: number;
  /** Em algum grupo não dá para saber os votos: o zero não quer dizer "ninguém votou". */
  unavailable: boolean;
}

/** Resultado da enquete somado em todos os grupos. */
export async function pollResults(postId: string): Promise<PollResults | null> {
  const post = await prisma.communityPost.findUnique({ where: { id: postId } });
  const payload = (post?.payload ?? {}) as any;
  const options: string[] = payload.options ?? [];
  const sends: GroupSend[] = payload.sends ?? [];
  if (!post || options.length === 0) return null;
  const total: Record<string, number> = Object.fromEntries(options.map((o) => [o, 0]));
  let voters = 0;
  let unread = 0;
  let unavailable = false;
  for (const s of sends) {
    if (!s.pollMessageId) continue;
    try {
      let r: { voters: number; counts: Record<string, number>; unread?: number } | null = await tallyPoll(s.pollMessageId, options);
      if (!r) {
        // Enquete de antes da leitura própria: só resta o que a Evolution guardou.
        r = await evolutionClient.getPollResults(await resolveInstance(await getConfig()), s.pollMessageId, options);
        if (r.voters === 0) unavailable = true;
      }
      voters += r.voters;
      unread += r.unread ?? 0;
      for (const [k, v] of Object.entries(r.counts)) total[k] = (total[k] ?? 0) + v;
    } catch (err) {
      unavailable = true;
      log('não consegui ler os votos', { postId, group: s.number, error: (err as Error).message });
    }
  }
  return { voters, counts: total, unread, unavailable };
}

/** Carros por rodada da enquete. */
const POLL_CARS = 6;
const POLL_WAIT_MS = 24 * 3600_000;
const POLL_GIVE_UP_MS = 72 * 3600_000;
const pollSlot = (pollId: string) => `enquete ${pollId}`;

/**
 * Enquetes que fecharam 24 horas e ainda não viraram ofertas. Sem nenhum voto
 * (ou sem conseguir ler), tenta de novo na próxima chamada, por até 72 horas.
 */
export async function runDuePollOffers(): Promise<void> {
  const due = await prisma.communityPost.findMany({
    where: {
      type: 'poll',
      status: { in: ['sent', 'partial'] },
      createdAt: { gte: new Date(Date.now() - POLL_GIVE_UP_MS), lte: new Date(Date.now() - POLL_WAIT_MS) },
    },
    orderBy: { createdAt: 'asc' },
  });
  for (const poll of due) {
    if (await prisma.communityPost.findUnique({ where: { slotKey: pollSlot(poll.id) } })) continue;
    const r = await pollResults(poll.id);
    if (!r || votedOptions(r.counts).length === 0) continue;
    await publish('poll_offers', pollSlot(poll.id), (cfg) => buildPollOffers(poll.id, r, cfg));
  }
}

async function buildPollOffers(
  pollId: string,
  result: { voters: number; counts: Record<string, number> },
  cfg: CommunityConfig,
): Promise<Built | null> {
  // Só divide a rodada entre os votados que têm carro no portal.
  const available: { option: string; votes: number; found: Awaited<ReturnType<typeof findRequested>> }[] = [];
  for (const v of votedOptions(result.counts)) {
    const found = await findRequested(v.option, POLL_CARS * 4);
    if (found.home.length + found.away.length > 0) available.push({ ...v, found });
  }
  const slots = shareSlots(available.map((a) => a.votes), POLL_CARS);
  const usedYears = new Set<string>();
  const lists = [];
  for (const [i, { option, found }] of available.entries()) {
    // Primeiro anos ainda não usados na rodada; se faltar carro, completa com qualquer ano.
    const picked: Awaited<ReturnType<typeof findRequested>>['home'] = [];
    for (const varied of [true, false]) {
      const left = { home: found.home.filter((a) => !picked.includes(a)), away: found.away.filter((a) => !picked.includes(a)) };
      const more = await composePost(left, slots[i] - picked.length, async (ad) => {
        const year = (ad.year ?? '').slice(0, 4);
        if (varied && usedYears.has(year)) return false;
        if (!(await hasWorkingPhoto(ad))) return false;
        usedYears.add(year);
        return true;
      });
      picked.push(...more);
    }
    if (picked.length) lists.push({ option, picked });
  }
  const ads = interleave(lists.map((l) => l.picked)).map(toAdLike);
  if (ads.length === 0) return null;

  const intro = pollOffersIntro(lists.map((l) => l.option));
  return {
    messages: [
      { kind: 'text', text: intro },
      ...ads.map((ad): Message => ({ kind: 'image', url: ad.photo as string, caption: adCaption(ad, cfg.ctaPhone) })),
    ],
    title: 'Mais votados da enquete',
    body: intro,
    imageUrl: ads[0].photo ?? undefined,
    payload: { ads: ads.map((a) => ({ id: a.id, title: a.title, price: a.price, url: a.url })), pollId, voters: result.voters, counts: result.counts },
    adIds: ads.map((a) => a.id),
  };
}

async function buildPoll(cfg: CommunityConfig): Promise<Built> {
  const previous = await prisma.communityPost.findMany({
    where: { type: 'poll', status: { in: ['sent', 'partial'] } },
    orderBy: { createdAt: 'desc' },
    take: 4,
  });
  const recentOptions = previous.flatMap((p) => ((p.payload as any)?.options ?? []) as string[]).map(cleanOption);
  const messages: Message[] = [];
  let lastResult: Record<string, unknown> | null = null;

  // Resultado da semana passada + carros do vencedor no portal, só quando a
  // rodada das 24 horas não saiu (senão o grupo veria o mesmo duas vezes).
  const followed =
    previous[0] &&
    (await prisma.communityPost.findFirst({ where: { slotKey: pollSlot(previous[0].id), status: { in: ['sent', 'partial'] } } }));
  if (previous[0] && !followed) {
    const r = await pollResults(previous[0].id);
    if (r && r.voters > 0) {
      const ranking = Object.entries(r.counts).sort((a, b) => b[1] - a[1]);
      const winner = cleanOption(ranking[0][0]);
      lastResult = { pollId: previous[0].id, voters: r.voters, counts: r.counts, winner };
      const header = `📊 *Resultado da enquete da semana passada*\n\n${ranking
        .map(([o, c], i) => `${i === 0 ? '🏆' : '▫️'} ${cleanOption(o)}: ${c} voto${c === 1 ? '' : 's'}`)
        .join('\n')}`;
      const modelName = winner.split(/\s+/).slice(1).join(' ') || winner;
      const found = await prisma.catalogAd.findMany({
        where: { ...publishable(), model: { contains: modelName, mode: 'insensitive' } },
        orderBy: { price: 'asc' },
        take: 9,
      });
      const ads: typeof found = [];
      for (const ad of found) {
        if (ads.length < 3 && (await hasWorkingPhoto(ad))) ads.push(ad);
      }
      if (ads.length > 0) {
        messages.push({ kind: 'text', text: `${header}\n\nVocês pediram, a gente trouxe: olha os *${winner}* disponíveis no portal 👇` });
        for (const ad of ads.map(toAdLike)) {
          messages.push({ kind: 'image', url: ad.photo!, caption: adCaption(ad, cfg.ctaPhone) });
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
  return publish(type, slotKey, (cfg) => {
    if (type === 'new_offers' || type === 'deals' || type === 'variety') return buildOffers(type, cfg);
    if (type === 'blog') return buildBlog(cfg);
    if (type === 'poll') return buildPoll(cfg);
    return buildContent(cfg);
  });
}

async function publish(
  type: PostType | 'poll_offers' | 'command',
  slotKey: string | null,
  build: (cfg: CommunityConfig) => Promise<Built | null>,
): Promise<string | null> {
  const cfg = await getConfig();
  let post;
  try {
    post = await prisma.communityPost.create({ data: { slotKey, type, status: 'running' } });
  } catch {
    return null; // esse horário já foi publicado
  }

  try {
    const built = await build(cfg);
    if (!built) {
      await prisma.communityPost.update({
        where: { id: post.id },
        data: { status: 'skipped', error: 'Sem material para publicar', finishedAt: new Date() },
      });
      return post.id;
    }

    const sends = await broadcast(built.messages);
    const okGroups = sends.filter((s) => s.failed === 0).length;
    const status = okGroups === sends.length ? 'sent' : sends.some((s) => s.ok > 0) ? 'partial' : 'failed';

    if (built.adIds?.length && status !== 'failed') {
      await prisma.catalogAd.updateMany({ where: { id: { in: built.adIds } }, data: { lastPostedAt: new Date() } });
    }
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

export interface CommandPreview {
  label: string;
  intro: string;
  ads: { id: number; title: string; year: string | null; km: number | null; price: number; city: string | null; sellerName: string | null; photo: string | null; url: string }[];
  /** Carros livres que atendem ao pedido (além dos escolhidos). */
  total: number;
  notes: string[];
}

/** Entende o comando do painel e escolhe os carros, sem enviar nada. */
export async function previewCommand(text: string): Promise<CommandPreview> {
  const cfg = await getConfig();
  const { models, cities } = await commandVocabulary();
  const cmd = parseCommand(text, models, cities);
  const notes: string[] = [];

  let found = await findByCommand(cmd);
  let label = describeCommand({ ...cmd, targets: found.targets }, found.ignored);
  // Nem modelo nem palavra do título: a IA tenta ("SUV", "onyx").
  if (cmd.targets.length === 0 && found.ignored.length > 0) {
    const nameOf = (m: (typeof models)[number]) => `${m.brand ?? ''} ${m.model ?? ''}`.trim();
    const names = new Set(await modelsForRequest(text, models.map(nameOf), cfg.aiModel));
    if (names.size === 0) {
      return {
        label, intro: '', ads: [], total: 0,
        notes: [`Não entendi "${found.ignored.join(' ')}". Escreva a marca ou o modelo, por exemplo: envie 5 Onix 2023 até 80 mil.`],
      };
    }
    cmd.targets = models.filter((m) => names.has(nameOf(m))).map((m, i) => ({ brand: m.brand, model: m.model, terms: [], group: i, quantity: null }));
    cmd.terms = [];
    found = await findByCommand(cmd);
    label = describeCommand(cmd, found.ignored);
    if (names.size > 3) label = label.replace(describeCommand({ ...cmd, years: [], yearMin: null, yearMax: null, priceMin: null, priceMax: null, kmMax: null, cities: [], onlyDrops: false }), 'Seleção especial');
    notes.push(`Modelos escolhidos pela IA para o pedido: ${[...names].join(', ')}.`);
  } else if (found.ignored.length > 0) {
    notes.push(`Não encontrei "${found.ignored.join('", "')}" nos anúncios e deixei de fora da busca.`);
  }

  const fallback = Math.max(1, cfg.carsPerPost);
  // Confere as fotos em lotes: uma a uma, um pedido grande demoraria minutos.
  const checked = new Map<number, Promise<boolean>>();
  const check = (ad: { id: number; photo: string | null }) => {
    if (!checked.has(ad.id)) checked.set(ad.id, hasWorkingPhoto(ad));
    return checked.get(ad.id)!;
  };
  type Found = typeof found.candidates.home;
  const pick = async ({ home, away }: { home: Found; away: Found }, limit: number): Promise<Found> => {
    if (found.ordered) {
      const out: Found = [];
      const queue = [...home];
      while (out.length < limit && queue.length) {
        const batch = queue.splice(0, Math.min(8, limit - out.length));
        const ok = await Promise.all(batch.map(check));
        out.push(...batch.filter((_, i) => ok[i]));
      }
      return out;
    }
    const ahead = [...home.slice(0, limit), ...away.slice(0, limit)];
    for (let i = 0; i < ahead.length; i += 8) await Promise.all(ahead.slice(i, i + 8).map(check));
    return composePost({ home, away }, limit, check);
  };

  // "3 HR-V e 2 Compass": cada modelo com a sua quantidade, intercalados.
  const groups = [...new Set(cmd.targets.map((t) => t.group))];
  const perModel = cmd.targets.some((t) => t.quantity !== null);
  let n = cmd.quantity ?? fallback;
  let ads: Found;
  if (perModel) {
    n = 0;
    const lists: Found[] = [];
    for (const g of groups) {
      const targets = cmd.targets.filter((t) => t.group === g);
      const wanted = targets[0].quantity ?? 1;
      const mine = (list: Found) => list.filter((a) => targets.some((t) => isTarget(t, a)));
      n += wanted;
      lists.push(await pick({ home: mine(found.candidates.home), away: mine(found.candidates.away) }, wanted));
    }
    ads = interleave(lists);
  } else {
    ads = await pick(found.candidates, n);
  }

  if (ads.length === 0) {
    notes.push(
      found.recent > 0
        ? `Os ${found.recent} carros deste pedido já foram enviados nos últimos 14 dias.`
        : `Nenhum carro do portal atende a este pedido. O grupo só recebe carros com foto e de ${MIN_YEAR} em diante.`,
    );
  } else if (ads.length < n) {
    notes.push(`Você pediu ${n}, mas só há ${ads.length} para enviar${found.recent ? ` (${found.recent} já foram enviados nos últimos 14 dias)` : ''}.`);
  }
  return {
    label,
    intro: ads.length ? commandIntro(label, ads.length) : '',
    ads: ads.map((a) => ({ id: a.id, title: a.title, year: a.year, km: a.km, price: a.price, city: a.city, sellerName: a.sellerName, photo: a.photo, url: a.url })),
    total: found.total,
    notes,
  };
}

/** Envia os carros aprovados na prévia, na mesma ordem. */
export async function runCommand(input: { text: string; intro: string; adIds: number[] }): Promise<string | null> {
  return publish('command', null, async (cfg) => {
    const rows = await prisma.catalogAd.findMany({ where: { ...publishable(), id: { in: input.adIds } } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const list: AdLike[] = [];
    for (const id of input.adIds) {
      const ad = byId.get(id);
      // Saiu do portal ou perdeu a foto entre a prévia e o envio: não vai.
      if (ad && (await hasWorkingPhoto(ad))) list.push(toAdLike(ad));
    }
    if (list.length === 0) return null;
    return {
      messages: [
        { kind: 'text', text: input.intro },
        ...list.map((ad): Message => ({ kind: 'image', url: ad.photo as string, caption: adCaption(ad, cfg.ctaPhone) })),
      ],
      title: `Comando: ${input.text}`,
      body: input.intro,
      imageUrl: list[0].photo ?? undefined,
      payload: { ads: list.map((a) => ({ id: a.id, title: a.title, price: a.price, url: a.url })), command: input.text },
      adIds: list.map((a) => a.id),
    };
  });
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
