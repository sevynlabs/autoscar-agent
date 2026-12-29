// Votos das enquetes dos grupos, lidos por nós a partir do webhook.
//
// O voto chega cifrado e a chave depende da identificação (JID) de quem votou.
// A Evolution GO troca o LID do votante pelo telefone antes de abrir o voto, a
// conta não fecha ("message authentication failed") e ela descarta o voto. Aqui
// guardamos o segredo da enquete no envio e tentamos as duas identificações.
import { createDecipheriv, createHash, hkdfSync } from 'node:crypto';
import prisma from '../db/prisma.js';

/** "5534...:12@s.whatsapp.net" -> sem o número do aparelho. */
const bareJid = (jid: unknown): string => (typeof jid === 'string' && jid.includes('@') ? jid.replace(/[:.]\d+@/, '@') : '');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export interface EncryptedVote {
  pollMessageId: string;
  /** Identificações possíveis de quem votou e de quem criou a enquete. */
  voters: string[];
  creators: string[];
  payload: Buffer;
  iv: Buffer;
  votedAt: Date;
}

/** Voto de enquete dentro do evento "Message" da Evolution GO, ou null. */
export function voteFromEvent(data: any): EncryptedVote | null {
  const update = data?.Message?.pollUpdateMessage;
  const key = update?.pollCreationMessageKey;
  const id = key?.ID ?? key?.id;
  const payload = update?.vote?.encPayload;
  const iv = update?.vote?.encIV ?? update?.vote?.encIv;
  if (typeof id !== 'string' || typeof payload !== 'string' || typeof iv !== 'string') return null;
  const info = data.Info ?? {};
  // LID primeiro: é o que não muda e o que os grupos usam hoje.
  const voters = [...new Set([info.SenderAlt, info.Sender].map(bareJid).filter(Boolean))].sort(
    (a, b) => Number(b.endsWith('@lid')) - Number(a.endsWith('@lid')),
  );
  if (voters.length === 0) return null;
  const sentAt = new Date(Number(update.senderTimestampMS) || info.Timestamp || Date.now());
  return {
    pollMessageId: id,
    voters,
    // fromMe = o próprio número da enquete votando.
    creators: [bareJid(key.participant), ...(key.fromMe ? voters : [])].filter(Boolean),
    payload: Buffer.from(payload, 'base64'),
    iv: Buffer.from(iv, 'base64'),
    votedAt: Number.isNaN(sentAt.getTime()) ? new Date() : sentAt,
  };
}

/** Campo 1 repetido (bytes) do PollVoteMessage: SHA-256 de cada opção marcada. */
function selectedHashes(plain: Buffer): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < plain.length) {
    if (plain[i] !== 0x0a || plain[i + 1] !== 32 || i + 34 > plain.length) throw new Error('voto em formato desconhecido');
    out.push(plain.subarray(i + 2, i + 34).toString('hex'));
    i += 34;
  }
  return out;
}

/** Abre o voto. Vazio = a pessoa desmarcou; null = nenhuma identificação serviu. */
export function decryptVote(vote: EncryptedVote, secret: Buffer, sender?: string | null): string[] | null {
  if (vote.payload.length < 16) return null;
  const creators = [...new Set([...vote.creators, bareJid(sender)].filter(Boolean))];
  for (const creator of creators) {
    for (const voter of vote.voters) {
      try {
        const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), `${vote.pollMessageId}${creator}${voter}Poll Vote`, 32));
        const d = createDecipheriv('aes-256-gcm', key, vote.iv, { authTagLength: 16 });
        d.setAAD(Buffer.from(`${vote.pollMessageId}\0${voter}`));
        d.setAuthTag(vote.payload.subarray(-16));
        return selectedHashes(Buffer.concat([d.update(vote.payload.subarray(0, -16)), d.final()]));
      } catch {}
    }
  }
  return null;
}

export async function savePollSecret(id: string, secret: string, sender?: string | null): Promise<void> {
  await prisma.communityPollMessage.create({ data: { id, secret, sender: bareJid(sender) || null } });
}

/** Guarda o voto (o último de cada pessoa vale). Enquete que não é nossa é ignorada. */
export async function recordVote(vote: EncryptedVote): Promise<'saved' | 'unreadable' | 'unknown_poll'> {
  const poll = await prisma.communityPollMessage.findUnique({ where: { id: vote.pollMessageId } });
  if (!poll) return 'unknown_poll';
  const selected = decryptVote(vote, Buffer.from(poll.secret, 'base64'), poll.sender);
  // Só o resumo da identificação: serve para não contar a pessoa duas vezes.
  const key = { pollMessageId: poll.id, voter: sha256(vote.voters[0]) };
  const value = { selected: selected ?? [], readable: selected !== null, votedAt: vote.votedAt };
  // skipDuplicates + condição na data: aguenta votos fora de ordem e simultâneos.
  // Um voto que não abriu nunca apaga um que já foi lido.
  const created = await prisma.communityPollVote.createMany({ data: [{ ...key, ...value }], skipDuplicates: true });
  if (created.count === 0) {
    await prisma.communityPollVote.updateMany({
      where: { ...key, votedAt: { lte: vote.votedAt }, ...(value.readable ? {} : { readable: false }) },
      data: value,
    });
  }
  return value.readable ? 'saved' : 'unreadable';
}

export interface PollTally {
  voters: number;
  /** Votos que chegaram e não puderam ser abertos. */
  unread: number;
  counts: Record<string, number>;
}

/** Soma os votos de uma enquete enviada; null = enquete sem segredo guardado (anterior à leitura própria). */
export async function tallyPoll(pollMessageId: string, options: string[]): Promise<PollTally | null> {
  const poll = await prisma.communityPollMessage.findUnique({ where: { id: pollMessageId } });
  if (!poll) return null;
  const votes = await prisma.communityPollVote.findMany({ where: { pollMessageId } });
  const byHash = new Map(options.map((o) => [sha256(o), o]));
  const tally: PollTally = { voters: 0, unread: 0, counts: Object.fromEntries(options.map((o) => [o, 0])) };
  for (const v of votes) {
    const names = v.selected.map((h) => byHash.get(h));
    if (!v.readable || names.includes(undefined)) tally.unread++;
    else if (names.length > 0) {
      tally.voters++;
      for (const n of names) tally.counts[n!]++;
    }
  }
  return tally;
}
