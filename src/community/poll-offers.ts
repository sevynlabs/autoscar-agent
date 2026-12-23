// Rodada "vocês pediram": carros dos modelos votados na enquete.

/** Opção sem marcação de negrito que a IA às vezes deixa ("Fiat Strada*"). */
export const cleanOption = (o: string) => o.replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim();

const norm = (s: string) =>
  cleanOption(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export interface CatalogModel {
  brand: string | null;
  model: string | null;
}

/**
 * Modelos do catálogo que correspondem à opção. O nome igual vence ("Toyota
 * Corolla" não traz Corolla Cross); só sem ele aceita variações do modelo.
 */
export function matchModels<T extends CatalogModel>(option: string, models: T[]): T[] {
  const wanted = norm(option);
  const rest = wanted.split(' ').slice(1).join(' ') || wanted;
  const rules: ((brand: string, model: string) => boolean)[] = [
    (brand, model) => `${brand} ${model}` === wanted,
    (_, model) => model === wanted || model === rest,
    (_, model) => model.startsWith(`${rest} `),
  ];
  for (const rule of rules) {
    const found = models.filter((m) => m.model && rule(norm(m.brand ?? ''), norm(m.model)));
    if (found.length) return found;
  }
  return [];
}

/** Opções que receberam voto, da mais votada para a menos votada. */
export function votedOptions(counts: Record<string, number>): { option: string; votes: number }[] {
  return Object.entries(counts)
    .filter(([, votes]) => votes > 0)
    .map(([option, votes]) => ({ option: cleanOption(option), votes }))
    .sort((a, b) => b.votes - a.votes);
}

/**
 * Divide os carros da rodada: um para cada votado e o resto proporcional aos
 * votos. Nenhum modelo passa da metade, para a rodada continuar sortida.
 */
export function shareSlots(votes: number[], total: number): number[] {
  const slots = votes.map((_, i) => (i < total ? 1 : 0));
  const cap = votes.length > 1 ? Math.ceil(total / 2) : total;
  for (let left = total - votes.length; left > 0 && votes.length; left--) {
    let best = -1;
    for (let i = 0; i < votes.length; i++) {
      if (slots[i] >= cap) continue;
      if (best < 0 || votes[i] / (slots[i] + 1) > votes[best] / (slots[best] + 1)) best = i;
    }
    slots[best]++;
  }
  return slots;
}

/** Junta as listas sem pôr o mesmo modelo em sequência (só repete se não houver outro). */
export function interleave<T>(lists: T[][]): T[] {
  const left = lists.map((l) => [...l]);
  const out: T[] = [];
  let last = -1;
  while (left.some((l) => l.length)) {
    let best = -1;
    left.forEach((l, i) => {
      if (l.length && i !== last && (best < 0 || l.length > left[best].length)) best = i;
    });
    if (best < 0) best = last;
    out.push(left[best].shift()!);
    last = best;
  }
  return out;
}

export function pollOffersIntro(names: string[]): string {
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}` : names[0];
  return `🗳️ *Vocês votaram, a gente trouxe!*\n\nEscolhidos na enquete: *${list}*. Olha os que estão no portal 👇`;
}
