// Thin wrapper around the You're On Time REST API.
// Auth + endpoints confirmed 2026-04-21 against a real Hair Mechanix key.

import type { YotConfig } from '../types';
import { resolveYotKeyForPath } from './yot-keys';

const DEFAULT_BASE_URL = 'https://api2.youreontime.com';
const API_PREFIX = '/1/api';

function resolveBaseUrl(config: YotConfig): string {
  return String(config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

export async function yotFetch(config: YotConfig, path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const rel = path.startsWith('/') ? path : '/' + path;
  const prefixed = rel.startsWith(API_PREFIX) ? rel : `${API_PREFIX}${rel}`;
  const url = `${resolveBaseUrl(config)}${prefixed}`;
  const { timeoutMs, ...rest } = init;
  // Abort a hung request so a paginated walk can't stall forever — YOT's
  // /clients endpoint stops responding past ~page 7500 (it holds the
  // connection open rather than returning), which would otherwise hang a sync.
  const controller = timeoutMs ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    return await fetch(url, {
      ...rest,
      signal: controller?.signal,
      headers: {
        accept: 'application/json',
        // /1/api/export/* → Export-type key (falls back to apiKey); everything else → API key.
        APIKey: resolveYotKeyForPath(config, prefixed),
        ...(rest.headers || {}),
      },
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function ping(config: YotConfig): Promise<{ ok: boolean; status?: number; error?: string; business?: string }> {
  try {
    const res = await yotFetch(config, '/business');
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const data = (await res.json().catch(() => null)) as { name?: string } | null;
    return { ok: true, status: res.status, business: data?.name };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  }
}

export async function fetchBusiness(config: YotConfig): Promise<unknown> {
  const res = await yotFetch(config, '/business');
  if (!res.ok) throw new Error(`YOT /business failed: ${res.status}`);
  return res.json();
}

export async function fetchLocations(config: YotConfig): Promise<Record<string, any>[]> {
  const res = await yotFetch(config, '/locations');
  if (!res.ok) throw new Error(`YOT /locations failed: ${res.status}`);
  const data = await res.json().catch(() => []);
  return Array.isArray(data) ? (data as Record<string, any>[]) : [];
}

export async function fetchClients(
  config: YotConfig,
  opts: { locationId?: number; page?: number; search?: string; timeoutMs?: number } = {},
): Promise<Record<string, any>[]> {
  const params = new URLSearchParams();
  if (opts.locationId !== undefined) params.set('locationId', String(opts.locationId));
  if (opts.page !== undefined) params.set('page', String(opts.page));
  if (opts.search) params.set('search', opts.search);
  const qs = params.toString();
  const res = await yotFetch(config, `/clients${qs ? `?${qs}` : ''}`, { timeoutMs: opts.timeoutMs });
  if (!res.ok) throw new Error(`YOT /clients failed: ${res.status}`);
  const data = await res.json().catch(() => ({}));
  if (Array.isArray(data)) return data as Record<string, any>[];
  if (Array.isArray((data as any).clients)) return (data as any).clients as Record<string, any>[];
  if (Array.isArray((data as any).data)) return (data as any).data as Record<string, any>[];
  return [];
}

/**
 * Fetch ONE client by id: GET /1/api/client/{id} (singular — the plural
 * /clients/{id} form 404s).
 *
 * Why this exists: the paginated /clients walk is an OFFSET scan that degrades
 * past ~page 2000 and starts returning 500s when a page crosses YOT's ~30s
 * server-side query budget, so a full pass has not completed since 2026-05-11.
 * Fetching by id is a keyed lookup — it returns in ~0.3s at any id — which lets
 * us repair/maintain the roster from the client_ids the appointments sync
 * already gives us, instead of re-walking the whole tenant.
 *
 * Returns null on 404 (deleted/merged client); throws on any other non-2xx so
 * the caller can retry.
 */
/**
 * Create (no id) or update (with id) a client in YOT. POST /1/api/client/save
 * takes the same field names GET /client/{id} returns — givenName, surname,
 * mobilePhone, emailAddress, birthday, gender, street, suburb, state,
 * postcode, country, otherName, homePhone, businessPhone, active — and
 * answers with the saved record, id included.
 */
export async function saveClient(
  config: YotConfig,
  client: Record<string, any>,
  opts: { timeoutMs?: number } = {},
): Promise<Record<string, any>> {
  const res = await yotFetch(config, '/client/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(client),
    timeoutMs: opts.timeoutMs,
  });
  if (!res.ok) throw new Error(`YOT /client/save failed: ${res.status}`);
  const data = await res.json().catch(() => null);
  return data && typeof data === 'object' ? (data as Record<string, any>) : {};
}

export async function fetchClient(
  config: YotConfig,
  clientId: string | number,
  opts: { timeoutMs?: number } = {},
): Promise<Record<string, any> | null> {
  const res = await yotFetch(config, `/client/${encodeURIComponent(String(clientId))}`, { timeoutMs: opts.timeoutMs });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`YOT /client/${clientId} failed: ${res.status}`);
  const data = await res.json().catch(() => null);
  return data && typeof data === 'object' ? (data as Record<string, any>) : null;
}

export async function fetchLocationServices(config: YotConfig, locationId: number): Promise<Record<string, any>[]> {
  const res = await yotFetch(config, `/${locationId}/services`);
  if (!res.ok) throw new Error(`YOT /${locationId}/services failed: ${res.status}`);
  const data = await res.json().catch(() => []);
  return Array.isArray(data) ? (data as Record<string, any>[]) : [];
}

export async function fetchLocationStaff(config: YotConfig, locationId: number, opts: { services?: boolean } = {}): Promise<Record<string, any>[]> {
  const params = new URLSearchParams();
  params.set('services', String(opts.services ?? true));
  const res = await yotFetch(config, `/${locationId}/staff?${params.toString()}`);
  if (!res.ok) throw new Error(`YOT /${locationId}/staff failed: ${res.status}`);
  const data = await res.json().catch(() => []);
  return Array.isArray(data) ? (data as Record<string, any>[]) : [];
}

export async function fetchStaffProfile(config: YotConfig, staffId: number): Promise<Record<string, any> | null> {
  const res = await yotFetch(config, `/staff/profile/${staffId}`);
  if (!res.ok) throw new Error(`YOT /staff/profile/${staffId} failed: ${res.status}`);
  return await res.json().catch(() => null);
}

export async function fetchAppointmentsRange(
  config: YotConfig,
  opts: { locationId: number; staffId: number; date: number; enddate: number },
): Promise<Record<string, any>> {
  const params = new URLSearchParams();
  params.set('locationId', String(opts.locationId));
  params.set('staffId', String(opts.staffId));
  params.set('date', String(opts.date));
  params.set('enddate', String(opts.enddate));
  const res = await yotFetch(config, `/appointmentsrange?${params.toString()}`);
  if (!res.ok) throw new Error(`YOT /appointmentsrange failed: ${res.status}`);
  const data = await res.json().catch(() => ({}));
  return data && typeof data === 'object' ? (data as Record<string, any>) : {};
}

export function extractAppointmentsRangeRows(payload: Record<string, any> | null | undefined): Record<string, any>[] {
  if (!payload || typeof payload !== 'object') return [];
  const nested = payload.data;
  if (nested && typeof nested === 'object' && Array.isArray((nested as any).appointments)) {
    return (nested as any).appointments as Record<string, any>[];
  }
  if (Array.isArray((payload as any).appointments)) return (payload as any).appointments as Record<string, any>[];
  return [];
}

export async function characterizeClientPaging(
  config: YotConfig,
  opts: { locationId?: number; maxPages?: number } = {},
): Promise<{
  pagesChecked: number;
  nonEmptyPages: number;
  firstEmptyPage: number | null;
  rowCounts: number[];
  uniqueClientIds: number;
  duplicateIds: number;
  totalRowsSeen: number;
}> {
  const maxPages = Math.max(1, Math.min(opts.maxPages ?? 25, 200));
  const rowCounts: number[] = [];
  const ids = new Set<string>();
  let duplicateIds = 0;
  let nonEmptyPages = 0;
  let firstEmptyPage: number | null = null;

  for (let page = 1; page <= maxPages; page++) {
    const rows = await fetchClients(config, { page, locationId: opts.locationId });
    rowCounts.push(rows.length);
    if (rows.length === 0) {
      firstEmptyPage = page;
      break;
    }
    nonEmptyPages++;
    for (const row of rows) {
      const id = row?.id ?? row?.privateId;
      if (id == null) continue;
      const key = String(id);
      if (ids.has(key)) duplicateIds++;
      ids.add(key);
    }
  }

  return {
    pagesChecked: rowCounts.length,
    nonEmptyPages,
    firstEmptyPage,
    rowCounts,
    uniqueClientIds: ids.size,
    duplicateIds,
    totalRowsSeen: rowCounts.reduce((sum, n) => sum + n, 0),
  };
}
