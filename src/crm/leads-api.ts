import { cleanVehicleUrl } from './vehicle-url.js';

const LEADS_API_URL = 'https://dhqmwf73sb.execute-api.us-east-1.amazonaws.com/prd/advertisementLeads';
const LEADS_API_TIMEOUT_MS = 10000;
const MAX_ERROR_CHARS = 300;

export interface LeadsApiResponse {
  customer?: {
    name?: string;
    phone?: string;
    email?: string;
    fantasyName?: string;
    companyName?: string;
  };
  lead?: {
    id?: number | string;
    advertisementId?: number;
  };
}

/**
 * registered  = a API devolveu o número do lead
 * unconfirmed = a API respondeu sem erro, mas sem o número do lead
 *               (ex.: link da página da loja, sem anúncio)
 * failed      = erro HTTP, queda ou tempo esgotado
 */
export type LeadApiStatus = 'registered' | 'unconfirmed' | 'failed';

export interface LeadApiResult {
  status: LeadApiStatus;
  httpStatus: number | null;
  apiLeadId: string | null;
  error: string | null;
  data: LeadsApiResponse | null;
}

/**
 * Registra o lead na API da AutosCar. Cada chamada cria um lead de verdade no
 * sistema deles: nunca usar para teste ou consulta. Não lança erro.
 */
export async function sendLeadToApi(
  leadPhone: string,
  leadName: string,
  vehicleUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<LeadApiResult> {
  let httpStatus: number | null = null;
  try {
    // Remove emojis and special unicode characters that may cause API issues
    const sanitizedName = leadName.replace(/[\u{1F300}-\u{1F9FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|[\u{1F600}-\u{1F64F}]|[\u{1F680}-\u{1F6FF}]/gu, '').trim();

    const res = await fetchFn(LEADS_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        leadPhone: leadPhone.replace(/\D/g, ''),
        leadName: sanitizedName || leadName,
        link: cleanVehicleUrl(vehicleUrl),
      }),
      signal: AbortSignal.timeout(LEADS_API_TIMEOUT_MS),
    });
    httpStatus = res.status;
    const text = await res.text();

    if (!res.ok) {
      return {
        status: 'failed', httpStatus, apiLeadId: null, data: null,
        error: `HTTP ${res.status}${text ? `: ${text.slice(0, MAX_ERROR_CHARS)}` : ''}`,
      };
    }

    let data: LeadsApiResponse | null = null;
    try { data = JSON.parse(text) as LeadsApiResponse | null; } catch { /* resposta sem JSON */ }
    const id = data?.lead?.id;
    if (id !== undefined && id !== null && id !== '') {
      return { status: 'registered', httpStatus, apiLeadId: String(id), error: null, data };
    }
    return {
      status: 'unconfirmed', httpStatus, apiLeadId: null, data,
      error: `Resposta sem o número do lead: ${text.slice(0, MAX_ERROR_CHARS) || '(vazia)'}`,
    };
  } catch (err) {
    return {
      status: 'failed', httpStatus, apiLeadId: null, data: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
