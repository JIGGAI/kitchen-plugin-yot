import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { GROUP_CONFIGS, type DisbursementGroupConfig, type DisbursementGroupId } from './group-config';

export const PAYOUT_STATUS_VERSION = 1;
export const PAYOUT_STATUS_STALE_MS = 10 * 60_000;
export const PAYOUT_RETRY_INTERVAL_MS = 5 * 60_000;

export type PayoutRunPhase =
  | 'not-due'
  | 'queued'
  | 'probing'
  | 'running'
  | 'retrying'
  | 'processing'
  | 'sheets'
  | 'email'
  | 'sent'
  | 'failed'
  | 'unknown';

export type YotHealth = 'unknown' | 'healthy' | 'degraded' | 'down';

export type PayoutEndpointStatus = {
  health: YotHealth;
  checkedAt: string | null;
  latencyMs: number | null;
  lastError: string | null;
};

export type PayoutQueryStatus = {
  health: YotHealth;
  checkedAt: string | null;
  lastError: string | null;
};

export type PayoutGroupRuntimeStatus = {
  version: typeof PAYOUT_STATUS_VERSION;
  groupId: DisbursementGroupId;
  groupLabel: string;
  targetDate: string | null;
  scheduledAt: string | null;
  phase: PayoutRunPhase;
  phaseLabel: string;
  runId: string | null;
  pid: number | null;
  attempt: number;
  startedAt: string | null;
  updatedAt: string;
  nextRetryAt: string | null;
  lastError: string | null;
  reportCompletedAt: string | null;
  sheetsCompletedAt: string | null;
  sheetsStatus: 'pending' | 'written' | 'failed' | 'skipped' | null;
  emailStatus: 'pending' | 'sent' | 'failed' | 'skipped' | null;
  emailSentAt: string | null;
  reportsApi: PayoutEndpointStatus;
  payoutQuery: PayoutQueryStatus;
};

export type PayoutRuntimeSummary = {
  version: typeof PAYOUT_STATUS_VERSION;
  generatedAt: string;
  staleAfterMs: number;
  reportsApi: PayoutEndpointStatus;
  groups: PayoutGroupRuntimeStatus[];
};

export async function probeYotReportsApi(options: {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
} = {}): Promise<PayoutEndpointStatus> {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const now = options.now || Date.now;
  const startedAt = now();
  try {
    const response = await fetchImpl('https://youreontime-reports.azurewebsites.net/api/reports/clients', {
      method: 'POST',
      headers: { accept: 'application/json, text/plain, */*', 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.max(0, now() - startedAt);
    if (!response.ok) {
      const text = await response.text();
      return { health: response.status >= 500 || response.status === 429 ? 'down' : 'degraded', checkedAt: new Date().toISOString(), latencyMs, lastError: `HTTP ${response.status}: ${text.slice(0, 240)}` };
    }
    const data = await response.json() as { clientId?: string };
    if (!data.clientId) return { health: 'degraded', checkedAt: new Date().toISOString(), latencyMs, lastError: 'YOT Reports API returned no clientId' };
    return { health: 'healthy', checkedAt: new Date().toISOString(), latencyMs, lastError: null };
  } catch (error: unknown) {
    return {
      health: 'down',
      checkedAt: new Date().toISOString(),
      latencyMs: Math.max(0, now() - startedAt),
      lastError: error instanceof Error ? error.message : String(error),
    };
  }
}

type Clock = () => Date;

function iso(now: Date): string {
  return now.toISOString();
}

export function payoutStatusPath(exportDir: string, groupId: DisbursementGroupId): string {
  return path.join(exportDir, `payout-runtime-status-${groupId}.json`);
}

export function defaultPayoutGroupStatus(group: DisbursementGroupConfig, now = new Date()): PayoutGroupRuntimeStatus {
  return {
    version: PAYOUT_STATUS_VERSION,
    groupId: group.id,
    groupLabel: group.displayLabel,
    targetDate: null,
    scheduledAt: null,
    phase: 'not-due',
    phaseLabel: 'Not due',
    runId: null,
    pid: null,
    attempt: 0,
    startedAt: null,
    updatedAt: iso(now),
    nextRetryAt: null,
    lastError: null,
    reportCompletedAt: null,
    sheetsCompletedAt: null,
    sheetsStatus: null,
    emailStatus: null,
    emailSentAt: null,
    reportsApi: { health: 'unknown', checkedAt: null, latencyMs: null, lastError: null },
    payoutQuery: { health: 'unknown', checkedAt: null, lastError: null },
  };
}

export function readPayoutGroupStatus(exportDir: string, group: DisbursementGroupConfig, now = new Date()): PayoutGroupRuntimeStatus {
  const file = payoutStatusPath(exportDir, group.id);
  if (!existsSync(file)) return defaultPayoutGroupStatus(group, now);
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PayoutGroupRuntimeStatus>;
    const fallback = defaultPayoutGroupStatus(group, now);
    return {
      ...fallback,
      ...parsed,
      version: PAYOUT_STATUS_VERSION,
      groupId: group.id,
      groupLabel: group.displayLabel,
      reportsApi: { ...fallback.reportsApi, ...(parsed.reportsApi || {}) },
      payoutQuery: { ...fallback.payoutQuery, ...(parsed.payoutQuery || {}) },
    };
  } catch {
    const fallback = defaultPayoutGroupStatus(group, now);
    return { ...fallback, phase: 'failed', phaseLabel: 'Status unreadable', lastError: `Could not read ${path.basename(file)}` };
  }
}

export function writePayoutGroupStatus(exportDir: string, status: PayoutGroupRuntimeStatus): void {
  mkdirSync(exportDir, { recursive: true });
  const file = payoutStatusPath(exportDir, status.groupId);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`, 'utf8');
  renameSync(temp, file);
}

export function patchPayoutGroupStatus(
  exportDir: string,
  group: DisbursementGroupConfig,
  patch: Partial<PayoutGroupRuntimeStatus>,
  now = new Date(),
): PayoutGroupRuntimeStatus {
  const current = readPayoutGroupStatus(exportDir, group, now);
  const next: PayoutGroupRuntimeStatus = {
    ...current,
    ...patch,
    version: PAYOUT_STATUS_VERSION,
    groupId: group.id,
    groupLabel: group.displayLabel,
    updatedAt: iso(now),
    reportsApi: patch.reportsApi ? { ...current.reportsApi, ...patch.reportsApi } : current.reportsApi,
    payoutQuery: patch.payoutQuery ? { ...current.payoutQuery, ...patch.payoutQuery } : current.payoutQuery,
  };
  writePayoutGroupStatus(exportDir, next);
  return next;
}

export function composePayoutRuntimeSummary(exportDir: string, now = new Date()): PayoutRuntimeSummary {
  const rawGroups = (Object.keys(GROUP_CONFIGS) as DisbursementGroupId[])
    .map((id) => readPayoutGroupStatus(exportDir, GROUP_CONFIGS[id], now));
  const activePhases: PayoutRunPhase[] = ['queued', 'probing', 'running', 'retrying', 'processing', 'sheets', 'email'];
  const groups = rawGroups.map((group) => {
    const age = now.getTime() - new Date(group.updatedAt).getTime();
    if (!activePhases.includes(group.phase) || !Number.isFinite(age) || age <= PAYOUT_STATUS_STALE_MS) return group;
    return { ...group, phase: 'unknown' as const, phaseLabel: 'Status stale', pid: null, lastError: `No payout status update since ${group.updatedAt}` };
  });
  const freshApi = groups
    .map((group) => group.reportsApi)
    .filter((status) => status.checkedAt && now.getTime() - new Date(status.checkedAt).getTime() <= PAYOUT_STATUS_STALE_MS);
  let reportsApi: PayoutEndpointStatus = { health: 'unknown', checkedAt: null, latencyMs: null, lastError: null };
  if (freshApi.length) {
    const newest = [...freshApi].sort((a, b) => new Date(b.checkedAt!).getTime() - new Date(a.checkedAt!).getTime())[0]!;
    reportsApi = { ...newest };
    if (freshApi.some((status) => status.health === 'down')) reportsApi.health = 'down';
    else if (freshApi.some((status) => status.health === 'degraded')) reportsApi.health = 'degraded';
    else reportsApi.health = 'healthy';
  }
  if (reportsApi.health === 'healthy' && groups.some((group) => group.payoutQuery.health === 'degraded' || (group.phase === 'retrying' && group.lastError))) {
    reportsApi.health = 'degraded';
    reportsApi.lastError = groups.find((group) => group.payoutQuery.health === 'degraded' || group.phase === 'retrying')?.lastError || reportsApi.lastError;
  }
  return { version: PAYOUT_STATUS_VERSION, generatedAt: iso(now), staleAfterMs: PAYOUT_STATUS_STALE_MS, reportsApi, groups };
}

function nyParts(now: Date): { date: string; weekday: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || '';
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    date: `${value('year')}-${value('month')}-${value('day')}`,
    weekday: weekdays[value('weekday')] ?? 0,
    hour: Number(value('hour')),
    minute: Number(value('minute')),
  };
}

export function scheduledPayoutForNow(now: Date, group: DisbursementGroupConfig): { targetDate: string; scheduledAt: string } | null {
  let scheduleInstant = now;
  let current = nyParts(scheduleInstant);
  let sunday = current.weekday === 0;
  let dueHour = sunday ? 16 : 21;
  const dueMinute = group.id === 'hmx-group' ? 10 : 0;
  // Before today's due time, yesterday is still the most recent scheduled
  // target. This recovers a payout when the Mac was powered off through the
  // entire launch window and only comes back the following morning.
  if (current.hour < dueHour || (current.hour === dueHour && current.minute < dueMinute)) {
    scheduleInstant = new Date(now.getTime() - 24 * 60 * 60_000);
    current = nyParts(scheduleInstant);
    sunday = current.weekday === 0;
    dueHour = sunday ? 16 : 21;
  }
  const offset = scheduleInstant.getTimezoneOffset();
  const sign = offset > 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return { targetDate: current.date, scheduledAt: `${current.date}T${String(dueHour).padStart(2, '0')}:${String(dueMinute).padStart(2, '0')}:00${zone}` };
}

export function createPayoutStatusReporter(exportDir: string, group: DisbursementGroupConfig, targetDate: string, clock: Clock = () => new Date()) {
  const runId = randomUUID();
  const update = (patch: Partial<PayoutGroupRuntimeStatus>) => patchPayoutGroupStatus(exportDir, group, { targetDate, runId, pid: process.pid, ...patch }, clock());
  return {
    start() {
      const now = clock();
      return update({ phase: 'running', phaseLabel: 'Fetching YOT payout report', attempt: 1, startedAt: iso(now), nextRetryAt: null, lastError: null, reportCompletedAt: null, sheetsCompletedAt: null, sheetsStatus: null, emailStatus: null, emailSentAt: null, payoutQuery: { health: 'unknown', checkedAt: iso(now), lastError: null } });
    },
    retry(attempt: number, nextRetryAt: number, error: Error) {
      const now = clock();
      return update({ phase: 'retrying', phaseLabel: `YOT payout query retry ${attempt + 1}`, attempt, nextRetryAt: new Date(nextRetryAt).toISOString(), lastError: error.message, payoutQuery: { health: 'degraded', checkedAt: iso(now), lastError: error.message } });
    },
    reportComplete(attempt: number) {
      const now = clock();
      return update({ phase: 'processing', phaseLabel: 'Preparing payout files', attempt, nextRetryAt: null, lastError: null, reportCompletedAt: iso(now), payoutQuery: { health: 'healthy', checkedAt: iso(now), lastError: null } });
    },
    sheets() { return update({ phase: 'sheets', phaseLabel: 'Writing payout sheets', sheetsStatus: 'pending' }); },
    email() { return update({ phase: 'email', phaseLabel: 'Sending payout email', emailStatus: 'pending' }); },
    sent(sheetsStatus: 'written' | 'failed' | 'skipped' = 'written') {
      const now = clock();
      return update({ phase: 'sent', phaseLabel: 'Sent', pid: null, nextRetryAt: null, lastError: null, sheetsCompletedAt: iso(now), sheetsStatus, emailStatus: 'sent', emailSentAt: iso(now) });
    },
    failed(error: unknown, nextRetryAt?: Date, delivery?: { sheetsStatus?: 'written' | 'failed' | 'skipped'; emailStatus?: 'failed' | 'skipped' }) {
      const message = error instanceof Error ? error.message : String(error);
      return update({ phase: 'failed', phaseLabel: 'Retry scheduled', pid: null, lastError: message, nextRetryAt: (nextRetryAt || new Date(clock().getTime() + PAYOUT_RETRY_INTERVAL_MS)).toISOString(), ...(delivery || {}) });
    },
    alreadySent(sentAt?: string | null) {
      return update({ phase: 'sent', phaseLabel: 'Sent', pid: null, nextRetryAt: null, lastError: null, emailStatus: 'sent', emailSentAt: sentAt || readPayoutGroupStatus(exportDir, group, clock()).emailSentAt });
    },
  };
}
