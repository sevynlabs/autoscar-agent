import { phoneKey, vehicleKey } from './vehicle-url.js';

/** Campos do histórico (SellerNotificationLog) usados para decidir repetição. */
export interface SentRow {
  leadPhone: string | null;
  vehicleUrl: string | null;
  destinationType: string;
  status: string;
}

/**
 * Regra: o mesmo telefone só volta para o vendedor ou para o grupo geral se o
 * veículo for outro. Sem veículo definido não há "outro veículo", então
 * qualquer envio anterior desse telefone já conta. Falhas não contam.
 */
export function alreadySentTo(
  rows: SentRow[],
  phone: string,
  vehicleUrl: string | null | undefined,
): { seller: boolean; group: boolean } {
  const pk = phoneKey(phone);
  const vk = vehicleKey(vehicleUrl);
  const done = { seller: false, group: false };
  if (!pk) return done;
  for (const r of rows) {
    if (r.status !== 'sent' || phoneKey(r.leadPhone) !== pk) continue;
    if (vk && vehicleKey(r.vehicleUrl) !== vk) continue;
    if (r.destinationType === 'default_group') done.group = true;
    else if (r.destinationType === 'seller_group' || r.destinationType === 'seller_phone') done.seller = true;
  }
  return done;
}
