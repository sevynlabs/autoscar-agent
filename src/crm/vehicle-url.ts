const GLUED_AD_ID = /^((?:https?:\/\/)?(?:www\.)?autoscar\.com\.br\/(?:carros|comprar|veiculos?|carros-usados|carro)\/(?:[^/?#]+\/)*\d{6,7})(?!\d)[^/?#]+\/?(?:[?#].*)?$/i;

/**
 * Remove texto grudado no número do anúncio, comum quando o lead digita logo
 * depois do link: ".../carros/316988completo" vira ".../carros/316988".
 * Só corta com 6 ou 7 dígitos seguidos: com menos, o número está incompleto e
 * cortar apontaria para o carro (e o vendedor) errado.
 */
export function cleanVehicleUrl(url: string): string {
  const trimmed = url.trim();
  return trimmed.match(GLUED_AD_ID)?.[1] ?? trimmed;
}

/**
 * Identidade do veículo, igual para todas as formas de escrever o mesmo link
 * (curto, longo, com ou sem www, acento ou utm). null = lead sem veículo.
 */
export function vehicleKey(url: string | null | undefined): string | null {
  const raw = url?.trim();
  if (!raw) return null;
  if (/^\d{4,}$/.test(raw)) return `ad:${raw}`;
  const path = cleanVehicleUrl(raw).split(/[?#]/)[0].replace(/\/+$/, '');
  const id = path.match(/\/(\d+)$/)?.[1];
  if (id && /autoscar\.com\.br\/loja\//i.test(path)) return `loja:${id}`;
  if (id && id.length >= 4) return `ad:${id}`;
  return `url:${path.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '')}`;
}

/** Identidade do telefone: DDD + 8 últimos dígitos (ignora 55, zero e o 9 extra). */
export function phoneKey(phone: string | null | undefined): string | null {
  let d = (phone ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
  if (d.length < 8) return null;
  return d.length === 10 || d.length === 11 ? d.slice(0, 2) + d.slice(-8) : d;
}
