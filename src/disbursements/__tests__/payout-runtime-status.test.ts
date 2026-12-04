import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GROUP_CONFIGS } from '../group-config';
import {
  composePayoutRuntimeSummary,
  createPayoutStatusReporter,
  patchPayoutGroupStatus,
  probeYotReportsApi,
  readPayoutGroupStatus,
  scheduledPayoutForNow,
} from '../payout-runtime-status';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'payout-runtime-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('payout runtime status', () => {
  it('writes and reads independent atomic state per payout group', () => {
    const dir = temp();
    const now = new Date('2026-12-03T02:00:00.000Z');
    patchPayoutGroupStatus(dir, GROUP_CONFIGS.corp, { targetDate: '2026-12-02', phase: 'retrying', phaseLabel: 'Retrying', attempt: 2 }, now);
    patchPayoutGroupStatus(dir, GROUP_CONFIGS['hmx-group'], { targetDate: '2026-12-02', phase: 'sent', phaseLabel: 'Sent', attempt: 1 }, now);
    expect(readPayoutGroupStatus(dir, GROUP_CONFIGS.corp, now).phase).toBe('retrying');
    expect(readPayoutGroupStatus(dir, GROUP_CONFIGS['hmx-group'], now).phase).toBe('sent');
  });

  it('marks a reachable host as degraded when the real payout query is retrying', () => {
    const dir = temp();
    const now = new Date('2026-12-03T02:05:00.000Z');
    patchPayoutGroupStatus(dir, GROUP_CONFIGS.corp, {
      phase: 'retrying',
      phaseLabel: 'YOT payout query retry 2',
      lastError: 'Execution Timeout Expired',
      reportsApi: { health: 'healthy', checkedAt: now.toISOString(), latencyMs: 120, lastError: null },
      payoutQuery: { health: 'degraded', checkedAt: now.toISOString(), lastError: 'Execution Timeout Expired' },
    }, now);
    expect(composePayoutRuntimeSummary(dir, now).reportsApi.health).toBe('degraded');
  });

  it('does not show a stale endpoint probe as healthy', () => {
    const dir = temp();
    const old = new Date('2026-12-03T01:00:00.000Z');
    patchPayoutGroupStatus(dir, GROUP_CONFIGS.corp, {
      reportsApi: { health: 'healthy', checkedAt: old.toISOString(), latencyMs: 50, lastError: null },
    }, old);
    expect(composePayoutRuntimeSummary(dir, new Date('2026-12-03T02:00:00.000Z')).reportsApi.health).toBe('unknown');
  });

  it('turns a stale active run into unknown instead of leaving a false running state', () => {
    const dir = temp();
    const old = new Date('2026-12-03T01:00:00.000Z');
    patchPayoutGroupStatus(dir, GROUP_CONFIGS.corp, { phase: 'running', phaseLabel: 'Fetching YOT payout report' }, old);
    const corp = composePayoutRuntimeSummary(dir, new Date('2026-12-03T02:00:00.000Z')).groups.find((group) => group.groupId === 'corp');
    expect(corp?.phase).toBe('unknown');
    expect(corp?.phaseLabel).toBe('Status stale');
  });

  it('records retries and final delivery from the export reporter', () => {
    const dir = temp();
    let now = new Date('2026-12-03T02:00:00.000Z');
    const reporter = createPayoutStatusReporter(dir, GROUP_CONFIGS.corp, '2026-12-02', () => now);
    reporter.start();
    now = new Date('2026-12-03T02:01:00.000Z');
    reporter.retry(1, new Date('2026-12-03T02:06:00.000Z').getTime(), new Error('SQL timeout'));
    expect(readPayoutGroupStatus(dir, GROUP_CONFIGS.corp, now)).toMatchObject({ phase: 'retrying', attempt: 1, lastError: 'SQL timeout' });
    now = new Date('2026-12-03T02:07:00.000Z');
    reporter.reportComplete(2);
    reporter.sent();
    expect(readPayoutGroupStatus(dir, GROUP_CONFIGS.corp, now)).toMatchObject({ phase: 'sent', attempt: 2, lastError: null });
  });
});

describe('payout schedule', () => {
  it('starts CORP at 9:00 PM and HMX Group at 9:10 PM on weekdays', () => {
    const atNine = new Date('2026-12-03T02:00:00.000Z');
    const atNineTen = new Date('2026-12-03T02:10:00.000Z');
    expect(scheduledPayoutForNow(atNine, GROUP_CONFIGS.corp)?.targetDate).toBe('2026-12-02');
    expect(scheduledPayoutForNow(atNine, GROUP_CONFIGS['hmx-group'])?.targetDate).toBe('2026-12-01');
    expect(scheduledPayoutForNow(atNineTen, GROUP_CONFIGS['hmx-group'])?.targetDate).toBe('2026-12-02');
  });

  it('uses the Sunday 4:00 / 4:10 PM schedule', () => {
    expect(scheduledPayoutForNow(new Date('2026-12-06T21:00:00.000Z'), GROUP_CONFIGS.corp)?.targetDate).toBe('2026-12-06');
    expect(scheduledPayoutForNow(new Date('2026-12-06T21:00:00.000Z'), GROUP_CONFIGS['hmx-group'])?.targetDate).toBe('2026-12-05');
    expect(scheduledPayoutForNow(new Date('2026-12-06T21:10:00.000Z'), GROUP_CONFIGS['hmx-group'])?.targetDate).toBe('2026-12-06');
  });

  it('keeps the prior date as the most recent target before today is due', () => {
    expect(scheduledPayoutForNow(new Date('2026-12-03T13:00:00.000Z'), GROUP_CONFIGS.corp)?.targetDate).toBe('2026-12-02');
  });
});

describe('YOT Reports endpoint probe', () => {
  it('reports healthy only when YOT returns a client id', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ clientId: 'abc' }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const status = await probeYotReportsApi({ fetchImpl });
    expect(status.health).toBe('healthy');
    expect(status.lastError).toBeNull();
  });

  it('reports a 5xx as down', async () => {
    const fetchImpl = vi.fn(async () => new Response('unavailable', { status: 503 })) as typeof fetch;
    const status = await probeYotReportsApi({ fetchImpl });
    expect(status.health).toBe('down');
    expect(status.lastError).toContain('503');
  });
});
