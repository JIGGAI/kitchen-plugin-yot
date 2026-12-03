// Five-minute payout reconciler.
//
// Unlike the one-shot calendar jobs, this keeps a durable pending target and
// asks again on every launchd pass until diagnostics prove the payout email
// was sent. Each disbursement group runs under its own launchd label + lock,
// so a CORP/YOT failure cannot block HMX Group.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { payoutAlreadySent } from '../src/disbursements/already-sent';
import { resolveGroupConfig } from '../src/disbursements/group-config';
import {
  PAYOUT_RETRY_INTERVAL_MS,
  patchPayoutGroupStatus,
  probeYotReportsApi,
  readPayoutGroupStatus,
  scheduledPayoutForNow,
} from '../src/disbursements/payout-runtime-status';

const DEFAULT_OUTPUT_DIR = '/Users/hairmx/hmx-reports';

type Args = {
  groupId: string | null;
  outputDir: string;
  teamId: string;
  organisationId: string;
};

export function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const equal = arg.indexOf('=');
    values.set(arg.slice(2, equal === -1 ? undefined : equal), equal === -1 ? 'true' : arg.slice(equal + 1));
  }
  return {
    groupId: values.get('group') || null,
    outputDir: values.get('outputDir') || process.env.HMX_PAYOUT_EXPORT_DIR || DEFAULT_OUTPUT_DIR,
    teamId: values.get('teamId') || 'hmx-marketing-team',
    organisationId: values.get('organisationId') || '11082',
  };
}

export function resolvePendingTarget(now: Date, args: Args) {
  const group = resolveGroupConfig(args.groupId);
  const current = readPayoutGroupStatus(args.outputDir, group, now);
  if (current.targetDate && current.phase !== 'sent') {
    return { targetDate: current.targetDate, scheduledAt: current.scheduledAt };
  }
  const due = scheduledPayoutForNow(now, group);
  if (!due) return null;
  if (current.targetDate === due.targetDate && current.phase === 'sent') return null;
  return due;
}

function exportScriptPath(): string {
  const source = path.join(__dirname, 'export-branch-deposits.ts');
  if (existsSync(source)) return source;
  const bundled = path.join(__dirname, 'export-branch-deposits.js');
  if (existsSync(bundled)) return bundled;
  throw new Error('Could not locate export-branch-deposits script');
}

function diagnosticPath(outputDir: string, prefix: string, targetDate: string): string {
  return path.join(outputDir, `${prefix}branch-deposits-${targetDate}.diagnostics.json`);
}

export async function reconcileOnce(args: Args, options: {
  now?: Date;
  probe?: typeof probeYotReportsApi;
  runExport?: (script: string, argv: string[]) => void;
} = {}): Promise<{ action: string; targetDate?: string }> {
  const now = options.now || new Date();
  const group = resolveGroupConfig(args.groupId);
  const probe = options.probe || probeYotReportsApi;
  const endpoint = await probe();
  patchPayoutGroupStatus(args.outputDir, group, { reportsApi: endpoint }, now);

  const pending = resolvePendingTarget(now, args);
  if (!pending) return { action: 'not-due-or-sent' };
  const targetDate = pending.targetDate;
  const check = payoutAlreadySent(diagnosticPath(args.outputDir, group.filePrefix, targetDate), {
    date: targetDate,
    groupId: group.id,
    recipient: group.emailTo,
  });
  if (check.sent) {
    patchPayoutGroupStatus(args.outputDir, group, {
      targetDate,
      scheduledAt: pending.scheduledAt,
      phase: 'sent',
      phaseLabel: 'Sent',
      pid: null,
      nextRetryAt: null,
      lastError: null,
      emailStatus: 'sent',
      emailSentAt: check.sentAt || null,
    }, now);
    return { action: 'already-sent', targetDate };
  }

  const nextRetryAt = new Date(now.getTime() + PAYOUT_RETRY_INTERVAL_MS);
  if (endpoint.health === 'down') {
    patchPayoutGroupStatus(args.outputDir, group, {
      targetDate,
      scheduledAt: pending.scheduledAt,
      phase: 'retrying',
      phaseLabel: 'Waiting for YOT Reports API',
      pid: null,
      lastError: endpoint.lastError,
      nextRetryAt: nextRetryAt.toISOString(),
    }, now);
    return { action: 'yot-down', targetDate };
  }

  patchPayoutGroupStatus(args.outputDir, group, {
    targetDate,
    scheduledAt: pending.scheduledAt,
    phase: 'queued',
    phaseLabel: 'Starting payout attempt',
    pid: process.pid,
    nextRetryAt: null,
    lastError: null,
  }, now);

  const script = exportScriptPath();
  const argv = [
    'tsx',
    script,
    `--date=${targetDate}`,
    `--group=${group.id}`,
    `--teamId=${args.teamId}`,
    `--organisationId=${args.organisationId}`,
    `--outputDir=${args.outputDir}`,
    '--skip-if-sent',
  ];
  try {
    if (options.runExport) options.runExport('npx', argv);
    else execFileSync('npx', argv, { stdio: 'inherit', env: process.env });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    patchPayoutGroupStatus(args.outputDir, group, {
      targetDate,
      scheduledAt: pending.scheduledAt,
      phase: 'failed',
      phaseLabel: 'Retry scheduled',
      pid: null,
      lastError: message,
      nextRetryAt: nextRetryAt.toISOString(),
    }, new Date());
    return { action: 'attempt-failed', targetDate };
  }

  const after = payoutAlreadySent(diagnosticPath(args.outputDir, group.filePrefix, targetDate), {
    date: targetDate,
    groupId: group.id,
    recipient: group.emailTo,
  });
  if (after.sent) {
    patchPayoutGroupStatus(args.outputDir, group, {
      targetDate,
      scheduledAt: pending.scheduledAt,
      phase: 'sent',
      phaseLabel: 'Sent',
      pid: null,
      nextRetryAt: null,
      lastError: null,
      emailStatus: 'sent',
      emailSentAt: after.sentAt || null,
    }, new Date());
    return { action: 'sent', targetDate };
  }
  patchPayoutGroupStatus(args.outputDir, group, {
    targetDate,
    scheduledAt: pending.scheduledAt,
    phase: 'failed',
    phaseLabel: 'Retry scheduled',
    pid: null,
    lastError: after.reason,
    nextRetryAt: nextRetryAt.toISOString(),
  }, new Date());
  return { action: 'not-sent', targetDate };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await reconcileOnce(args);
  console.log(JSON.stringify({ ok: true, groupId: resolveGroupConfig(args.groupId).id, ...result }));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  });
}
