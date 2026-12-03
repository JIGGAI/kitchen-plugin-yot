import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GROUP_CONFIGS } from '../group-config';
import { patchPayoutGroupStatus, readPayoutGroupStatus } from '../payout-runtime-status';
import { reconcileOnce, resolvePendingTarget } from '../../../scripts/payout-reconciler';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'payout-reconciler-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const args = (outputDir: string) => ({ groupId: 'corp', outputDir, teamId: 'hmx-marketing-team', organisationId: '11082' });
const healthyProbe = async () => ({ health: 'healthy' as const, checkedAt: new Date().toISOString(), latencyMs: 20, lastError: null });

describe('payout reconciler', () => {
  it('does nothing before today is due when the most recent prior payout was sent', async () => {
    const dir = temp();
    writeFileSync(path.join(dir, 'branch-deposits-2026-12-01.diagnostics.json'), JSON.stringify({
      date: '2026-12-01', groupId: 'corp', generatedAt: '2026-12-02T02:05:00.000Z', dryRun: false, skipEmail: false,
      disbursementsEmailStatus: 'sent', disbursementsRecipient: GROUP_CONFIGS.corp.emailTo,
    }));
    const runExport = vi.fn();
    const result = await reconcileOnce(args(dir), { now: new Date('2026-12-02T20:00:00.000Z'), probe: healthyProbe, runExport });
    expect(result.action).toBe('already-sent');
    expect(runExport).not.toHaveBeenCalled();
  });

  it('waits for the next pass when the YOT Reports endpoint is down', async () => {
    const dir = temp();
    const runExport = vi.fn();
    const result = await reconcileOnce(args(dir), {
      now: new Date('2026-12-03T02:00:00.000Z'),
      probe: async () => ({ health: 'down', checkedAt: new Date().toISOString(), latencyMs: 10_000, lastError: 'fetch failed' }),
      runExport,
    });
    expect(result.action).toBe('yot-down');
    expect(runExport).not.toHaveBeenCalled();
    expect(readPayoutGroupStatus(dir, GROUP_CONFIGS.corp).phase).toBe('retrying');
  });

  it('retries an unsent target again on the next pass', async () => {
    const dir = temp();
    const runExport = vi.fn();
    const now = new Date('2026-12-03T02:00:00.000Z');
    expect((await reconcileOnce(args(dir), { now, probe: healthyProbe, runExport })).action).toBe('not-sent');
    expect((await reconcileOnce(args(dir), { now: new Date('2026-12-03T02:05:00.000Z'), probe: healthyProbe, runExport })).action).toBe('not-sent');
    expect(runExport).toHaveBeenCalledTimes(2);
  });

  it('does not rerun a payout whose diagnostics prove the email was sent', async () => {
    const dir = temp();
    writeFileSync(path.join(dir, 'branch-deposits-2026-12-02.diagnostics.json'), JSON.stringify({
      date: '2026-12-02', groupId: 'corp', generatedAt: '2026-12-03T02:17:00.000Z', dryRun: false, skipEmail: false,
      disbursementsEmailStatus: 'sent', disbursementsRecipient: GROUP_CONFIGS.corp.emailTo,
    }));
    const runExport = vi.fn();
    const result = await reconcileOnce(args(dir), { now: new Date('2026-12-03T02:20:00.000Z'), probe: healthyProbe, runExport });
    expect(result.action).toBe('already-sent');
    expect(runExport).not.toHaveBeenCalled();
  });

  it('retains an unresolved target across midnight', () => {
    const dir = temp();
    patchPayoutGroupStatus(dir, GROUP_CONFIGS.corp, { targetDate: '2026-12-02', phase: 'failed', phaseLabel: 'Retry scheduled' }, new Date('2026-12-03T04:55:00.000Z'));
    expect(resolvePendingTarget(new Date('2026-12-03T13:00:00.000Z'), args(dir))?.targetDate).toBe('2026-12-02');
  });
});
