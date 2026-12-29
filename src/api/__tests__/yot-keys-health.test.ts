import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { handleRequest } from '../handler';
import { initializeDatabase } from '../../db';

// Ticket 0496: GET /keys/health is the non-secret check RJ runs after
// entering Charles's per-tool YOT keys. It must never echo key material.
const API_SLOT = 'test-slot-api';
const EXPORT_SLOT = 'test-slot-export';

let tmp: string;
let teamSeq = 0;
function team(yotConfig?: Record<string, unknown>): string {
  const teamId = `K${teamSeq++}`;
  const { sqlite } = initializeDatabase(teamId);
  if (yotConfig) {
    sqlite.prepare('INSERT INTO plugin_config (team_id, key, value, updated_at) VALUES (?,?,?,?)')
      .run(teamId, 'yot', JSON.stringify(yotConfig), new Date().toISOString());
  }
  return teamId;
}
const get = (teamId: string, path: string) =>
  handleRequest({ method: 'GET', path, query: { team: teamId }, headers: {}, body: undefined } as any, {} as any) as Promise<any>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'yot-keys-health-'));
  process.env.HOME = tmp;
  process.env.YOT_ALLOW_DB_AUTOCREATE = '1';
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(tmp, { recursive: true, force: true });
});

describe('GET /keys/health', () => {
  it('reports both slots configured without echoing either key', async () => {
    const res = await get(team({ apiKey: API_SLOT, exportApiKey: EXPORT_SLOT }), '/keys/health');
    expect(res.status).toBe(200);
    const text = JSON.stringify(res);
    expect(text).not.toContain(API_SLOT);
    expect(text).not.toContain(EXPORT_SLOT);
    expect(res.data.slots).toEqual({ apiKey: { configured: true }, exportApiKey: { configured: true } });
    expect(res.data.families.find((f: any) => f.family === 'export').effectiveSlot).toBe('exportApiKey');
  });

  it('legacy config: says exportApiKey is missing and export falls back to apiKey', async () => {
    const res = await get(team({ apiKey: API_SLOT }), '/keys/health');
    expect(JSON.stringify(res)).not.toContain(API_SLOT);
    expect(res.data.ok).toBe(true);
    expect(res.data.slots.exportApiKey.configured).toBe(false);
    expect(res.data.families.find((f: any) => f.family === 'export')).toMatchObject({ effectiveSlot: 'apiKey', usingFallback: true });
  });

  it('export key only: says the apiKey slot is missing', async () => {
    const res = await get(team({ exportApiKey: EXPORT_SLOT }), '/keys/health');
    expect(JSON.stringify(res)).not.toContain(EXPORT_SLOT);
    expect(res.data.ok).toBe(false);
    expect(res.data.slots.apiKey.configured).toBe(false);
  });

  it('unconfigured team: both slots missing', async () => {
    const res = await get(team(), '/keys/health');
    expect(res.status).toBe(200);
    expect(res.data.slots).toEqual({ apiKey: { configured: false }, exportApiKey: { configured: false } });
  });
});

describe('stored split config reaches the REST client', () => {
  it('GET /business sends the API-type key, not the Export key', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ name: 'HMX' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await get(team({ apiKey: API_SLOT, exportApiKey: EXPORT_SLOT }), '/business');
    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(String(url)).toMatch(/\/1\/api\/business$/);
    expect(init.headers.APIKey).toBe(API_SLOT);
  });
});
