import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  classifyYotPath,
  describeYotKeys,
  readYotKeyFields,
  resolveYotKey,
  resolveYotKeyForPath,
} from '../yot-keys';
import {
  fetchAppointmentsRange,
  fetchBusiness,
  fetchClient,
  fetchClients,
  fetchLocations,
  fetchLocationServices,
  fetchLocationStaff,
  fetchStaffProfile,
  saveClient,
  yotFetch,
} from '../yot-client';
import { buildPromotionUsageParameterDiscovery } from '../../reports/reports/promotion-usage';

// Ticket 0496: YOT retires the shared business key on 2027-03-01. Each tool
// needs an API-type key for /1/api/* and an Export-type key for
// /1/api/export/*. These tests use obviously fake slot markers, never key-like
// values.
const API_SLOT = 'test-slot-api';
const EXPORT_SLOT = 'test-slot-export';
const legacyOnly = { apiKey: API_SLOT };
const split = { apiKey: API_SLOT, exportApiKey: EXPORT_SLOT };

function okJson(body: unknown = {}) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function headerSent(fetchMock: ReturnType<typeof vi.fn>, callIndex = 0): string {
  const [, init] = fetchMock.mock.calls[callIndex] as any;
  return init.headers.APIKey;
}

async function runEveryApiCall(config: any) {
  await fetchBusiness(config);
  await fetchLocations(config);
  await fetchLocationServices(config, 1);
  await fetchLocationStaff(config, 1);
  await fetchStaffProfile(config, 2);
  await fetchAppointmentsRange(config, { locationId: 1, staffId: 2, date: 1, enddate: 2 });
  await fetchClients(config, { page: 1 });
  await fetchClient(config, 3);
  await saveClient(config, { givenName: 'Test' });
}

describe('classifyYotPath', () => {
  it('routes /1/api/export/* (with or without prefix, with a query) to export', () => {
    expect(classifyYotPath('/1/api/export/clients')).toBe('export');
    expect(classifyYotPath('/export/invoices?from=1')).toBe('export');
    expect(classifyYotPath('export/appointments')).toBe('export');
  });

  it('routes every other REST path to api', () => {
    for (const p of ['/business', '/locations', '/1/api/clients?page=2', '/client/save', '/12/staff', '/exports-not-really', '/clients?search=export/x']) {
      expect(classifyYotPath(p)).toBe('api');
    }
  });
});

describe('resolveYotKey', () => {
  it('falls back to apiKey for export calls while exportApiKey is unset', () => {
    expect(resolveYotKey(legacyOnly as any, 'export')).toBe(API_SLOT);
    expect(resolveYotKey({ ...legacyOnly, exportApiKey: '  ' } as any, 'export')).toBe(API_SLOT);
  });

  it('uses the Export key for export calls and the API key for everything else when both are set', () => {
    expect(resolveYotKey(split as any, 'export')).toBe(EXPORT_SLOT);
    expect(resolveYotKey(split as any, 'api')).toBe(API_SLOT);
    expect(resolveYotKeyForPath(split as any, '/1/api/export/clients')).toBe(EXPORT_SLOT);
    expect(resolveYotKeyForPath(split as any, '/client/save')).toBe(API_SLOT);
  });

  it('sends the API key to the report server by default, switchable to the Export slot', () => {
    expect(resolveYotKey(split as any, 'report')).toBe(API_SLOT);
    expect(resolveYotKey({ ...split, reportKeySlot: 'export' } as any, 'report')).toBe(EXPORT_SLOT);
    // Switching the report slot before the Export key exists still falls back.
    expect(resolveYotKey({ ...legacyOnly, reportKeySlot: 'export' } as any, 'report')).toBe(API_SLOT);
  });
});

describe('report parameter discovery Key', () => {
  const params = { startDateIso: '2026-12-01T00:00:00.000Z', endDateIso: '2026-12-02T00:00:00.000Z', organisationId: 1 };
  it('is the legacy key when only apiKey is configured (unchanged behaviour)', () => {
    expect(buildPromotionUsageParameterDiscovery(params, resolveYotKey(legacyOnly as any, 'report')).Key).toBe(API_SLOT);
  });
  it('follows reportKeySlot once split keys exist', () => {
    expect(buildPromotionUsageParameterDiscovery(params, resolveYotKey(split as any, 'report')).Key).toBe(API_SLOT);
    expect(buildPromotionUsageParameterDiscovery(params, resolveYotKey({ ...split, reportKeySlot: 'export' } as any, 'report')).Key).toBe(EXPORT_SLOT);
  });
});

describe('readYotKeyFields', () => {
  it('returns null without apiKey (legacy NOT_CONFIGURED behaviour)', () => {
    expect(readYotKeyFields(null)).toBeNull();
    expect(readYotKeyFields({ exportApiKey: EXPORT_SLOT })).toBeNull();
  });
  it('keeps exportApiKey and a valid reportKeySlot, drops junk', () => {
    expect(readYotKeyFields({ apiKey: API_SLOT })).toEqual({ apiKey: API_SLOT });
    expect(readYotKeyFields({ apiKey: API_SLOT, exportApiKey: EXPORT_SLOT, reportKeySlot: 'export' })).toEqual({ apiKey: API_SLOT, exportApiKey: EXPORT_SLOT, reportKeySlot: 'export' });
    expect(readYotKeyFields({ apiKey: API_SLOT, exportApiKey: '', reportKeySlot: 'bogus' })).toEqual({ apiKey: API_SLOT });
  });
});

describe('yot-client APIKey header routing (mocked fetch)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('legacy apiKey only: every API call and an export call send the same key (unchanged)', async () => {
    const fetchMock = vi.fn(async () => okJson({}));
    vi.stubGlobal('fetch', fetchMock);
    await runEveryApiCall(legacyOnly);
    await yotFetch(legacyOnly as any, '/export/clients');
    expect(fetchMock).toHaveBeenCalledTimes(10);
    for (let i = 0; i < 10; i++) expect(headerSent(fetchMock, i)).toBe(API_SLOT);
  });

  it('split keys: booking/data calls send the API key, /1/api/export/* sends the Export key', async () => {
    const fetchMock = vi.fn(async () => okJson({}));
    vi.stubGlobal('fetch', fetchMock);
    await runEveryApiCall(split);
    for (let i = 0; i < 9; i++) {
      expect(String((fetchMock.mock.calls[i] as any)[0])).not.toMatch(/\/1\/api\/export\//);
      expect(headerSent(fetchMock, i)).toBe(API_SLOT);
    }
    await yotFetch(split as any, '/export/clients');
    await yotFetch(split as any, '/1/api/export/invoices?from=1');
    expect(String((fetchMock.mock.calls[9] as any)[0])).toMatch(/\/1\/api\/export\/clients$/);
    expect(headerSent(fetchMock, 9)).toBe(EXPORT_SLOT);
    expect(headerSent(fetchMock, 10)).toBe(EXPORT_SLOT);
  });
});

describe('describeYotKeys (non-secret diagnostic)', () => {
  it('reports both slots configured and per-family routing without any key material', () => {
    const diag = describeYotKeys({ ...split, reportKeySlot: 'export' } as any);
    const text = JSON.stringify(diag);
    expect(text).not.toContain(API_SLOT);
    expect(text).not.toContain(EXPORT_SLOT);
    expect(diag.ok).toBe(true);
    expect(diag.slots).toEqual({ apiKey: { configured: true }, exportApiKey: { configured: true } });
    const byFamily = Object.fromEntries(diag.families.map((f) => [f.family, f]));
    expect(byFamily.api).toMatchObject({ keyType: 'API', effectiveSlot: 'apiKey', usingFallback: false });
    expect(byFamily.export).toMatchObject({ keyType: 'Export', effectiveSlot: 'exportApiKey', usingFallback: false });
    expect(byFamily.report).toMatchObject({ preferredSlot: 'exportApiKey', effectiveSlot: 'exportApiKey' });
    expect(diag.warnings).toEqual([]);
  });

  it('names the missing Export slot and flags the fallback', () => {
    const diag = describeYotKeys(legacyOnly as any);
    expect(JSON.stringify(diag)).not.toContain(API_SLOT);
    expect(diag.ok).toBe(true);
    expect(diag.slots.exportApiKey.configured).toBe(false);
    const exp = diag.families.find((f) => f.family === 'export')!;
    expect(exp).toMatchObject({ preferredSlot: 'exportApiKey', effectiveSlot: 'apiKey', usingFallback: true });
    expect(diag.warnings.join(' ')).toMatch(/exportApiKey .*not configured/);
  });

  it('names the missing API slot when only the Export key is stored', () => {
    const diag = describeYotKeys({ exportApiKey: EXPORT_SLOT } as any);
    expect(JSON.stringify(diag)).not.toContain(EXPORT_SLOT);
    expect(diag.ok).toBe(false);
    expect(diag.slots).toEqual({ apiKey: { configured: false }, exportApiKey: { configured: true } });
    expect(diag.families.find((f) => f.family === 'api')!.effectiveSlot).toBeNull();
    expect(diag.families.find((f) => f.family === 'export')!.effectiveSlot).toBe('exportApiKey');
    expect(diag.warnings.join(' ')).toMatch(/apiKey \(API type\) slot is not configured/);
  });

  it('handles no config at all', () => {
    const diag = describeYotKeys(null);
    expect(diag.ok).toBe(false);
    expect(diag.slots).toEqual({ apiKey: { configured: false }, exportApiKey: { configured: false } });
  });
});
