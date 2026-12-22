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
