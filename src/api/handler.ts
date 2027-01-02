// Request router for kitchen-plugin-yot.
// Kitchen invokes handleRequest({ path, method, query, headers, body }, ctx)
// and expects { status, data } back.

import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { and, eq, sql } from 'drizzle-orm';
import { initializeDatabase } from '../db';
import {
  appointmentMoneyTotals,
  clientIdsWithAppointmentsAtLocation,
  clientIdsWithAppointmentsForStylist,
  locationIdsWithAppointmentsFor,
  readRelationshipAppointments,
  stylistIdsWithAppointmentsForClient,
} from './appointment-reads';
import * as schema from '../db/schema';
import { listAppointmentsForRequest, AGGREGATE_COLUMNS } from './list-appointments';
import { stylistsByLocationForRange } from './stylists-by-location';
import { buildAppointmentLookupsForRows } from './appointment-lookups';
import { characterizeClientPaging, extractAppointmentsRangeRows, fetchAppointmentsRange, fetchBusiness, fetchClient, fetchClients, fetchLocationServices, fetchLocationStaff, fetchLocations, fetchStaffProfile, ping, saveClient } from '../drivers/yot-client';
import { runClientsSync, NotConfiguredError, mapClientRow } from '../sync/sync-clients';
import { runStaffCashoutReport } from '../reports/run-staff-cashout';
import { listStaffCashoutFacts, syncStaffCashoutFromReport } from '../reports/sync-staff-cashout';
import { syncPromotionUsageRange } from '../reports/sync-promotion-usage';
import { syncRevenueFactsRangeFromDailyRevenueSummary } from '../reports/sync-revenue-facts';
import { reportRegistry } from '../reports/report-registry';
import { GROUP_CONFIGS, type DisbursementGroupConfig, type DisbursementGroupId } from '../disbursements/group-config';
import { composePayoutRuntimeSummary } from '../disbursements/payout-runtime-status';
import { createReportClient } from '../reports/client';
import { rawForStorage, rawRetentionCutoff, trimAppointmentRaw } from './appointment-raw-retention';
import type { KitchenPluginContext } from './types-kitchen';
import type {
  ApiError,
  AppointmentDetailRecord,
  AppointmentRecord,
  ClientDetailRecord,
  ClientRecord,
  LocationDetailRecord,
  LocationRecord,
  PromotionUsageQueryResponse,
  RelationshipSummary,
  ServiceDetailRecord,
  ServiceRecord,
  StylistDetailRecord,
  StylistRecord,
  SyncRunRecord,
  YotConfig,
} from '../types';
import { readYotKeyFields, resolveYotKey, describeYotKeys } from '../drivers/yot-keys';

// ── Location-name canonicalization ───────────────────────────────────────────
// YOT sometimes records one physical shop under several names over time (the
// StaffPerformance report carries free-text location names, not ids). Map those
// historical variants onto the canonical active location name so per-location
// aggregates don't split a single store into several rows. Keyed by normalized
// name (trim + collapse internal whitespace + lowercase). Non-listed names pass
// through unchanged. Add new variant→canonical pairs here as YOT renames sites.
function normalizeLocationName(name: string | null | undefined): string {
  return String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

// Historical variant → canonical name. Keys are matched after normalization,
// so they may be written in any case/spacing.
const LOCATION_NAME_VARIANTS: Record<string, string> = {
  // St. Augustine FL "Treaty Oaks" shop — recorded under three names over time
  // (see ranges: "Treaty Oaks St. Augustine Fl." → "St. Augustine FL." →
  // "Treaty Oaks St. Aug. FL."). Canonical active record is id 7432.
  'st. augustine fl.': 'Treaty Oaks St. Aug. FL.',
  'treaty oaks st. augustine fl.': 'Treaty Oaks St. Aug. FL.',
  // Waterford and Westland gained a state suffix on 2026-11-10: the reports
  // print "Waterford" / "Westland" for every day before that and
  // "Waterford Mi" / "Westland Mi." (the locations-table names, ids 1348 /
  // 1347) from then on, while StaffPopularity prints the new name for all
  // history.
  'waterford': 'Waterford Mi',
  'westland': 'Westland Mi.',
  // The Clinton Township shop (id 7726) was renamed twice in September 2026:
  // "Clinton Twp. MI" until mid-month, "Macomb Eastpoint Clinton MI" for a few
  // days, then "Macomb - Clinton MI". Same location id throughout.
  'clinton twp. mi': 'Macomb - Clinton MI',
  'macomb eastpoint clinton mi': 'Macomb - Clinton MI',
  // The locations table spells this shop with two spaces before "FL."; some
  // reports print one. Listing the canonical name here is what lets consumers
  // that compare names exactly (the dashboard's scope filter) match it.
  'yulee rt. 200 fl.': 'Yulee Rt. 200  FL.',
};

// Lookup table: every variant key AND every canonical name, both normalized.
//
// Self-mapping the canonical names is load-bearing, not tidiness. Previously
// the map held only the variant keys and the function fell through to `raw` on
// a miss — so a case-only variant of the CANONICAL name was the one spelling
// it could not catch. That is exactly how YOT's inactive location 7429
// ("Treaty Oaks St. Aug. Fl.", lowercase 'l') survived alongside the active
// 7432 ("...FL.") and double-counted May 2026 revenue by $15,369 wherever
// names are joined in from the locations table.
//
// Normalizing the variant keys here too means a future editor can add a pair
// in natural casing without silently writing an unmatchable key.
const LOCATION_NAME_ALIASES: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [variant, canonical] of Object.entries(LOCATION_NAME_VARIANTS)) {
    map[normalizeLocationName(variant)] = canonical;
    map[normalizeLocationName(canonical)] = canonical;
  }
  return map;
})();

export function canonicalLocationName(name: string | null | undefined): string {
  const raw = String(name ?? '');
  return LOCATION_NAME_ALIASES[normalizeLocationName(raw)] ?? raw;
}

export type PluginRequest = {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  headers: Record<string, string | undefined>;
  body: unknown;
};

export type PluginResponse = {
  status?: number;
  headers?: Record<string, string>;
  data?: unknown;
};

function apiError(status: number, error: string, message: string, details?: unknown): PluginResponse {
  const payload: ApiError = { error, message, details };
  return { status, data: payload };
}

function getTeamId(req: PluginRequest): string {
  return req.query.team || req.query.teamId || req.headers['x-team-id'] || 'default';
}

function parsePagination(query: Record<string, string | undefined>, maxLimit = 500) {
  const limit = Math.min(parseInt(query.limit || '50', 10) || 50, maxLimit);
  const offset = parseInt(query.offset || '0', 10) || 0;
  return { limit, offset };
}

/**
 * Page ceiling for the slim aggregate projection.
 *
 * The 500-row default exists because a full appointment record is heavy. The
 * aggregate projection carries 15 short columns and no client join, so it can
 * be paged in bulk: a full year (215,726 rows) moves in 11 pages instead of
 * 432, which is what makes an untruncated This-year view affordable at all.
 */
const AGGREGATE_PAGE_LIMIT = 20000;

/** Raw stored `yot` config (may lack apiKey). Only for non-secret diagnostics. */
function readRawYotConfig(teamId: string): Partial<YotConfig> | null {
  const { db } = initializeDatabase(teamId);
  const rows = db
    .select()
    .from(schema.pluginConfig)
    .where(and(eq(schema.pluginConfig.teamId, teamId), eq(schema.pluginConfig.key, 'yot')))
    .all();
  if (!rows.length) return null;
  try {
    const parsed = JSON.parse(rows[0].value);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<YotConfig>) : null;
  } catch {
    return null;
  }
}

function readYotConfig(teamId: string): YotConfig | null {
  const { db } = initializeDatabase(teamId);
  const rows = db
    .select()
    .from(schema.pluginConfig)
    .where(and(eq(schema.pluginConfig.teamId, teamId), eq(schema.pluginConfig.key, 'yot')))
    .all();
  if (!rows.length) return null;
  try {
    const parsed = JSON.parse(rows[0].value);
    const keys = readYotKeyFields(parsed);
    if (!keys) return null;
    return { ...keys, baseUrl: parsed.baseUrl ? String(parsed.baseUrl) : undefined };
  } catch {
    return null;
  }
}

function cleanString(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function normalizeFullName(item: Record<string, any> | null | undefined): string | null {
  if (!item) return null;
  const direct = cleanString(item.name);
  if (direct) return direct;
  const composed = [cleanString(item.givenName ?? item.firstName), cleanString(item.otherName), cleanString(item.surname ?? item.lastName)]
    .filter(Boolean)
    .join(' ')
    .trim();
  return composed || null;
}

/**
 * Build a bare-YOT-id → display-name map for the day-schedule grid.
 *
 * Name sources, in priority order:
 *  1. the roster payload — carries YOT display names keyed by the bare stylist id.
 *  2. the stylists table — but its primary key is `LOCATION:YOT_ID`, while
 *     appointments and the roster reference the bare YOT id. So we resolve via
 *     `private_id` (with a `LOCATION:` strip as a fallback). Matching the raw
 *     `id` against bare appointment ids never lines up, which is what produced
 *     the `Stylist <id>` labels for off-roster staff at e.g. Howell/Rochester.
 *
 * Roster names win; the stylists table only fills gaps.
 */
export function buildStylistNameMap(
  rosterRows: Array<{ stylistId?: string | null; stylistName?: string | null }>,
  stylistRows: Array<{ id: string; privateId?: string | null; fullName?: string | null }>,
): Map<string, string> {
  const byId = new Map<string, string>();
  for (const r of rosterRows) {
    if (r.stylistId && r.stylistName) byId.set(r.stylistId, r.stylistName);
  }
  for (const s of stylistRows) {
    const yotId = s.privateId || (s.id.includes(':') ? s.id.slice(s.id.indexOf(':') + 1) : s.id);
    if (yotId && s.fullName && !byId.has(yotId)) byId.set(yotId, s.fullName);
  }
  return byId;
}

/**
 * Roster display names carry YOT's role suffix and stray double spaces —
 * "Alaysa Kwek (Stylist)", "Chelsea  Desselles (Stylist )". Strip both so the
 * result lines up with the StaffPerformance report's plain "Firstname Surname",
 * which is the only key those two datasets share.
 */
export function cleanRosterStylistName(name: string | null | undefined): string {
  return String(name || '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pick cached appointment rows to prune for one location after a sync: rows
 * whose start falls inside the window the feed just covered but whose
 * `appointmentId` the current feed no longer returns. YOT's `/appointmentsrange`
 * is location-scoped and complete (verified: every actor returns the same set,
 * no pagination/cap), so an in-window appointment the feed omits is genuinely
 * gone — e.g. a stylist who left the shop. Rows OUTSIDE the window are never
 * touched (they weren't re-fetched, so absence means nothing).
 *
 * Caller MUST skip pruning when the feed came back empty (seen.size === 0) to
 * avoid wiping good data on a zombie/empty response.
 */
/**
 * The window one /appointments/sync run covers. Two shapes:
 *
 *  - lookback (default): `lookbackDays` back from now, clamped to 365, or the
 *    auto-resume gap from the cache when absent; plus `forwardDays` ahead.
 *  - explicit: `startDate` + `endDate` (YYYY-MM-DD, whole local days, at most
 *    400 days apart). No clamp to today, so a backfill can walk as far back
 *    as YOT holds data one bounded window at a time. This is what moves the
 *    cache floor: lookback alone can never reach past 365 days from the day
 *    it runs, which is why the floor sat at 2025-05-24 while the "days of
 *    history" grew one per day.
 *
 * Pruning is scoped to [windowStartDate, windowEndDate] either way, so an
 * explicit historical window only ever touches rows inside itself.
 */
export type AppointmentsSyncWindow = {
  mode: 'lookback' | 'explicit';
  lookbackDays: number;
  forwardDays: number;
  windowStartDate: string;
  windowEndDate: string;
  date: number;     // epoch ms — fetchAppointmentsRange `date`
  enddate: number;  // epoch ms — fetchAppointmentsRange `enddate`
  note: string;
};

const MAX_EXPLICIT_WINDOW_DAYS = 400;

export function resolveAppointmentsSyncWindow(
  query: Record<string, any>,
  nowMs: number,
  autoLookbackDays: () => number,
): AppointmentsSyncWindow {
  const dayMs = 24 * 60 * 60 * 1000;
  const hasStart = query?.startDate != null && query.startDate !== '';
  const hasEnd = query?.endDate != null && query.endDate !== '';
  if (hasStart || hasEnd) {
    if (!(hasStart && hasEnd)) throw new Error('startDate and endDate must be given together');
    const startDate = String(query.startDate);
    const endDate = String(query.endDate);
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (!iso.test(startDate) || !iso.test(endDate)) throw new Error('startDate and endDate must be YYYY-MM-DD');
    const date = new Date(`${startDate}T00:00:00`).getTime();
    const enddate = new Date(`${endDate}T23:59:59.999`).getTime();
    if (!Number.isFinite(date) || !Number.isFinite(enddate)) throw new Error('startDate and endDate must be YYYY-MM-DD');
    if (startDate > endDate) throw new Error('startDate must be on or before endDate');
    const spanDays = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / dayMs) + 1;
    if (spanDays > MAX_EXPLICIT_WINDOW_DAYS) throw new Error(`startDate..endDate may span at most ${MAX_EXPLICIT_WINDOW_DAYS} days`);
    return {
      mode: 'explicit',
      lookbackDays: spanDays,
      forwardDays: 0,
      windowStartDate: startDate,
      windowEndDate: endDate,
      date,
      enddate,
      note: `startDate=${startDate}; endDate=${endDate} (explicit window, ${spanDays} days)`,
    };
  }
  const explicitLookback = query?.lookbackDays != null;
  const lookbackDays = explicitLookback
    ? Math.max(1, Math.min(parseInt(query.lookbackDays || '30', 10) || 30, 365))
    : autoLookbackDays();
  // Forward window — pulls upcoming bookings (default 0 = past-only,
  // backwards-compatible). ?forwardDays=N also fetches appointments scheduled
  // up to N days from now (e.g. dashboards that surface tomorrow's schedule).
  const explicitForward = query?.forwardDays != null;
  const forwardDays = explicitForward
    ? Math.max(0, Math.min(parseInt(query.forwardDays || '0', 10) || 0, 365))
    : 0;
  return {
    mode: 'lookback',
    lookbackDays,
    forwardDays,
    windowStartDate: new Date(nowMs - lookbackDays * dayMs).toISOString().slice(0, 10),
    windowEndDate: new Date(nowMs + forwardDays * dayMs).toISOString().slice(0, 10),
    date: nowMs - lookbackDays * dayMs,
    enddate: nowMs + forwardDays * dayMs,
    note: `lookbackDays=${lookbackDays}${explicitLookback ? '' : ' (auto-resume)'}; forwardDays=${forwardDays}`,
  };
}

export function selectStaleAppointmentRows(
  localRows: Array<{ id: string; appointmentId: string | null; startAt: string | null }>,
  seenAppointmentIds: Set<string>,
  windowStartDate: string, // 'YYYY-MM-DD'
  windowEndDate: string, // 'YYYY-MM-DD'
): string[] {
  const ids: string[] = [];
  for (const r of localRows) {
    if (!r.appointmentId || !r.startAt) continue;
    const day = r.startAt.slice(0, 10);
    if (day < windowStartDate || day > windowEndDate) continue;
    if (!seenAppointmentIds.has(r.appointmentId)) ids.push(r.id);
  }
  return ids;
}

/**
 * An `appointmentId` is unique to one real YOT appointment, but rows are keyed
 * `LOCATION:appointmentId`. If the same appointment is ever cached under more
 * than one location, return the row ids to delete — every copy except the best
 * one per appointment. "Best" = real status over a blank one, then freshest
 * `syncedAt`, then a stable id tiebreak. A safety net alongside the prune for
 * any appointment returned under two locations within a single run.
 */
export function selectDuplicateAppointmentRows(
  rows: Array<{ id: string; appointmentId: string | null; statusDescription: string | null; syncedAt: string | null }>,
): string[] {
  const byAppt = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!r.appointmentId) continue;
    const list = byAppt.get(r.appointmentId);
    if (list) list.push(r);
    else byAppt.set(r.appointmentId, [r]);
  }
  const toDelete: string[] = [];
  for (const list of byAppt.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => {
      const aHasStatus = a.statusDescription ? 1 : 0;
      const bHasStatus = b.statusDescription ? 1 : 0;
      if (aHasStatus !== bHasStatus) return bHasStatus - aHasStatus;
      const aSync = a.syncedAt ?? '';
      const bSync = b.syncedAt ?? '';
      if (aSync !== bSync) return aSync < bSync ? 1 : -1;
      return a.id < b.id ? 1 : -1;
    });
    for (let i = 1; i < sorted.length; i++) toDelete.push(sorted[i]!.id);
  }
  return toDelete;
}

function safeJsonParseArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeJsonParse(value: string | null): unknown | null {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}


type RelationshipLinkAccumulator = { id: string; label: string; appointmentCount: number; lastAppointmentAt: string | null };

type RelationshipComputation = RelationshipSummary;

type RevenueGrain = 'day' | 'week' | 'month';
type RevenueFactRow = schema.RevenueFact & { locationName: string | null };
type PayoutFactRow = {
  date: string;
  /** Which nightly disbursement export this row came from. Provenance is the
   *  file it was read out of — there is no group column in the CSV. */
  groupId: DisbursementGroupId;
  groupLabel: string;
  locationName: string;
  staffName: string;
  staffId: string | null;
  bankToBankAmount: number | null;
  originalPayoutAmount: number | null;
  garnishmentPercent: number | null;
  garnishmentAmount: number;
  loanPaymentAmount: number;
  netPayoutAmount: number | null;
  lastUpdatedAt: string;
};

type ExportCsvRow = {
  staffId: string;
  firstName: string;
  lastName: string;
  type: 'Deposit';
  amount: number;
  transactionId: string;
  location: string;
};

type PayoutExportDiagnostics = {
  date: string;
  generatedAt: string;
  garnishmentPayoutRows?: Array<{
    staffId: string;
    firstName: string;
    lastName: string;
    type: 'GARNISHMENT';
    amount: number;
    transactionId: string;
    location: string;
    date: string;
  }>;
  loanPaymentRows?: Array<{
    staffId: string;
    date: string;
    firstName: string;
    lastName: string;
    loanAmount: number;
    totalPaid: number;
    withholding: number;
    day: string;
    transactionId: string;
  }>;
};
type PayoutLocationTotalRow = {
  date: string;
  groupId: DisbursementGroupId;
  groupLabel: string;
  locationName: string;
  branchTotal: number;
  originalPayoutTotal: number;
  garnishmentTotal: number;
  loanPaymentTotal: number;
  stylistCount: number;
  lastUpdatedAt: string | null;
};
type RevenuePeriodAccumulator = {
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  label: string;
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  appointmentCount: number;
  uniqueClientCount: number;
  salesCount: number;
  totalSales: number;
  locationIds: Set<string>;
  dayKeys: Set<string>;
  lastUpdatedAt: string | null;
};
type RevenueLocationAccumulator = {
  locationId: string;
  locationName: string | null;
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  appointmentCount: number;
  uniqueClientCount: number;
  dayKeys: Set<string>;
  lastUpdatedAt: string | null;
  // Per-location totals from the DSS Totals report. Sums are valid across any
  // window (additive). Ratio fields hold the last-seen non-null value — only
  // meaningful when the window is a single day (which is the daily-ops case).
  salesCount: number;
  cashSales: number;
  totalSales: number;
  commissionTotal: number;
  commissionNet: number;
  grossIncome: number;
  servicesPerSale: number | null;
  avgSaleValue: number | null;
  pctCostOfSale: number | null;
};
type PromotionUsageRow = schema.PromotionUsage & {
  locationName: string | null;
  promotionName: string | null;
  promotionCode: string | null;
  date: string | null;
  usageCount: number;
};
type PromotionSummaryAccumulator = {
  promotionId: string;
  promotionName: string | null;
  promotionCode: string | null;
  usageCount: number;
  locationIds: Set<string>;
  dayKeys: Set<string>;
  lastUsedAt: string | null;
};
type PromotionMatrixAccumulator = {
  rowKey: string;
  date: string;
  locationId: string;
  locationName: string | null;
  totalUsageCount: number;
  promotionCounts: Record<string, number>;
};

const REPORTS_TIME_ZONE = 'America/New_York';
const DEFAULT_REVENUE_ORGANISATION_ID = 11082;
const DEFAULT_PAYOUT_EXPORT_DIR = '/Users/hairmx/hmx-reports';

// Read per call rather than frozen at import so tests can point the reader at a
// fixture directory instead of the live payroll exports.
function payoutExportDir(): string {
  return process.env.HMX_PAYOUT_EXPORT_DIR || DEFAULT_PAYOUT_EXPORT_DIR;
}

// New-client referral aggregate is backed by a live Telerik report run (several
// seconds), so results are TTL-cached per (team, range, org). New-client counts
// settle daily, so a multi-hour TTL keeps the page snappy without going stale.
const CLIENT_NEW_REFERRAL_TTL_MS = 6 * 60 * 60 * 1000;
const CLIENT_NEW_REFERRAL_CACHE = new Map<string, { at: number; data: unknown }>();

const REFERRAL_MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
// Calendar months (YYYY-MM) overlapping [startDate, endDate], oldest → newest.
function enumerateYearMonths(startDate: string, endDate: string): string[] {
  const out: string[] = [];
  const [sy, sm] = startDate.split('-').map(Number);
  const [ey, em] = endDate.split('-').map(Number);
  let y = sy; let m = sm; let guard = 0;
  while ((y < ey || (y === ey && m <= em)) && guard < 36) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1; if (m > 12) { m = 1; y += 1; }
    guard += 1;
  }
  return out;
}
function endOfYearMonth(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${ym}-${String(last).padStart(2, '0')}`;
}
function yearMonthLabel(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return `${REFERRAL_MONTH_NAMES[m - 1]} ${y}`;
}

function mostRecentIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

function toRelationshipLinks(items: Map<string, RelationshipLinkAccumulator>) {
  return Array.from(items.values())
    .sort((a, b) => {
      if (b.appointmentCount !== a.appointmentCount) return b.appointmentCount - a.appointmentCount;
      return String(a.label || '').localeCompare(String(b.label || ''));
    })
    .slice(0, 8);
}

function asNumber(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function toDateOnlyInput(value: unknown): string | null {
  const text = cleanString(value);
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return text.slice(0, 10);
  return null;
}

function parseDateOnlyToUtc(value: string): Date {
  const [year, month, day] = value.split('-').map((part) => Number(part));
  return new Date(Date.UTC(year || 0, (month || 1) - 1, day || 1));
}

function formatUtcDateOnly(value: Date): string {
  return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(value.getUTCDate()).padStart(2, '0')}`;
}

function addDaysToDateOnly(value: string, days: number): string {
  const date = parseDateOnlyToUtc(value);
  date.setUTCDate(date.getUTCDate() + days);
  return formatUtcDateOnly(date);
}

function startOfWeekDateOnly(value: string): string {
  const date = parseDateOnlyToUtc(value);
  const dayOfWeek = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayOfWeek);
  return formatUtcDateOnly(date);
}

function endOfWeekDateOnly(value: string): string {
  return addDaysToDateOnly(startOfWeekDateOnly(value), 6);
}

function startOfMonthDateOnly(value: string): string {
  return `${value.slice(0, 7)}-01`;
}

function endOfMonthDateOnly(value: string): string {
  const date = parseDateOnlyToUtc(startOfMonthDateOnly(value));
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return formatUtcDateOnly(date);
}

function dateOnlyNow(timeZone = REPORTS_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  return `${byType.get('year')}-${byType.get('month')}-${byType.get('day')}`;
}

function toIsoDayStart(value: string): string {
  return `${value}T00:00:00.000Z`;
}

function parseRevenueGrain(value: string | undefined): RevenueGrain {
  return value === 'week' || value === 'month' ? value : 'day';
}

function periodBoundsForDate(value: string, grain: RevenueGrain): { periodKey: string; periodStart: string; periodEnd: string; label: string } {
  if (grain === 'week') {
    const periodStart = startOfWeekDateOnly(value);
    const periodEnd = endOfWeekDateOnly(value);
    return { periodKey: periodStart, periodStart, periodEnd, label: `${periodStart} → ${periodEnd}` };
  }
  if (grain === 'month') {
    const periodStart = startOfMonthDateOnly(value);
    const periodEnd = endOfMonthDateOnly(value);
    return { periodKey: periodStart.slice(0, 7), periodStart, periodEnd, label: periodStart.slice(0, 7) };
  }
  return { periodKey: value, periodStart: value, periodEnd: value, label: value };
}

function clampDays(value: number, fallback: number, max = 366): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.trunc(value), max));
}

/**
 * Compute a self-healing date range for a date-windowed sync. Queries the
 * actual cache table for MAX(date_column) per resource — that's the true
 * "data through" date, not a sync timestamp. Returns a window from that
 * date through yesterday (inclusive on both ends; re-syncing the boundary
 * day is safe due to upsert and catches partial-day gaps).
 *
 * Why not use sync_state.last_success_at? That records when a sync FINISHED,
 * not what date range the sync COVERED. A sync at 02:00 yesterday that only
 * pulled "yesterday's data" updates last_success_at to yesterday — but if
 * the prior week's syncs all failed silently, the real cache gap goes back
 * much further. Querying the data directly is the truth.
 *
 * First-run fallback (table empty) uses `fallbackDays` (default 30).
 */
function autoResumeRange(teamId: string, resource: string, fallbackDays = 30) {
  const { db } = initializeDatabase(teamId);
  const yesterday = addDaysToDateOnly(dateOnlyNow(), -1);
  const todayEnd = `${dateOnlyNow()}T23:59:59`;

  let maxDate: string | null = null;
  try {
    const stmt = (() => {
      switch (resource) {
        case 'revenue_facts':
          return sql`SELECT MAX(date) AS d FROM revenue_facts WHERE team_id = ${teamId}`;
        case 'staff_cashout_facts':
          return sql`SELECT MAX(date) AS d FROM staff_cashout_facts WHERE team_id = ${teamId}`;
        case 'promotion_usage':
          return sql`SELECT MAX(SUBSTR(used_at, 1, 10)) AS d FROM promotion_usage WHERE team_id = ${teamId}`;
        case 'appointments':
          // Clamp to today's end so future bookings don't fool us into thinking we're already current
          return sql`SELECT MAX(SUBSTR(COALESCE(start_at, starts_at), 1, 10)) AS d
                     FROM appointments
                     WHERE team_id = ${teamId} AND COALESCE(start_at, starts_at) <= ${todayEnd}`;
        default:
          return null;
      }
    })();
    if (stmt) {
      const row = db.all(stmt)[0] as any;
      const candidate = row?.d ? String(row.d).slice(0, 10) : null;
      if (candidate && /^\d{4}-\d{2}-\d{2}$/.test(candidate)) maxDate = candidate;
    }
  } catch { /* fall through to first-run */ }

  if (maxDate) {
    // Already current (rare): the cache holds yesterday's data, so just re-sync yesterday as a no-op safety
    if (maxDate >= yesterday) {
      return { startDate: yesterday, endDate: yesterday, lookbackDays: 1, mode: 'current' as const };
    }
    // Resume from maxDate (re-sync the boundary day — safe due to upsert) through yesterday
    const lookbackDays = Math.min(
      Math.ceil((Date.parse(`${yesterday}T00:00:00Z`) - Date.parse(`${maxDate}T00:00:00Z`)) / 86400000) + 1,
      365
    );
    return { startDate: maxDate, endDate: yesterday, lookbackDays, mode: 'data-resume' as const };
  }

  // First run / empty table: backfill the last N days
  return {
    startDate: addDaysToDateOnly(yesterday, -(fallbackDays - 1)),
    endDate: yesterday,
    lookbackDays: fallbackDays,
    mode: 'first-run' as const,
  };
}

function resolveRevenueDateRange(rows: RevenueFactRow[], requestedStart: string | null, requestedEnd: string | null) {
  const dates = rows.map((row) => row.date).filter(Boolean).sort();
  const minDate = dates[0] || null;
  const maxDate = dates[dates.length - 1] || null;
  if (!minDate || !maxDate) {
    return { minDate, maxDate, startDate: requestedStart, endDate: requestedEnd };
  }

  let startDate = requestedStart;
  let endDate = requestedEnd;
  const defaultEndDate = maxDate > addDaysToDateOnly(dateOnlyNow(), -1) ? addDaysToDateOnly(dateOnlyNow(), -1) : maxDate;
  if (!endDate) endDate = defaultEndDate;
  if (!startDate) startDate = minDate > addDaysToDateOnly(endDate, -89) ? minDate : addDaysToDateOnly(endDate, -89);
  if (startDate > endDate) {
    const tmp = startDate;
    startDate = endDate;
    endDate = tmp;
  }
  return { minDate, maxDate, startDate, endDate };
}

function listRevenueFacts(db: ReturnType<typeof initializeDatabase>['db'], teamId: string, filters: { locationId?: string | null; startDate?: string | null; endDate?: string | null } = {}): RevenueFactRow[] {
  const nameByLocationId = new Map<string, string | null>();
  const locations = db.select().from(schema.locations).where(eq(schema.locations.teamId, teamId)).all() as schema.Location[];
  for (const row of locations) nameByLocationId.set(row.id, row.name ?? null);

  let rows = db.select().from(schema.revenueFacts).where(eq(schema.revenueFacts.teamId, teamId)).all() as schema.RevenueFact[];
  if (filters.locationId) rows = rows.filter((row) => row.locationId === filters.locationId);
  if (filters.startDate) rows = rows.filter((row) => row.date >= filters.startDate!);
  if (filters.endDate) rows = rows.filter((row) => row.date <= filters.endDate!);
  return rows.map((row) => ({ ...row, locationName: nameByLocationId.get(row.locationId) ?? null }));
}

function normalizeMatchText(value: string | null | undefined): string {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[’']/g, '')
    .replace(/[^a-zA-Z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeMatchLocation(value: string | null | undefined): string {
  return normalizeMatchText(value)
    .replace(/\bmi\b|\boh\b|\bpa\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseCsvRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!;
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (char === ',' && !inQuotes) {
      cells.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current);
  return cells;
}

function parseExportCsv(text: string): ExportCsvRow[] {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length <= 1) return [];
  return lines.slice(1).map((line) => {
    const [staffId = '', firstName = '', lastName = '', type = 'Deposit', amount = '0', transactionId = '', location = ''] = parseCsvRow(line);
    return {
      staffId: String(staffId).trim(),
      firstName: String(firstName).trim(),
      lastName: String(lastName).trim(),
      type: 'Deposit' as const,
      amount: Number(String(amount).replace(/[$,]/g, '').trim() || '0') || 0,
      transactionId: String(transactionId).trim(),
      location: String(location).trim(),
    };
  }).filter((row) => row.staffId || row.transactionId || row.location);
}

function readPayoutExportForDate(date: string, group: DisbursementGroupConfig): { rows: PayoutFactRow[]; generatedAt: string | null } {
  const csvPath = path.join(payoutExportDir(), `${group.filePrefix}branch-deposits-${date}.csv`);
  const diagnosticsPath = path.join(payoutExportDir(), `${group.filePrefix}branch-deposits-${date}.diagnostics.json`);
  if (!existsSync(csvPath)) return { rows: [], generatedAt: null };

  const csvRows = parseExportCsv(readFileSync(csvPath, 'utf8'));
  const diagnostics = existsSync(diagnosticsPath)
    ? JSON.parse(readFileSync(diagnosticsPath, 'utf8')) as PayoutExportDiagnostics
    : null;
  const generatedAt = diagnostics?.generatedAt || `${date}T00:00:00.000Z`;
  // Garnishments: keyed by staffId + normalized location. The diagnostics
  // payout row's transactionId encodes the garnishment amount, while the
  // CSV row's transactionId encodes the net amount — they're deliberately
  // different transactions, so joining on transactionId always missed.
  // Sum garnishments per (staffId, location) and apply the total to the
  // first matching CSV row; subsequent rows for the same stylist/location
  // pair (rare) see 0.
  const garnishmentRows = diagnostics?.garnishmentPayoutRows || [];
  const garnishmentByKey = new Map<string, number>();
  for (const row of garnishmentRows) {
    const key = `${row.staffId}::${normalizeMatchLocation(row.location)}`;
    const prior = garnishmentByKey.get(key) || 0;
    garnishmentByKey.set(key, Number((prior + asNumber(row.amount)).toFixed(2)));
  }

  // Loan withholdings: indexed by staffId since loan rows don't carry a
  // location (they're per-stylist-per-day). The exporter only applies a
  // loan to one of the stylist's YOT rows (the first with capacity), so
  // attaching the full withholding to the first CSV row keyed by staffId
  // matches the actual deduction. Subsequent CSV rows for the same
  // stylist (split-shift across locations) get 0.
  const loanRows = diagnostics?.loanPaymentRows || [];
  const loanRemainingByStaff = new Map<string, number>();
  for (const row of loanRows) {
    const prior = loanRemainingByStaff.get(row.staffId) || 0;
    loanRemainingByStaff.set(row.staffId, Number((prior + asNumber(row.withholding)).toFixed(2)));
  }

  return {
    generatedAt,
    rows: csvRows.map((row) => {
      const key = `${row.staffId}::${normalizeMatchLocation(row.location)}`;
      const garnishmentAmount = garnishmentByKey.get(key) || 0;
      if (garnishmentAmount > 0) garnishmentByKey.set(key, 0);
      const loanPaymentAmount = row.staffId ? (loanRemainingByStaff.get(row.staffId) || 0) : 0;
      if (row.staffId && loanPaymentAmount > 0) loanRemainingByStaff.set(row.staffId, 0);
      const originalPayoutAmount = Number((row.amount + garnishmentAmount + loanPaymentAmount).toFixed(2));
      const garnishmentPercent = garnishmentAmount > 0 && originalPayoutAmount > 0
        ? Number((garnishmentAmount / originalPayoutAmount).toFixed(4))
        : null;
      return {
        date,
        groupId: group.id,
        groupLabel: group.displayLabel,
        locationName: row.location,
        staffName: [row.firstName, row.lastName].filter(Boolean).join(' ').trim(),
        staffId: row.staffId || null,
        bankToBankAmount: row.amount,
        originalPayoutAmount,
        garnishmentPercent,
        garnishmentAmount,
        loanPaymentAmount,
        netPayoutAmount: row.amount,
        lastUpdatedAt: generatedAt,
      } satisfies PayoutFactRow;
    }),
  };
}

/**
 * Pull YOT's StaffWorkSummary report for one day and replace that day's rows.
 *
 * Called from POST /staff-performance/sync rather than its own endpoint: the
 * two reports share a cadence and a grain, so piggybacking keeps the tables on
 * the same date without a second cron job.
 *
 * Never throws. The caller has usually already written staff-performance rows
 * successfully by this point, and a StaffWorkSummary outage must not turn that
 * into a failed sync — the error is recorded in sync_state and returned.
 */
async function syncStaffWorkSummaryDay(
  sqlite: ReturnType<typeof initializeDatabase>['sqlite'],
  db: ReturnType<typeof initializeDatabase>['db'],
  teamId: string,
  date: string,
  organisationId: number,
  config: YotConfig,
): Promise<{ rowsWritten: number; error?: string }> {
  try {
    const client = createReportClient(config);
    const r = reportRegistry.staffWorkSummary;
    const params = {
      startDateIso: `${date}T00:00:00`,
      endDateIso: `${date}T23:59:59`,
      organisationId,
      locationId: null,
      staffId: null,
    };
    const defs = await client.getParameters(r.reportType, r.buildParameterDiscovery(params, resolveYotKey(config, 'report')));
    const inst = await client.createInstance(r.reportType, r.buildInstanceParams(params));
    const doc = await client.createDocument(inst, r.preferredFormat);
    await client.waitForDocument(inst, doc.documentId);
    const file = await client.fetchDocument(inst, doc.documentId);
    const parsed = r.parseDocument(file.buffer, defs);

    const upsert = sqlite.prepare(
      `INSERT INTO staff_work_summary_facts (
        team_id, location_name, staff_name, date,
        sales_per_hour, avg_length_minutes, scheduled_minutes,
        work_less_breaks_minutes, days_worked, last_updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT (team_id, location_name, staff_name, date) DO UPDATE SET
        sales_per_hour = excluded.sales_per_hour,
        avg_length_minutes = excluded.avg_length_minutes,
        scheduled_minutes = excluded.scheduled_minutes,
        work_less_breaks_minutes = excluded.work_less_breaks_minutes,
        days_worked = excluded.days_worked,
        last_updated_at = excluded.last_updated_at`,
    );

    // Wipe first so a stylist removed on YOT's side doesn't linger.
    sqlite.prepare('DELETE FROM staff_work_summary_facts WHERE team_id = ? AND date = ?').run(teamId, date);
    const now = new Date().toISOString();
    let rowsWritten = 0;
    for (const row of parsed.rows) {
      if (!row.locationName || !row.staffName) continue;
      upsert.run(
        teamId, row.locationName, row.staffName, date,
        row.salesPerHour, row.avgLengthMinutes, row.scheduledMinutes,
        row.workLessBreaksMinutes, row.daysWorked, now,
      );
      rowsWritten += 1;
    }
    upsertSyncState(db, teamId, 'staff_work_summary_facts', {
      lastSyncedAt: now, lastSuccessAt: now, lastError: null, rowCount: rowsWritten,
    });
    return { rowsWritten };
  } catch (error: any) {
    const message = error?.message || String(error);
    upsertSyncState(db, teamId, 'staff_work_summary_facts', {
      lastSyncedAt: new Date().toISOString(), lastError: message,
    });
    return { rowsWritten: 0, error: message };
  }
}

/**
 * Pull YOT's StaffPopularity report for one day and replace that day's rows.
 *
 * Rides POST /staff-performance/sync like StaffWorkSummary does: same grain,
 * same cadence, and the existing jobs (today every 30 minutes, the trailing
 * week nightly) already cover the days whose bookings are still moving.
 *
 * Rows with no bookings are not stored. The report lists every staff account
 * a shop has ever had, most of them at 0 on any given day; a window's totals
 * are sums over this table, so a missing zero changes nothing.
 *
 * Never throws, for the same reason syncStaffWorkSummaryDay does not.
 */
async function syncStaffPopularityDay(
  sqlite: ReturnType<typeof initializeDatabase>['sqlite'],
  db: ReturnType<typeof initializeDatabase>['db'],
  teamId: string,
  date: string,
  organisationId: number,
  config: YotConfig,
): Promise<{ rowsWritten: number; totalBookings: number; error?: string }> {
  try {
    const client = createReportClient(config);
    const r = reportRegistry.staffPopularity;
    const params = {
      startDateIso: `${date}T00:00:00`,
      endDateIso: `${date}T00:00:00`,
      organisationId,
      locationId: null,
      franchiseId: null,
    };
    const defs = await client.getParameters(r.reportType, r.buildParameterDiscovery(params, resolveYotKey(config, 'report')));
    const inst = await client.createInstance(r.reportType, r.buildInstanceParams(params));
    const doc = await client.createDocument(inst, r.preferredFormat);
    await client.waitForDocument(inst, doc.documentId);
    const file = await client.fetchDocument(inst, doc.documentId);
    const parsed = r.parseDocument(file.buffer, defs);

    const insert = sqlite.prepare(
      `INSERT INTO staff_popularity_facts (
        team_id, location_name, staff_name, date, first_available,
        online_bookings, regular_bookings, total_bookings, last_updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT (team_id, location_name, staff_name, date) DO UPDATE SET
        first_available = excluded.first_available,
        online_bookings = staff_popularity_facts.online_bookings + excluded.online_bookings,
        regular_bookings = staff_popularity_facts.regular_bookings + excluded.regular_bookings,
        total_bookings = staff_popularity_facts.total_bookings + excluded.total_bookings,
        last_updated_at = excluded.last_updated_at`,
    );
    const now = new Date().toISOString();
    let rowsWritten = 0;
    let totalBookings = 0;
    // Wipe-then-insert in one transaction: a booking moved to another stylist
    // must leave its old row, and a reader must never see the day half-written.
    // The conflict clause adds because the report can print one person twice
    // in a shop once their name's whitespace is collapsed.
    sqlite.transaction(() => {
      sqlite.prepare('DELETE FROM staff_popularity_facts WHERE team_id = ? AND date = ?').run(teamId, date);
      for (const row of parsed.rows) {
        if (!row.onlineBookings && !row.regularBookings) continue;
        insert.run(
          teamId, row.locationName, row.staffName, date, row.firstAvailable ? 1 : 0,
          row.onlineBookings, row.regularBookings, row.onlineBookings + row.regularBookings, now,
        );
        rowsWritten += 1;
        totalBookings += row.onlineBookings + row.regularBookings;
      }
    })();
    upsertSyncState(db, teamId, 'staff_popularity_facts', {
      lastSyncedAt: now, lastSuccessAt: now, lastError: null, rowCount: rowsWritten,
    });
    return { rowsWritten, totalBookings };
  } catch (error: any) {
    const message = error?.message || String(error);
    upsertSyncState(db, teamId, 'staff_popularity_facts', {
      lastSyncedAt: new Date().toISOString(), lastError: message,
    });
    return { rowsWritten: 0, totalBookings: 0, error: message };
  }
}

export function listDisbursementGroups(): DisbursementGroupConfig[] {
  return Object.values(GROUP_CONFIGS);
}

function resolveGroupsFilter(groupId?: string | null): DisbursementGroupConfig[] {
  const all = listDisbursementGroups();
  if (!groupId) return all;
  const match = all.find((group) => group.id === groupId);
  return match ? [match] : [];
}

/**
 * Weekend combine files, indexed by the dates they cover.
 *
 * The Sunday combine job merges Saturday + Sunday into one deposit per stylist
 * and writes `<prefix>disbursements-weekend-<sat>-to-<sun>.csv`. There is no
 * matching `branch-deposits-weekend-*`, so these are download artifacts only —
 * the on-page rows still come from the two per-day exports. Both dates in a
 * range map to the same file.
 *
 * Coverage is uneven by design (corp goes back to 2026-06-13, hmx-group only to
 * 2026-07-25), so a date with no weekend file is normal, not an error.
 */
export type WeekendExportFile = { file: string; startDate: string; endDate: string };

const WEEKEND_INDEX_TTL_MS = 60 * 1000;
const WEEKEND_INDEX_CACHE = new Map<string, { at: number; byDate: Map<string, WeekendExportFile> }>();

export function weekendExportsForGroup(group: DisbursementGroupConfig): Map<string, WeekendExportFile> {
  // Keyed by directory too, so a test pointing HMX_PAYOUT_EXPORT_DIR at a
  // fixture dir can't be served the live dir's index.
  const cacheKey = `${payoutExportDir()}::${group.id}`;
  const cached = WEEKEND_INDEX_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < WEEKEND_INDEX_TTL_MS) return cached.byDate;

  const byDate = new Map<string, WeekendExportFile>();
  // Anchored on the prefix so corp's empty prefix doesn't also swallow
  // `hmxgroup-disbursements-weekend-*`.
  const pattern = new RegExp(`^${group.filePrefix}disbursements-weekend-(\\d{4}-\\d{2}-\\d{2})-to-(\\d{4}-\\d{2}-\\d{2})\\.csv$`);
  let names: string[] = [];
  try {
    names = readdirSync(payoutExportDir());
  } catch {
    names = [];
  }
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    const [, startDate, endDate] = match as unknown as [string, string, string];
    const entry: WeekendExportFile = { file: name, startDate, endDate };
    for (let cursor = startDate; cursor <= endDate; cursor = addDaysToDateOnly(cursor, 1)) {
      byDate.set(cursor, entry);
    }
  }
  WEEKEND_INDEX_CACHE.set(cacheKey, { at: Date.now(), byDate });
  return byDate;
}

function listPayoutFactsFromExports(filters: { startDate?: string | null; endDate?: string | null; locationName?: string | null; groupId?: string | null } = {}): {
  rows: PayoutFactRow[];
  lastExportedAt: string | null;
  lastExportedAtByGroup: Record<string, string | null>;
} {
  const startDate = filters.startDate ? String(filters.startDate).slice(0, 10) : null;
  const endDate = filters.endDate ? String(filters.endDate).slice(0, 10) : null;
  if (!startDate || !endDate) return { rows: [], lastExportedAt: null, lastExportedAtByGroup: {} };

  const rows: PayoutFactRow[] = [];
  let lastExportedAt: string | null = null;
  // Per-group freshness as well as the overall max: a stalled hmx-group export
  // would otherwise be masked by a fresh corp one and read as up to date.
  const lastExportedAtByGroup: Record<string, string | null> = {};
  for (const group of resolveGroupsFilter(filters.groupId)) {
    let groupLast: string | null = null;
    for (let cursor = startDate; cursor <= endDate; cursor = addDaysToDateOnly(cursor, 1)) {
      const loaded = readPayoutExportForDate(cursor, group);
      groupLast = mostRecentIso(groupLast, loaded.generatedAt);
      rows.push(...loaded.rows);
    }
    lastExportedAtByGroup[group.id] = groupLast;
    lastExportedAt = mostRecentIso(lastExportedAt, groupLast);
  }

  const filtered = filters.locationName
    ? rows.filter((row) => row.locationName === filters.locationName)
    : rows;

  filtered.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    if (a.groupId !== b.groupId) return a.groupId.localeCompare(b.groupId);
    if (a.locationName !== b.locationName) return a.locationName.localeCompare(b.locationName);
    return (b.netPayoutAmount || 0) - (a.netPayoutAmount || 0) || a.staffName.localeCompare(b.staffName);
  });

  return { rows: filtered, lastExportedAt, lastExportedAtByGroup };
}

function resolvePluginFile(startDir: string, relativePath: string): string | null {
  let cursor = startDir;
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(cursor, relativePath);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function computePayoutTotals(rows: PayoutFactRow[]) {
  let payoutTotal = 0;
  let originalPayoutTotal = 0;
  let garnishmentTotal = 0;
  let loanPaymentTotal = 0;
  let lastUpdatedAt: string | null = null;
  const dates = new Set<string>();
  const branches = new Set<string>();
  const stylists = new Set<string>();
  for (const row of rows) {
    payoutTotal += asNumber(row.netPayoutAmount);
    originalPayoutTotal += asNumber(row.originalPayoutAmount);
    garnishmentTotal += asNumber(row.garnishmentAmount);
    loanPaymentTotal += asNumber(row.loanPaymentAmount);
    if (row.date) dates.add(row.date);
    if (row.locationName) branches.add(`${row.groupId}::${row.locationName}`);
    if (row.staffName) stylists.add(`${row.date}::${row.groupId}::${row.locationName}::${row.staffName}`);
    lastUpdatedAt = mostRecentIso(lastUpdatedAt, row.lastUpdatedAt || null);
  }
  return {
    payoutTotal,
    originalPayoutTotal,
    garnishmentTotal,
    loanPaymentTotal,
    rowCount: rows.length,
    dayCount: dates.size,
    branchCount: branches.size,
    stylistCount: stylists.size,
    lastUpdatedAt,
  };
}

function buildPayoutLocationTotals(rows: PayoutFactRow[]): PayoutLocationTotalRow[] {
  const buckets = new Map<string, PayoutLocationTotalRow>();
  for (const row of rows) {
    const key = `${row.date}::${row.groupId}::${row.locationName}`;
    const bucket = buckets.get(key) || {
      date: row.date,
      groupId: row.groupId,
      groupLabel: row.groupLabel,
      locationName: row.locationName,
      branchTotal: 0,
      originalPayoutTotal: 0,
      garnishmentTotal: 0,
      loanPaymentTotal: 0,
      stylistCount: 0,
      lastUpdatedAt: null,
    };
    bucket.branchTotal += asNumber(row.netPayoutAmount);
    bucket.originalPayoutTotal += asNumber(row.originalPayoutAmount);
    bucket.garnishmentTotal += asNumber(row.garnishmentAmount);
    bucket.loanPaymentTotal += asNumber(row.loanPaymentAmount);
    bucket.stylistCount += 1;
    bucket.lastUpdatedAt = mostRecentIso(bucket.lastUpdatedAt, row.lastUpdatedAt || null);
    buckets.set(key, bucket);
  }
  return [...buckets.values()].sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    if (a.groupId !== b.groupId) return a.groupId.localeCompare(b.groupId);
    return a.locationName.localeCompare(b.locationName);
  });
}

function computeRevenueTotals(rows: RevenueFactRow[]) {
  let grossAmount = 0;
  let discountAmount = 0;
  let netAmount = 0;
  let appointmentCount = 0;
  let uniqueClientCount = 0;
  let lastUpdatedAt: string | null = null;
  const locationIds = new Set<string>();
  for (const row of rows) {
    grossAmount += asNumber(row.grossAmount);
    discountAmount += asNumber(row.discountAmount);
    netAmount += asNumber(row.netAmount);
    appointmentCount += asNumber(row.appointmentCount);
    uniqueClientCount += asNumber(row.uniqueClientCount);
    if (row.locationId) locationIds.add(row.locationId);
    lastUpdatedAt = mostRecentIso(lastUpdatedAt, row.lastUpdatedAt || null);
  }
  return {
    grossAmount,
    discountAmount,
    netAmount,
    appointmentCount,
    uniqueClientCount,
    rowCount: rows.length,
    locationCount: locationIds.size,
    lastUpdatedAt,
  };
}

function buildRevenueByPeriod(rows: RevenueFactRow[], grain: RevenueGrain) {
  const buckets = new Map<string, RevenuePeriodAccumulator>();
  for (const row of rows) {
    const bounds = periodBoundsForDate(row.date, grain);
    const bucket = buckets.get(bounds.periodKey) || {
      periodKey: bounds.periodKey,
      periodStart: bounds.periodStart,
      periodEnd: bounds.periodEnd,
      label: bounds.label,
      grossAmount: 0,
      discountAmount: 0,
      netAmount: 0,
      appointmentCount: 0,
      uniqueClientCount: 0,
      salesCount: 0,
      totalSales: 0,
      locationIds: new Set<string>(),
      dayKeys: new Set<string>(),
      lastUpdatedAt: null,
    };
    bucket.grossAmount += asNumber(row.grossAmount);
    bucket.discountAmount += asNumber(row.discountAmount);
    bucket.netAmount += asNumber(row.netAmount);
    bucket.appointmentCount += asNumber(row.appointmentCount);
    bucket.uniqueClientCount += asNumber(row.uniqueClientCount);
    bucket.salesCount += asNumber((row as any).salesCount);
    bucket.totalSales += asNumber((row as any).totalSales);
    bucket.locationIds.add(row.locationId);
    bucket.dayKeys.add(row.date);
    bucket.lastUpdatedAt = mostRecentIso(bucket.lastUpdatedAt, row.lastUpdatedAt || null);
    buckets.set(bounds.periodKey, bucket);
  }
  return Array.from(buckets.values())
    .sort((a, b) => a.periodStart === b.periodStart ? String(a.label).localeCompare(String(b.label)) : String(b.periodStart).localeCompare(String(a.periodStart)))
    .map((bucket) => ({
      periodKey: bucket.periodKey,
      periodStart: bucket.periodStart,
      periodEnd: bucket.periodEnd,
      label: bucket.label,
      grossAmount: bucket.grossAmount,
      discountAmount: bucket.discountAmount,
      netAmount: bucket.netAmount,
      appointmentCount: bucket.appointmentCount,
      uniqueClientCount: bucket.uniqueClientCount,
      salesCount: bucket.salesCount || null,
      totalSales: bucket.totalSales || null,
      locationCount: bucket.locationIds.size,
      dayCount: bucket.dayKeys.size,
      lastUpdatedAt: bucket.lastUpdatedAt,
    }));
}

function buildRevenueByLocation(rows: RevenueFactRow[]) {
  const buckets = new Map<string, RevenueLocationAccumulator>();
  for (const row of rows) {
    const key = row.locationId;
    const bucket = buckets.get(key) || {
      locationId: row.locationId,
      locationName: row.locationName ?? row.locationId,
      grossAmount: 0,
      discountAmount: 0,
      netAmount: 0,
      appointmentCount: 0,
      uniqueClientCount: 0,
      dayKeys: new Set<string>(),
      lastUpdatedAt: null,
      salesCount: 0,
      cashSales: 0,
      totalSales: 0,
      commissionTotal: 0,
      commissionNet: 0,
      grossIncome: 0,
      servicesPerSale: null,
      avgSaleValue: null,
      pctCostOfSale: null,
    };
    bucket.grossAmount += asNumber(row.grossAmount);
    bucket.discountAmount += asNumber(row.discountAmount);
    bucket.netAmount += asNumber(row.netAmount);
    bucket.appointmentCount += asNumber(row.appointmentCount);
    bucket.uniqueClientCount += asNumber(row.uniqueClientCount);
    bucket.salesCount += asNumber((row as any).salesCount);
    bucket.cashSales += asNumber((row as any).cashSales);
    bucket.totalSales += asNumber((row as any).totalSales);
    bucket.commissionTotal += asNumber((row as any).commissionTotal);
    bucket.commissionNet += asNumber((row as any).commissionNet);
    bucket.grossIncome += asNumber((row as any).grossIncome);
    if ((row as any).servicesPerSale != null) bucket.servicesPerSale = Number((row as any).servicesPerSale);
    if ((row as any).avgSaleValue != null) bucket.avgSaleValue = Number((row as any).avgSaleValue);
    if ((row as any).pctCostOfSale != null) bucket.pctCostOfSale = Number((row as any).pctCostOfSale);
    bucket.dayKeys.add(row.date);
    bucket.lastUpdatedAt = mostRecentIso(bucket.lastUpdatedAt, row.lastUpdatedAt || null);
    if (!bucket.locationName && row.locationName) bucket.locationName = row.locationName;
    buckets.set(key, bucket);
  }
  return Array.from(buckets.values())
    .sort((a, b) => {
      if (b.grossAmount !== a.grossAmount) return b.grossAmount - a.grossAmount;
      return String(a.locationName || a.locationId).localeCompare(String(b.locationName || b.locationId));
    })
    .map((bucket) => ({
      locationId: bucket.locationId,
      locationName: bucket.locationName,
      grossAmount: bucket.grossAmount,
      discountAmount: bucket.discountAmount,
      netAmount: bucket.netAmount,
      appointmentCount: bucket.appointmentCount,
      uniqueClientCount: bucket.uniqueClientCount,
      dayCount: bucket.dayKeys.size,
      lastUpdatedAt: bucket.lastUpdatedAt,
      salesCount: bucket.salesCount || null,
      cashSales: bucket.cashSales || null,
      totalSales: bucket.totalSales || null,
      commissionTotal: bucket.commissionTotal || null,
      commissionNet: bucket.commissionNet || null,
      grossIncome: bucket.grossIncome || null,
      servicesPerSale: bucket.servicesPerSale,
      avgSaleValue: bucket.avgSaleValue,
      pctCostOfSale: bucket.pctCostOfSale,
    }));
}

function buildRevenueByPeriodLocation(rows: RevenueFactRow[], grain: RevenueGrain) {
  const buckets = new Map<string, {
    periodKey: string;
    periodStart: string;
    periodEnd: string;
    label: string;
    locationId: string;
    locationName: string | null;
    grossAmount: number;
    discountAmount: number;
    netAmount: number;
    appointmentCount: number;
    uniqueClientCount: number;
    salesCount: number;
    totalSales: number;
  }>();
  for (const row of rows) {
    const bounds = periodBoundsForDate(row.date, grain);
    const key = `${bounds.periodKey}::${row.locationId}`;
    const bucket = buckets.get(key) || {
      periodKey: bounds.periodKey,
      periodStart: bounds.periodStart,
      periodEnd: bounds.periodEnd,
      label: bounds.label,
      locationId: row.locationId,
      locationName: row.locationName ?? row.locationId,
      grossAmount: 0,
      discountAmount: 0,
      netAmount: 0,
      appointmentCount: 0,
      uniqueClientCount: 0,
      salesCount: 0,
      totalSales: 0,
    };
    bucket.grossAmount += asNumber(row.grossAmount);
    bucket.discountAmount += asNumber(row.discountAmount);
    bucket.netAmount += asNumber(row.netAmount);
    bucket.appointmentCount += asNumber(row.appointmentCount);
    bucket.uniqueClientCount += asNumber(row.uniqueClientCount);
    bucket.salesCount += asNumber((row as any).salesCount);
    bucket.totalSales += asNumber((row as any).totalSales);
    if (!bucket.locationName && row.locationName) bucket.locationName = row.locationName;
    buckets.set(key, bucket);
  }
  return Array.from(buckets.values());
}

function listPromotionUsageRows(db: ReturnType<typeof initializeDatabase>['db'], teamId: string, filters: { locationId?: string | null; startDate?: string | null; endDate?: string | null } = {}): PromotionUsageRow[] {
  const locations = db.select().from(schema.locations).where(eq(schema.locations.teamId, teamId)).all() as schema.Location[];
  const promotions = db.select().from(schema.promotions).where(eq(schema.promotions.teamId, teamId)).all() as schema.Promotion[];
  const locationNameById = new Map<string, string | null>(locations.map((row) => [row.id, row.name ?? null]));
  const promotionById = new Map<string, schema.Promotion>(promotions.map((row) => [row.id, row]));

  let rows = db.select().from(schema.promotionUsage).where(eq(schema.promotionUsage.teamId, teamId)).all() as schema.PromotionUsage[];
  if (filters.locationId) rows = rows.filter((row) => row.locationId === filters.locationId);

  return rows
    .map((row) => {
      const raw = safeJsonParse(row.raw) as Record<string, unknown> | null;
      const promotion = promotionById.get(row.promotionId);
      const date = toDateOnlyInput(raw?.date || row.usedAt);
      const usageCount = Number(raw?.usageCount);
      return {
        ...row,
        locationName: row.locationId ? (locationNameById.get(row.locationId) ?? null) : null,
        promotionName: cleanString(raw?.promotionName) || promotion?.name || null,
        promotionCode: cleanString(raw?.promotionCode) || promotion?.code || null,
        date,
        usageCount: Number.isFinite(usageCount) ? usageCount : 1,
      };
    })
    .filter((row) => Boolean(row.date))
    .filter((row) => (!filters.startDate || row.date! >= filters.startDate) && (!filters.endDate || row.date! <= filters.endDate));
}

function resolvePromotionDateRange(rows: PromotionUsageRow[], requestedStart: string | null, requestedEnd: string | null) {
  const dates = rows.map((row) => row.date).filter(Boolean).sort() as string[];
  const minDate = dates[0] || null;
  const maxDate = dates[dates.length - 1] || null;
  if (!minDate || !maxDate) {
    return { minDate, maxDate, startDate: requestedStart, endDate: requestedEnd };
  }

  let startDate = requestedStart;
  let endDate = requestedEnd;
  const defaultEndDate = maxDate > addDaysToDateOnly(dateOnlyNow(), -1) ? addDaysToDateOnly(dateOnlyNow(), -1) : maxDate;
  if (!endDate) endDate = defaultEndDate;
  if (!startDate) startDate = minDate > addDaysToDateOnly(endDate, -89) ? minDate : addDaysToDateOnly(endDate, -89);
  if (startDate > endDate) {
    const tmp = startDate;
    startDate = endDate;
    endDate = tmp;
  }
  return { minDate, maxDate, startDate, endDate };
}

function computePromotionTotals(rows: PromotionUsageRow[]) {
  let usageCount = 0;
  let lastUpdatedAt: string | null = null;
  const promotionIds = new Set<string>();
  const locationIds = new Set<string>();
  const dayKeys = new Set<string>();
  for (const row of rows) {
    usageCount += row.usageCount;
    promotionIds.add(row.promotionId);
    if (row.locationId) locationIds.add(row.locationId);
    if (row.date) dayKeys.add(row.date);
    lastUpdatedAt = mostRecentIso(lastUpdatedAt, row.syncedAt || null);
  }
  return {
    usageCount,
    promotionCount: promotionIds.size,
    locationCount: locationIds.size,
    dayCount: dayKeys.size,
    rowCount: rows.length,
    lastUpdatedAt,
  };
}

function buildPromotionSummaries(rows: PromotionUsageRow[]) {
  const buckets = new Map<string, PromotionSummaryAccumulator>();
  for (const row of rows) {
    const bucket = buckets.get(row.promotionId) || {
      promotionId: row.promotionId,
      promotionName: row.promotionName,
      promotionCode: row.promotionCode,
      usageCount: 0,
      locationIds: new Set<string>(),
      dayKeys: new Set<string>(),
      lastUsedAt: null,
    };
    bucket.usageCount += row.usageCount;
    if (row.locationId) bucket.locationIds.add(row.locationId);
    if (row.date) bucket.dayKeys.add(row.date);
    if (!bucket.promotionName && row.promotionName) bucket.promotionName = row.promotionName;
    if (!bucket.promotionCode && row.promotionCode) bucket.promotionCode = row.promotionCode;
    bucket.lastUsedAt = mostRecentIso(bucket.lastUsedAt, row.usedAt || null);
    buckets.set(row.promotionId, bucket);
  }

  return Array.from(buckets.values())
    .sort((a, b) => {
      if (b.usageCount !== a.usageCount) return b.usageCount - a.usageCount;
      return String(a.promotionName || a.promotionCode || a.promotionId).localeCompare(String(b.promotionName || b.promotionCode || b.promotionId));
    })
    .map((bucket) => ({
      promotionId: bucket.promotionId,
      promotionName: bucket.promotionName,
      promotionCode: bucket.promotionCode,
      usageCount: bucket.usageCount,
      locationCount: bucket.locationIds.size,
      dayCount: bucket.dayKeys.size,
      lastUsedAt: bucket.lastUsedAt,
    }));
}

function buildPromotionMatrix(rows: PromotionUsageRow[], summaries: ReturnType<typeof buildPromotionSummaries>) {
  const matrix = new Map<string, PromotionMatrixAccumulator>();
  for (const row of rows) {
    if (!row.date || !row.locationId) continue;
    const rowKey = `${row.date}::${row.locationId}`;
    const bucket = matrix.get(rowKey) || {
      rowKey,
      date: row.date,
      locationId: row.locationId,
      locationName: row.locationName,
      totalUsageCount: 0,
      promotionCounts: {},
    };
    bucket.totalUsageCount += row.usageCount;
    bucket.promotionCounts[row.promotionId] = (bucket.promotionCounts[row.promotionId] || 0) + row.usageCount;
    matrix.set(rowKey, bucket);
  }

  return {
    matrixColumns: summaries.map((row) => ({
      promotionId: row.promotionId,
      promotionName: row.promotionName,
      promotionCode: row.promotionCode,
    })),
    matrixRows: Array.from(matrix.values()).sort((a, b) => {
      if (a.date !== b.date) return String(b.date).localeCompare(String(a.date));
      return String(a.locationName || a.locationId).localeCompare(String(b.locationName || b.locationId));
    }),
  };
}

function computeRevenueSummary(db: ReturnType<typeof initializeDatabase>['db'], sqlite: ReturnType<typeof initializeDatabase>['sqlite'], teamId: string, locationId: string | null) {
  if (!locationId) {
    return {
      available: false,
      source: 'none' as const,
      grossAmount: null,
      discountAmount: null,
      netAmount: null,
      appointmentCount: 0,
      lastUpdatedAt: null,
      note: 'Revenue needs a location-scoped local source.',
    };
  }

  const facts = db.select().from(schema.revenueFacts)
    .where(and(eq(schema.revenueFacts.teamId, teamId), eq(schema.revenueFacts.locationId, locationId))).all() as schema.RevenueFact[];
  if (facts.length) {
    let grossAmount = 0;
    let discountAmount = 0;
    let netAmount = 0;
    let appointmentCount = 0;
    let lastUpdatedAt: string | null = null;
    for (const row of facts) {
      grossAmount += row.grossAmount || 0;
      discountAmount += row.discountAmount || 0;
      netAmount += row.netAmount || 0;
      appointmentCount += row.appointmentCount || 0;
      lastUpdatedAt = mostRecentIso(lastUpdatedAt, row.lastUpdatedAt || null);
    }
    return { available: true, source: 'revenue_facts' as const, grossAmount, discountAmount, netAmount, appointmentCount, lastUpdatedAt, note: null };
  }

  // No revenue_facts for this shop: fall back to money fields on its
  // appointments, summed in SQL rather than by loading the shop's history.
  const money = appointmentMoneyTotals(sqlite, teamId, locationId);
  if (money.withAmounts) {
    return {
      available: true, source: 'appointments' as const,
      grossAmount: money.grossAmount, discountAmount: money.discountAmount, netAmount: money.netAmount,
      appointmentCount: money.withAmounts, lastUpdatedAt: money.lastUpdatedWithAmounts, note: null,
    };
  }

  return {
    available: false,
    source: 'none' as const,
    grossAmount: null,
    discountAmount: null,
    netAmount: null,
    appointmentCount: money.total,
    lastUpdatedAt: money.lastUpdatedAll,
    note: money.total ? 'Appointments are linked, but this cache does not yet include money fields for them.' : 'No local revenue rows found for this location yet.',
  };
}

function buildRelationshipSummary(db: ReturnType<typeof initializeDatabase>['db'], sqlite: ReturnType<typeof initializeDatabase>['sqlite'], teamId: string, focus: { clientId?: string | null; stylistId?: string | null; locationId?: string | null }): RelationshipComputation {
  const lookups = buildAppointmentLookups(db, teamId);
  // Only the focused rows, and only the columns the summary reads.
  const appointments = readRelationshipAppointments(sqlite, teamId, focus);

  const clients = new Map<string, RelationshipLinkAccumulator>();
  const stylists = new Map<string, RelationshipLinkAccumulator>();
  const locations = new Map<string, RelationshipLinkAccumulator>();
  let lastAppointmentAt: string | null = null;
  let recentAppointmentCount = 0;
  const recentCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();

  for (const row of appointments) {
    const startsAt = cleanString(row.startAt ?? row.startsAt);
    if (startsAt && startsAt >= recentCutoff) recentAppointmentCount++;
    lastAppointmentAt = mostRecentIso(lastAppointmentAt, startsAt);

    if (row.clientId) {
      const client = lookups.clientsById.get(row.clientId);
      const existing = clients.get(row.clientId) || { id: row.clientId, label: client?.fullName ?? client?.firstName ?? row.clientName ?? row.clientId, appointmentCount: 0, lastAppointmentAt: null };
      existing.appointmentCount += 1;
      existing.lastAppointmentAt = mostRecentIso(existing.lastAppointmentAt, startsAt);
      clients.set(row.clientId, existing);
    }

    const stylist = findAppointmentStylist(row, lookups);
    const stylistKey = stylist?.id || cleanString(row.stylistId ?? row.staffId);
    if (stylistKey) {
      const existing = stylists.get(stylistKey) || { id: stylistKey, label: stylist?.fullName ?? normalizeFullName(stylist as any) ?? row.stylistId ?? row.staffId ?? stylistKey, appointmentCount: 0, lastAppointmentAt: null };
      existing.appointmentCount += 1;
      existing.lastAppointmentAt = mostRecentIso(existing.lastAppointmentAt, startsAt);
      stylists.set(stylistKey, existing);
    }

    if (row.locationId) {
      const location = lookups.locationsById.get(row.locationId);
      const existing = locations.get(row.locationId) || { id: row.locationId, label: location?.name ?? row.locationId, appointmentCount: 0, lastAppointmentAt: null };
      existing.appointmentCount += 1;
      existing.lastAppointmentAt = mostRecentIso(existing.lastAppointmentAt, startsAt);
      locations.set(row.locationId, existing);
    }
  }

  return {
    appointmentCount: appointments.length,
    uniqueClientCount: clients.size,
    uniqueStylistCount: stylists.size,
    uniqueLocationCount: locations.size,
    lastAppointmentAt,
    recentAppointmentCount,
    clients: toRelationshipLinks(clients),
    stylists: toRelationshipLinks(stylists),
    locations: toRelationshipLinks(locations),
    revenue: focus.locationId ? computeRevenueSummary(db, sqlite, teamId, focus.locationId) : null,
  };
}

function mapClientRecord(row: schema.Client): ClientRecord {
  return {
    id: row.id,
    privateId: row.privateId ?? null,
    firstName: row.firstName ?? null,
    otherName: row.otherName ?? null,
    lastName: row.lastName ?? null,
    fullName: row.fullName ?? null,
    email: row.emailAddress ?? row.email ?? null,
    phone: row.mobilePhone ?? row.homePhone ?? row.businessPhone ?? row.phone ?? null,
    homePhone: row.homePhone ?? null,
    mobilePhone: row.mobilePhone ?? null,
    businessPhone: row.businessPhone ?? null,
    birthday: row.birthday ?? null,
    gender: row.gender ?? null,
    active: row.active ?? null,
    street: row.street ?? null,
    suburb: row.suburb ?? null,
    state: row.state ?? null,
    postcode: row.postcode ?? null,
    country: row.country ?? null,
    sourceLocationId: row.sourceLocationId ?? null,
    tags: safeJsonParseArray(row.tags),
    lastVisitAt: row.lastVisitAt ?? null,
    totalVisits: row.totalVisits ?? null,
    totalSpend: row.totalSpend ?? null,
    syncedAt: row.syncedAt,
  };
}

function mapClientDetailRecord(row: schema.Client, relationships?: RelationshipSummary | null): ClientDetailRecord {
  return {
    ...mapClientRecord(row),
    address: row.address ?? null,
    createdAtRemote: row.createdAtRemote ?? null,
    relationships: relationships ?? null,
    raw: safeJsonParse(row.raw ?? null),
  };
}

function mapLocationRecord(row: schema.Location): LocationRecord {
  return {
    id: row.id,
    name: row.name ?? null,
    emailAddress: row.emailAddress ?? null,
    businessPhone: row.businessPhone ?? null,
    mobilePhone: row.mobilePhone ?? null,
    canBookOnline: row.canBookOnline ?? null,
    active: row.active ?? null,
    street: row.street ?? null,
    suburb: row.suburb ?? null,
    state: row.state ?? null,
    postcode: row.postcode ?? null,
    country: row.country ?? null,
    franchiseId: row.franchiseId ?? null,
    franchiseName: row.franchiseName ?? null,
    syncedAt: row.syncedAt,
  };
}

function mapLocationDetailRecord(row: schema.Location, relationships?: RelationshipSummary | null): LocationDetailRecord {
  return {
    ...mapLocationRecord(row),
    relationships: relationships ?? null,
    raw: safeJsonParse(row.raw ?? null),
  };
}

function mapStylistRecord(row: schema.Stylist): StylistRecord {
  return {
    id: row.id,
    stylistId: row.privateId ?? null,
    locationId: row.locationId ?? null,
    privateId: row.privateId ?? null,
    givenName: row.givenName ?? null,
    surname: row.surname ?? null,
    fullName: row.fullName ?? null,
    initial: row.initial ?? null,
    jobTitle: row.jobTitle ?? null,
    jobDescription: row.jobDescription ?? null,
    emailAddress: row.emailAddress ?? null,
    mobilePhone: row.mobilePhone ?? null,
    active: row.active ?? null,
    sourceLocationId: row.sourceLocationId ?? null,
    serviceCategoryNames: safeJsonParseArray(row.serviceCategoryNames ?? null),
    serviceIds: safeJsonParseArray(row.serviceIds ?? null),
    serviceNames: safeJsonParseArray(row.serviceNames ?? null),
    syncedAt: row.syncedAt,
  };
}

function mapStylistDetailRecord(row: schema.Stylist, relationships?: RelationshipSummary | null): StylistDetailRecord {
  return {
    ...mapStylistRecord(row),
    relationships: relationships ?? null,
    profileRaw: safeJsonParse(row.profileRaw ?? null),
    raw: safeJsonParse(row.raw ?? null),
  };
}

function mapAppointmentRecord(row: schema.Appointment): AppointmentRecord {
  const serviceCategoryName = row.categoryName ?? null;
  return {
    id: row.id,
    appointmentId: row.appointmentId ?? null,
    internalId: row.internalId ?? null,
    locationId: row.locationId ?? null,
    locationName: null,
    clientId: row.clientId ?? null,
    clientName: row.clientName ?? null,
    clientPhone: row.clientPhone ?? null,
    staffId: row.staffId ?? null,
    stylistId: row.stylistId ?? null,
    stylistName: null,
    serviceId: row.serviceId ?? null,
    serviceName: row.serviceNameRaw ?? null,
    serviceNameRaw: row.serviceNameRaw ?? null,
    serviceCategoryName,
    startsAt: row.startAt ?? row.startsAt ?? null,
    endsAt: row.endAt ?? row.endsAt ?? null,
    durationMinutes: row.durationMinutes ?? null,
    status: row.status ?? null,
    statusCode: row.statusCode ?? null,
    statusDescription: row.statusDescription ?? null,
    categoryId: row.categoryId ?? null,
    categoryName: row.categoryName ?? null,
    descriptionText: row.descriptionText ?? null,
    clientNotes: row.clientNotes ?? null,
    total: row.total ?? null,
    createdAtRemote: row.createdAtRemote ?? null,
    updatedAtRemote: row.updatedAtRemote ?? null,
    syncedAt: row.syncedAt,
  };
}

type AppointmentLookupMaps = {
  locationsById: Map<string, Pick<schema.Location, 'id' | 'name'>>;
  stylistsByScopedPrivateId: Map<string, schema.Stylist>;
  stylistsByPrivateId: Map<string, schema.Stylist>;
  clientsById: Map<string, schema.Client>;
  servicesByScopedPrivateId: Map<string, schema.Service>;
  servicesByPrivateId: Map<string, schema.Service>;
};

function buildAppointmentLookups(db: ReturnType<typeof initializeDatabase>['db'], teamId: string): AppointmentLookupMaps {
  const locationsById = new Map<string, Pick<schema.Location, 'id' | 'name'>>();
  for (const row of db.select({ id: schema.locations.id, name: schema.locations.name })
    .from(schema.locations).where(eq(schema.locations.teamId, teamId)).all()) {
    locationsById.set(row.id, row);
  }

  const stylistsByScopedPrivateId = new Map<string, schema.Stylist>();
  const stylistsByPrivateId = new Map<string, schema.Stylist>();
  for (const row of db.select().from(schema.stylists).where(eq(schema.stylists.teamId, teamId)).all() as schema.Stylist[]) {
    const privateId = cleanString(row.privateId);
    if (!privateId) continue;
    if (row.locationId) stylistsByScopedPrivateId.set(`${row.locationId}:${privateId}`, row);
    if (!stylistsByPrivateId.has(privateId)) stylistsByPrivateId.set(privateId, row);
  }

  const clientsById = new Map<string, schema.Client>();
  for (const row of db.select().from(schema.clients).where(eq(schema.clients.teamId, teamId)).all() as schema.Client[]) {
    clientsById.set(row.id, row);
  }

  const servicesByScopedPrivateId = new Map<string, schema.Service>();
  const servicesByPrivateId = new Map<string, schema.Service>();
  for (const row of db.select().from(schema.services).where(eq(schema.services.teamId, teamId)).all() as schema.Service[]) {
    const privateId = cleanString(row.privateId);
    if (!privateId) continue;
    if (row.locationId) servicesByScopedPrivateId.set(`${row.locationId}:${privateId}`, row);
    if (!servicesByPrivateId.has(privateId)) servicesByPrivateId.set(privateId, row);
  }

  return {
    locationsById,
    stylistsByScopedPrivateId,
    stylistsByPrivateId,
    clientsById,
    servicesByScopedPrivateId,
    servicesByPrivateId,
  };
}

function findAppointmentStylist(row: Pick<schema.Appointment, 'stylistId' | 'staffId' | 'locationId'>, lookups: AppointmentLookupMaps): schema.Stylist | null {
  const privateId = cleanString(row.stylistId ?? row.staffId);
  if (!privateId) return null;
  if (row.locationId) {
    const scoped = lookups.stylistsByScopedPrivateId.get(`${row.locationId}:${privateId}`);
    if (scoped) return scoped;
  }
  return lookups.stylistsByPrivateId.get(privateId) || null;
}

function findAppointmentService(row: schema.Appointment, lookups: AppointmentLookupMaps): schema.Service | null {
  const privateId = cleanString(row.serviceId);
  if (!privateId) return null;
  if (row.locationId) {
    const scoped = lookups.servicesByScopedPrivateId.get(`${row.locationId}:${privateId}`);
    if (scoped) return scoped;
  }
  return lookups.servicesByPrivateId.get(privateId) || null;
}

/**
 * The aggregate projection: exactly the fields the dashboard's appointment
 * aggregation reads, with the same fallback semantics as the full mapper.
 *
 * locationName, stylistName and serviceCategoryName still resolve through the
 * lookup maps, because the aggregation groups on them. clientName/clientPhone
 * do not, which is why the aggregate path skips loading clients entirely —
 * that join was an `IN (...)` over a 185K-row table on every page.
 */
function mapAppointmentAggregateRecord(row: schema.Appointment, lookups: AppointmentLookupMaps) {
  const location = row.locationId ? lookups.locationsById.get(row.locationId) : null;
  const stylist = findAppointmentStylist(row, lookups);
  const service = findAppointmentService(row, lookups);
  return {
    id: row.id,
    locationId: row.locationId ?? null,
    locationName: location?.name ?? null,
    clientId: row.clientId ?? null,
    staffId: row.staffId ?? null,
    stylistId: row.stylistId ?? null,
    stylistName: stylist?.fullName ?? normalizeFullName(stylist as any) ?? null,
    serviceName: service?.name ?? row.serviceNameRaw ?? null,
    serviceCategoryName: service?.categoryName ?? row.categoryName ?? null,
    startsAt: row.startAt ?? row.startsAt ?? null,
    status: row.status ?? null,
    statusCode: row.statusCode ?? null,
    statusDescription: row.statusDescription ?? null,
    updatedAtRemote: row.updatedAtRemote ?? null,
    syncedAt: row.syncedAt,
  };
}

function mapAppointmentRecordWithLookups(row: schema.Appointment, lookups: AppointmentLookupMaps): AppointmentRecord {
  const base = mapAppointmentRecord(row);
  const location = row.locationId ? lookups.locationsById.get(row.locationId) : null;
  const stylist = findAppointmentStylist(row, lookups);
  const client = row.clientId ? lookups.clientsById.get(row.clientId) : null;
  const service = findAppointmentService(row, lookups);
  return {
    ...base,
    locationName: location?.name ?? null,
    clientName: base.clientName || client?.fullName || null,
    clientPhone: base.clientPhone || client?.mobilePhone || client?.phone || client?.homePhone || client?.businessPhone || null,
    stylistName: stylist?.fullName ?? normalizeFullName(stylist as any) ?? null,
    serviceName: service?.name ?? base.serviceNameRaw ?? null,
    serviceCategoryName: service?.categoryName ?? base.serviceCategoryName,
  };
}

function mapAppointmentDetailRecord(row: schema.Appointment, lookups: AppointmentLookupMaps): AppointmentDetailRecord {
  const base = mapAppointmentRecordWithLookups(row, lookups);
  return {
    ...base,
    serviceNameNorm: row.serviceNameNorm ?? null,
    descriptionHtml: row.descriptionHtml ?? null,
    referrer: row.referrer ?? null,
    promotionCode: row.promotionCode ?? null,
    arrivalNote: row.arrivalNote ?? null,
    reminderSent: row.reminderSent ?? null,
    cancelledFlag: row.cancelledFlag ?? null,
    onlineBooking: row.onlineBooking ?? null,
    newClient: row.newClient ?? null,
    isClass: row.isClass ?? null,
    processingLength: row.processingLength ?? null,
    grossAmount: row.grossAmount ?? null,
    discountAmount: row.discountAmount ?? null,
    netAmount: row.netAmount ?? null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    raw: safeJsonParse(row.raw ?? null),
  };
}

function mapSyncRun(row: schema.SyncRun): SyncRunRecord {
  return {
    id: row.id,
    resource: row.resource,
    status: row.status,
    startedAt: row.startedAt,
    completedAt: row.completedAt ?? null,
    rowsSeen: row.rowsSeen ?? null,
    rowsWritten: row.rowsWritten ?? null,
    pageCount: row.pageCount ?? null,
    notes: row.notes ?? null,
    error: row.error ?? null,
  };
}

function mapServiceRecord(row: schema.Service): ServiceRecord {
  return {
    id: row.id,
    serviceId: row.privateId ?? (row.id.includes(':') ? row.id.split(':').slice(1).join(':') : row.id),
    locationId: row.locationId ?? null,
    name: row.name ?? null,
    categoryId: row.categoryId ?? null,
    categoryName: row.categoryName ?? null,
    durationMinutes: row.durationMinutes ?? null,
    lengthDisplay: row.lengthDisplay ?? null,
    price: row.price ?? null,
    priceDisplay: row.priceDisplay ?? null,
    active: row.active ?? null,
    staffPriceCount: row.staffPriceCount ?? null,
    syncedAt: row.syncedAt,
  };
}

function mapServiceDetailRecord(row: schema.Service): ServiceDetailRecord {
  return {
    ...mapServiceRecord(row),
    localId: row.id,
    description: row.description ?? null,
    staffPriceOverrides: safeJsonParse(row.staffPriceOverrides ?? null),
    raw: safeJsonParse(row.raw ?? null),
  };
}

function parseDurationMinutes(value: unknown): number | null {
  const text = cleanString(value);
  if (!text) return null;
  let total = 0;
  const hourMatch = text.match(/(\d+)\s*hr/i);
  const minuteMatch = text.match(/(\d+)\s*min/i);
  if (hourMatch) total += Number(hourMatch[1]) * 60;
  if (minuteMatch) total += Number(minuteMatch[1]);
  return total > 0 ? total : null;
}

function normalizeNameForLookup(value: unknown): string | null {
  const text = cleanString(value);
  return text ? text.replace(/\s+/g, ' ').trim().toLowerCase() : null;
}

function stripHtml(value: unknown): string | null {
  const text = cleanString(value);
  if (!text) return null;
  const plain = text.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
  return plain || null;
}

function localIsoFromParts(item: Record<string, any>, hourKey: 'startHour' | 'endHour', minuteKey: 'startMinute' | 'endMinute'): string | null {
  const year = Number(item?.year);
  const month = Number(item?.month);
  const day = Number(item?.day);
  const hour = Number(item?.[hourKey]);
  const minute = Number(item?.[minuteKey]);
  if (![year, month, day, hour, minute].every((n) => Number.isFinite(n))) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
}

function computeDurationMinutes(item: Record<string, any>): number | null {
  const startHour = Number(item?.startHour);
  const startMinute = Number(item?.startMinute);
  const endHour = Number(item?.endHour);
  const endMinute = Number(item?.endMinute);
  if (![startHour, startMinute, endHour, endMinute].every((n) => Number.isFinite(n))) return null;
  return (endHour * 60 + endMinute) - (startHour * 60 + startMinute);
}

function collectStylistProfileDetails(profile: Record<string, any> | null): { categoryNames: string[]; serviceIds: string[]; serviceNames: string[] } {
  const categoryNames = new Set<string>();
  const serviceIds = new Set<string>();
  const serviceNames = new Set<string>();
  const categories = Array.isArray(profile?.serviceCategories) ? profile.serviceCategories : [];
  for (const category of categories) {
    const categoryName = cleanString(category?.categoryName ?? category?.category);
    if (categoryName) categoryNames.add(categoryName);
    const services = Array.isArray(category?.services) ? category.services : [];
    for (const service of services) {
      const serviceId = cleanString(service?.serviceId);
      const serviceName = cleanString(service?.serviceName ?? service?.name);
      if (serviceId) serviceIds.add(serviceId);
      if (serviceName) serviceNames.add(serviceName);
    }
  }
  return {
    categoryNames: Array.from(categoryNames),
    serviceIds: Array.from(serviceIds),
    serviceNames: Array.from(serviceNames),
  };
}

function parseBooleanFilter(value: string | undefined): boolean | null {
  if (value == null || value === '') return null;
  const normalized = String(value).toLowerCase();
  if (['1', 'true', 'yes', 'active'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'inactive'].includes(normalized)) return false;
  return null;
}

const NUMERIC_SORT_FIELDS = new Set(['totalVisits', 'totalSpend']);
const DATE_SORT_FIELDS = new Set(['lastVisitAt', 'syncedAt', 'createdAtRemote']);
const STRING_SORT_FIELDS = new Set(['fullName', 'firstName', 'lastName']);

function parseSort(query: Record<string, string | undefined>): { field: string; direction: 'asc' | 'desc' } {
  const allowed = new Set<string>([
    ...STRING_SORT_FIELDS,
    ...DATE_SORT_FIELDS,
    ...NUMERIC_SORT_FIELDS,
  ]);
  const field = allowed.has(String(query.sort || '')) ? String(query.sort) : 'syncedAt';
  const direction = String(query.direction || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  return { field, direction };
}

function upsertSyncState(db: ReturnType<typeof initializeDatabase>['db'], teamId: string, resource: string, values: { lastSyncedAt?: string | null; lastSuccessAt?: string | null; lastError?: string | null; rowCount?: number | null }) {
  db.run(sql`INSERT INTO sync_state (team_id, resource, last_synced_at, last_success_at, last_error, row_count)
             VALUES (${teamId}, ${resource}, ${values.lastSyncedAt ?? null}, ${values.lastSuccessAt ?? null}, ${values.lastError ?? null}, ${values.rowCount ?? null})
             ON CONFLICT(team_id, resource) DO UPDATE SET
               last_synced_at = ${values.lastSyncedAt ?? null},
               last_success_at = COALESCE(${values.lastSuccessAt ?? null}, last_success_at),
               last_error = ${values.lastError ?? null},
               row_count = COALESCE(${values.rowCount ?? null}, row_count)`);
}

// ─── Monthly Revenue Summary sync ──────────────────────────────────────
// One DailySalesSummaryTotals run for one calendar month, stored as that
// month's rows in monthly_revenue_summary_facts (see ./monthly-revenue).
// The month in progress is asked for up to today, so its row is a month to
// date; a month in the future is refused rather than stored as zeros.
//
// EndDate goes out at midnight of the last day. This report counts that whole
// day (a 31-day month for one shop came to exactly the sum of its 31 daily
// rows), unlike StaffPopularity, where a time of day spills over.
const MONTHLY_REVENUE_REFRESH_MS = 6 * 60 * 60 * 1000;

export type MonthlyRevenueSyncResult = {
  yearMonth: string; startDate: string; endDate: string; rowsWritten: number;
  unmatchedLocations: number; startedAt: string; completedAt: string;
};

export async function syncMonthlyRevenueMonth(
  teamId: string,
  config: YotConfig,
  yearMonth: string,
  organisationId: number = DEFAULT_REVENUE_ORGANISATION_ID,
): Promise<MonthlyRevenueSyncResult> {
  const { lastDayOfYearMonth, monthRowsForStorage, replaceMonthlyRevenueMonth } = await import('./monthly-revenue');
  const today = dateOnlyNow();
  const startDate = `${yearMonth}-01`;
  if (startDate > today) throw new Error(`${yearMonth} has not started yet`);
  const monthEnd = lastDayOfYearMonth(yearMonth);
  const endDate = monthEnd > today ? today : monthEnd;
  const startedAt = new Date().toISOString();

  const params = {
    startDateIso: `${startDate}T00:00:00`, endDateIso: `${endDate}T00:00:00`,
    organisationId, locationId: null, staffId: null, dayOfWeek: null,
  };
  const client = createReportClient(config);
  const r = reportRegistry.dailySalesSummaryTotals;
  const defs = await client.getParameters(r.reportType, r.buildParameterDiscovery(params, resolveYotKey(config, 'report')));
  const inst = await client.createInstance(r.reportType, r.buildInstanceParams(params));
  const doc = await client.createDocument(inst, r.preferredFormat);
  await client.waitForDocument(inst, doc.documentId);
  const file = await client.fetchDocument(inst, doc.documentId);
  const parsed = r.parseDocument(file.buffer, defs);

  const { db, sqlite } = initializeDatabase(teamId);
  const locations = db.select().from(schema.locations).where(eq(schema.locations.teamId, teamId)).all() as schema.Location[];
  const byName = new Map<string, schema.Location[]>();
  for (const loc of locations) {
    const key = normalizeNameForLookup(canonicalLocationName(loc.name));
    if (!key) continue;
    byName.set(key, [...(byName.get(key) || []), loc]);
  }
  let unmatchedLocations = 0;
  const resolveId = (name: string): string | null => {
    const matches = byName.get(normalizeNameForLookup(name) || '') || [];
    // Two location rows under one name (YOT keeps a retired id beside the
    // live one for a couple of shops): the exact spelling wins, else none.
    const hit = matches.length === 1 ? matches[0] : matches.find((l) => cleanString(l.name) === cleanString(name));
    if (!hit) unmatchedLocations += 1;
    return hit?.id ?? null;
  };
  const rows = monthRowsForStorage(parsed.rows, yearMonth, canonicalLocationName, resolveId);
  const rowsWritten = replaceMonthlyRevenueMonth(sqlite, teamId, yearMonth, endDate, rows, startedAt);
  return { yearMonth, startDate, endDate, rowsWritten, unmatchedLocations, startedAt, completedAt: new Date().toISOString() };
}

// Which months the half-hourly monthly-performance job should also refresh
// in the revenue summary: the month in progress when its rows are missing or
// older than six hours (the report takes about a minute, so not every tick),
// and the month before when it was last stored as a month to date — the job
// only ever names the current month, so without this a month would stay
// frozen at whatever day it was last synced on.
export function monthlyRevenueMonthsDue(
  sqlite: any,
  teamId: string,
  yearMonth: string,
  nowMs: number,
  lastDayOf: (yearMonth: string) => string,
  previousOf: (yearMonth: string) => string,
): string[] {
  const state = (ym: string) => sqlite.prepare(
    `SELECT MIN(through_date) AS throughDate, MAX(last_updated_at) AS lastUpdatedAt, COUNT(*) AS n
     FROM monthly_revenue_summary_facts WHERE team_id = ? AND year_month = ?`,
  ).get(teamId, ym) as { throughDate: string | null; lastUpdatedAt: string | null; n: number };
  const due: string[] = [];
  const previous = previousOf(yearMonth);
  const prev = state(previous);
  if (prev.n > 0 && prev.throughDate != null && prev.throughDate < lastDayOf(previous)) due.push(previous);
  const cur = state(yearMonth);
  const age = cur.lastUpdatedAt ? nowMs - Date.parse(cur.lastUpdatedAt) : Infinity;
  if (cur.n === 0 || !(age < MONTHLY_REVENUE_REFRESH_MS)) due.push(yearMonth);
  return due;
}

export async function handleRequest(req: PluginRequest, _ctx: KitchenPluginContext): Promise<PluginResponse> {
  const teamId = getTeamId(req);

  if (req.path === '/ping' && req.method === 'GET') {
    const config = readYotConfig(teamId);
    if (!config) return { status: 200, data: { ok: true, yotConfigured: false } };
    const result = await ping(config);
    return { status: 200, data: { ok: true, yotConfigured: true, yot: result } };
  }

  // Non-secret YOT key-slot diagnostic (ticket 0496: per-tool keys before the
  // 2027-03-01 business-key cutoff). Reports which slot each request family
  // uses and whether each slot is configured — never any key material.
  if (req.path === '/keys/health' && req.method === 'GET') {
    try {
      return { status: 200, data: describeYotKeys(readRawYotConfig(teamId)) };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', 'Failed to read YOT key configuration');
    }
  }

  if (req.path === '/health' && req.method === 'GET') {
    const config = readYotConfig(teamId);
    const { db, sqlite } = initializeDatabase(teamId);
    // Graceful count helper: if a table doesn't exist yet (e.g. a new
    // resource whose migration hasn't run in this DB), return 0 instead of
    // crashing /health.
    const safeCount = (table: string): number => {
      try {
        const row: any = sqlite.prepare(`SELECT COUNT(*) AS c FROM "${table}" WHERE team_id = ?`).get(teamId);
        return Number(row?.c || 0);
      } catch {
        return 0;
      }
    };
    const syncRows = (() => {
      try { return db.select().from(schema.syncState).where(eq(schema.syncState.teamId, teamId)).all(); }
      catch { return []; }
    })();
    const counts = {
      clients: safeCount('clients'),
      locations: safeCount('locations'),
      stylists: safeCount('stylists'),
      appointments: safeCount('appointments'),
      services: safeCount('services'),
      promotions: safeCount('promotions'),
      promotion_usage: safeCount('promotion_usage'),
      revenue_facts: (() => {
        // revenue_facts is keyed on team_id as well but doesn't scope by ID;
        // reuse the helper for consistency.
        return safeCount('revenue_facts');
      })(),
    };
    // Migration status: read __yot_migrations and report the highest applied
    // filename (which is also our schema version marker since filenames are
    // numerically prefixed: 0001_, 0002_, 0003_...).
    let migrations: { version: string | null; applied: string[] } = { version: null, applied: [] };
    try {
      const rows: any[] = sqlite.prepare('SELECT name FROM __yot_migrations ORDER BY name ASC').all();
      const applied = rows.map((r) => r.name as string);
      migrations = { version: applied[applied.length - 1] || null, applied };
    } catch {
      migrations = { version: null, applied: [] };
    }
    // Per-resource last_success_at for dashboard freshness checks.
    const lastSuccessByResource: Record<string, string | null> = {};
    for (const resource of schema.SYNC_RESOURCES) {
      const row = syncRows.find((r: schema.SyncRun | any) => r.resource === resource);
      lastSuccessByResource[resource] = row?.lastSuccessAt ?? null;
    }
    return {
      status: 200,
      data: {
        ok: true,
        teamId,
        yotConfigured: Boolean(config),
        dbMode: `yot-${teamId}.db`,
        migrations,
        counts,
        lastSuccessByResource,
        syncState: syncRows,
      },
    };
  }

  if (req.path === '/config' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const rows = db.select().from(schema.pluginConfig).where(eq(schema.pluginConfig.teamId, teamId)).all();
      const config: Record<string, unknown> = {};
      for (const row of rows) {
        try { config[row.key] = JSON.parse(row.value); } catch { config[row.key] = row.value; }
      }
      return { status: 200, data: { config } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read config');
    }
  }

  if (req.path === '/config' && req.method === 'POST') {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const { db } = initializeDatabase(teamId);
      const now = new Date().toISOString();
      for (const [key, value] of Object.entries(body)) {
        const valueStr = typeof value === 'string' ? value : JSON.stringify(value);
        const existing = db.select().from(schema.pluginConfig)
          .where(and(eq(schema.pluginConfig.teamId, teamId), eq(schema.pluginConfig.key, key))).all();
        if (existing.length) {
          db.update(schema.pluginConfig).set({ value: valueStr, updatedAt: now })
            .where(and(eq(schema.pluginConfig.teamId, teamId), eq(schema.pluginConfig.key, key))).run();
        } else {
          db.insert(schema.pluginConfig).values({ teamId, key, value: valueStr, updatedAt: now }).run();
        }
      }
      return { status: 200, data: { ok: true, keys: Object.keys(body) } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to save config');
    }
  }

  if (req.path === '/business' && req.method === 'GET') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    try {
      const data = await fetchBusiness(config);
      return { status: 200, data };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || String(error));
    }
  }

  if (req.path === '/revenue' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const grain = parseRevenueGrain(req.query.grain);
      const locationId = cleanString(req.query.locationId || req.query.location);
      const allRows = listRevenueFacts(db, teamId, { locationId });
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end);
      const range = resolveRevenueDateRange(allRows, requestedStart, requestedEnd);
      const rows = allRows.filter((row) => (!range.startDate || row.date >= range.startDate) && (!range.endDate || row.date <= range.endDate));
      return {
        status: 200,
        data: {
          grain,
          locationId,
          startDate: range.startDate,
          endDate: range.endDate,
          availableRange: {
            minDate: range.minDate,
            maxDate: range.maxDate,
          },
          totals: computeRevenueTotals(rows),
          byPeriod: buildRevenueByPeriod(rows, grain),
          byLocation: buildRevenueByLocation(rows),
          byPeriodLocation: buildRevenueByPeriodLocation(rows, grain),
        },
      };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read revenue facts');
    }
  }

  if (req.path === '/revenue/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    try {
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end);
      const explicitDays = req.query.days != null;
      const noExplicit = !requestedStart && !requestedEnd && !explicitDays;
      let startDate: string;
      let endDate: string;
      if (noExplicit) {
        const auto = autoResumeRange(teamId, 'revenue_facts');
        startDate = auto.startDate;
        endDate = auto.endDate;
      } else {
        const days = clampDays(parseInt(req.query.days || '1', 10), 1);
        const includeToday = parseBooleanFilter(req.query.includeToday) === true;
        const anchorEnd = includeToday ? dateOnlyNow() : addDaysToDateOnly(dateOnlyNow(), -1);
        endDate = requestedEnd || anchorEnd;
        startDate = requestedStart || addDaysToDateOnly(endDate, -(days - 1));
      }
      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');
      const locationIdText = cleanString(req.query.locationId || req.query.location);
      const staffIdText = cleanString(req.query.staffId || req.query.staff);
      const dayOfWeekText = cleanString(req.query.dayOfWeek);
      const locationId = locationIdText ? Number(locationIdText) : null;
      const staffId = staffIdText ? Number(staffIdText) : null;
      const dayOfWeek = dayOfWeekText ? Number(dayOfWeekText) : null;
      if (locationIdText && !Number.isFinite(locationId)) return apiError(400, 'BAD_REQUEST', 'locationId must be numeric');
      if (staffIdText && !Number.isFinite(staffId)) return apiError(400, 'BAD_REQUEST', 'staffId must be numeric');
      if (dayOfWeekText && !Number.isFinite(dayOfWeek)) return apiError(400, 'BAD_REQUEST', 'dayOfWeek must be numeric');

      const result = await syncRevenueFactsRangeFromDailyRevenueSummary({
        teamId,
        startDateIso: toIsoDayStart(startDate),
        endDateIso: toIsoDayStart(endDate),
        organisationId,
        locationId,
        staffId,
        dayOfWeek,
      });
      return { status: 200, data: { ok: true, ...result } };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to sync revenue facts');
    }
  }

  // ─── Monthly Performance Summary ────────────────────────────────────────
  // GET /monthly-performance?yearMonth=YYYY-MM (default = current month, UTC)
  // → returns { yearMonth, locations: [...], totals: {...} } from cache.
  if (req.path === '/monthly-performance' && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const yearMonth = cleanString(req.query.yearMonth || req.query.month) || new Date().toISOString().slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(yearMonth)) return apiError(400, 'BAD_REQUEST', 'yearMonth must be YYYY-MM');
      const locations = db.select().from(schema.locations).where(eq(schema.locations.teamId, teamId)).all() as schema.Location[];
      const nameById = new Map<string, string | null>(locations.map((l) => [l.id, l.name ?? null]));
      type MpsRow = {
        locationId: string;
        yearMonth: string;
        appointments: number | null;
        cancelled: number | null;
        noShows: number | null;
        onlineBookings: number | null;
        newClients: number | null;
        totalClients: number | null;
        clientCount: number | null;
        salesCount: number | null;
        salesPerDay: number | null;
        voucherCount: number | null;
        productSales: number | null;
        serviceSales: number | null;
        totalSales: number | null;
        yoyAmount: number | null;
        yoyPct: number | null;
        lastUpdatedAt: string | null;
      };
      const rows = sqlite.prepare(
        `SELECT location_id AS locationId, year_month AS yearMonth,
          appointments, cancelled, no_shows AS noShows, online_bookings AS onlineBookings,
          new_clients AS newClients, total_clients AS totalClients, client_count AS clientCount,
          sales_count AS salesCount, sales_per_day AS salesPerDay, voucher_count AS voucherCount,
          product_sales AS productSales, service_sales AS serviceSales, total_sales AS totalSales,
          yoy_amount AS yoyAmount, yoy_pct AS yoyPct, last_updated_at AS lastUpdatedAt
         FROM monthly_performance_facts WHERE team_id = ? AND year_month = ?
         ORDER BY total_sales DESC`,
      ).all(teamId, yearMonth) as MpsRow[];
      const enriched = rows.map((r) => ({ ...r, locationName: nameById.get(r.locationId) ?? null }));
      const lastUpdatedAt = enriched.reduce<string | null>((acc, r) => mostRecentIso(acc, r.lastUpdatedAt || null), null);
      return { status: 200, data: { ok: true, yearMonth, locationCount: enriched.length, lastUpdatedAt, locations: enriched } };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to read monthly performance facts');
    }
  }

  // POST /monthly-performance/sync?yearMonth=YYYY-MM
  // Pulls the YOT MonthlyPerformanceSummary report for the given month and
  // upserts per-location facts. Sync is per-location-resolved by name.
  if (req.path === '/monthly-performance/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    try {
      const yearMonth = cleanString(req.query.yearMonth || req.query.month) || new Date().toISOString().slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(yearMonth)) return apiError(400, 'BAD_REQUEST', 'yearMonth must be YYYY-MM');
      const [yearStr, monthStr] = yearMonth.split('-');
      const year = Number(yearStr); const month = Number(monthStr);
      const startDate = `${yearMonth}-01`;
      const endDate = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');

      const params = {
        startDateIso: `${startDate}T00:00:00`,
        endDateIso: `${endDate}T00:00:00`,
        organisationId,
        locationId: null,
        staffId: null,
      };
      const client = createReportClient(config);
      const r = reportRegistry.monthlyPerformanceSummary;
      const defs = await client.getParameters(r.reportType, r.buildParameterDiscovery(params, resolveYotKey(config, 'report')));
      const inst = await client.createInstance(r.reportType, r.buildInstanceParams(params));
      const doc = await client.createDocument(inst, r.preferredFormat);
      await client.waitForDocument(inst, doc.documentId);
      const file = await client.fetchDocument(inst, doc.documentId);
      const parsed = r.parseDocument(file.buffer, defs);

      const { db, sqlite } = initializeDatabase(teamId);
      const locations = db.select().from(schema.locations).where(eq(schema.locations.teamId, teamId)).all() as schema.Location[];
      const lookup = new Map<string, schema.Location[]>();
      for (const loc of locations) {
        const key = normalizeNameForLookup(loc.name);
        if (!key) continue;
        const bucket = lookup.get(key) || [];
        bucket.push(loc); lookup.set(key, bucket);
      }
      function resolveLocationId(name: string): string | null {
        const key = normalizeNameForLookup(name);
        if (!key) return null;
        const matches = lookup.get(key) || [];
        if (matches.length === 1) return matches[0]!.id;
        return matches.find((l) => cleanString(l.name) === cleanString(name))?.id || null;
      }

      const upsert = sqlite.prepare(
        `INSERT INTO monthly_performance_facts (
          team_id, location_id, year_month,
          appointments, cancelled, no_shows, online_bookings, new_clients, total_clients,
          sales_count, sales_per_day, voucher_count,
          product_sales, service_sales, total_sales,
          yoy_amount, yoy_pct, last_updated_at, client_count
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT (team_id, location_id, year_month) DO UPDATE SET
          appointments = excluded.appointments,
          cancelled = excluded.cancelled,
          no_shows = excluded.no_shows,
          online_bookings = excluded.online_bookings,
          new_clients = excluded.new_clients,
          total_clients = excluded.total_clients,
          client_count = excluded.client_count,
          sales_count = excluded.sales_count,
          sales_per_day = excluded.sales_per_day,
          voucher_count = excluded.voucher_count,
          product_sales = excluded.product_sales,
          service_sales = excluded.service_sales,
          total_sales = excluded.total_sales,
          yoy_amount = excluded.yoy_amount,
          yoy_pct = excluded.yoy_pct,
          last_updated_at = excluded.last_updated_at`,
      );

      const startedAt = new Date().toISOString();
      let rowsWritten = 0; let unmatched = 0;
      for (const row of parsed.rows) {
        if (row.rowKind !== 'monthDetail' || !row.locationName) continue;
        const locationId = resolveLocationId(row.locationName);
        if (!locationId) { unmatched += 1; continue; }
        upsert.run(
          teamId, locationId, yearMonth,
          row.appointments, row.cancelled, row.noShows, row.onlineBookings, row.newClients, row.totalClients,
          row.salesCount, row.salesPerDay, row.voucherCount,
          row.productSales, row.serviceSales, row.totalSales,
          row.yoyAmount, row.yoyPct, startedAt, row.clientCount,
        );
        rowsWritten += 1;
      }
      // The Monthly Revenue Summary rides on this job's schedule (non-fatal,
      // and throttled — see monthlyRevenueMonthsDue). ?revenue=0 skips it.
      const revenueSummary: { synced: MonthlyRevenueSyncResult[]; error: string | null } = { synced: [], error: null };
      if (cleanString(req.query.revenue) !== '0') {
        try {
          const { lastDayOfYearMonth, shiftYearMonth } = await import('./monthly-revenue');
          const due = monthlyRevenueMonthsDue(sqlite, teamId, yearMonth, Date.now(), lastDayOfYearMonth, (ym) => shiftYearMonth(ym, -1));
          for (const month of due) revenueSummary.synced.push(await syncMonthlyRevenueMonth(teamId, config, month, organisationId));
        } catch (error: any) {
          revenueSummary.error = error?.message || 'Failed to sync monthly revenue summary';
        }
      }
      return { status: 200, data: { ok: true, yearMonth, startDate, endDate, rowsWritten, unmatched, locationCount: parsed.locations.length, startedAt, completedAt: new Date().toISOString(), revenueSummary } };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to sync monthly performance');
    }
  }

  // ─── Monthly Revenue Summary (DailySalesSummaryTotals, by month) ───────
  // GET /monthly-revenue?startMonth=YYYY-MM&endMonth=YYYY-MM
  // One row per (location, month) from monthly_revenue_summary_facts, with
  // total credit cards and sales per hour attached. Defaults to the thirteen
  // months ending with the current one. Never calls YOT.
  if (req.path === '/monthly-revenue' && req.method === 'GET') {
    try {
      const { isYearMonth, readMonthlyRevenue, shiftYearMonth, yearMonthsBetween } = await import('./monthly-revenue');
      const currentMonth = dateOnlyNow().slice(0, 7);
      const endRaw = cleanString(req.query.endMonth);
      const startRaw = cleanString(req.query.startMonth);
      if (endRaw && !isYearMonth(endRaw)) return apiError(400, 'BAD_REQUEST', 'endMonth must be YYYY-MM');
      if (startRaw && !isYearMonth(startRaw)) return apiError(400, 'BAD_REQUEST', 'startMonth must be YYYY-MM');
      const endMonth = endRaw || currentMonth;
      let startMonth = startRaw || shiftYearMonth(endMonth, -12);
      if (startMonth > endMonth) startMonth = endMonth;
      // Five years of months is more than any page asks for.
      if (yearMonthsBetween(startMonth, endMonth).length > 60) startMonth = shiftYearMonth(endMonth, -59);
      const { sqlite } = initializeDatabase(teamId);
      const rows = readMonthlyRevenue(sqlite, teamId, startMonth, endMonth, canonicalLocationName);
      const span = sqlite.prepare(
        'SELECT MIN(year_month) AS dataFrom, MAX(year_month) AS dataTo FROM monthly_revenue_summary_facts WHERE team_id = ?',
      ).get(teamId) as { dataFrom: string | null; dataTo: string | null };
      const lastUpdatedAt = rows.reduce<string | null>((acc, r) => mostRecentIso(acc, r.lastUpdatedAt), null);
      return {
        status: 200,
        data: {
          ok: true, startMonth, endMonth, months: yearMonthsBetween(startMonth, endMonth),
          rowCount: rows.length, lastUpdatedAt, dataFrom: span?.dataFrom ?? null, dataTo: span?.dataTo ?? null, rows,
        },
      };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to read monthly revenue summary');
    }
  }

  // POST /monthly-revenue/sync?yearMonth=YYYY-MM
  //   or ?startMonth=YYYY-MM&endMonth=YYYY-MM for a backfill (one report run
  //   per month, about a minute each, at most 12 months a call).
  if (req.path === '/monthly-revenue/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    const { isYearMonth, yearMonthsBetween } = await import('./monthly-revenue');
    const currentMonth = dateOnlyNow().slice(0, 7);
    const single = cleanString(req.query.yearMonth || req.query.month);
    const startMonth = cleanString(req.query.startMonth) || single || currentMonth;
    const endMonth = cleanString(req.query.endMonth) || single || startMonth;
    if (!isYearMonth(startMonth) || !isYearMonth(endMonth)) return apiError(400, 'BAD_REQUEST', 'yearMonth, startMonth and endMonth must be YYYY-MM');
    if (startMonth > endMonth) return apiError(400, 'BAD_REQUEST', 'startMonth must not be after endMonth');
    if (endMonth > currentMonth) return apiError(400, 'BAD_REQUEST', `${endMonth} has not started yet`);
    const months = yearMonthsBetween(startMonth, endMonth);
    if (months.length > 12) return apiError(400, 'BAD_REQUEST', 'At most 12 months per call');
    const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
    if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');
    const synced: MonthlyRevenueSyncResult[] = [];
    try {
      for (const month of months) synced.push(await syncMonthlyRevenueMonth(teamId, config, month, organisationId));
      return { status: 200, data: { ok: true, months: synced } };
    } catch (error: any) {
      // Months already written stay written; say which one failed.
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to sync monthly revenue summary', { synced, failedMonth: months[synced.length] ?? null });
    }
  }

  // ─── Day of Week Summary (DayOfWeekSummary, on-demand) ─────────────────
  // GET /day-of-week-summary?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
  // The requested range folded onto the seven weekdays, per shop. Run fresh
  // from YOT on every call (a month for every shop takes about ten seconds):
  // the report's columns are averages over the range, so there is nothing to
  // store and add up. Defaults to the current month to date; the end date is
  // clamped to today. Callers that repeat a range should cache the answer.
  if (req.path === '/day-of-week-summary' && req.method === 'GET') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    const today = dateOnlyNow();
    const startRaw = cleanString(req.query.startDate || req.query.start);
    const endRaw = cleanString(req.query.endDate || req.query.end);
    const startInput = startRaw ? toDateOnlyInput(startRaw) : `${today.slice(0, 8)}01`;
    const endInput = endRaw ? toDateOnlyInput(endRaw) : today;
    if (!startInput || !endInput) return apiError(400, 'BAD_REQUEST', 'startDate and endDate must be YYYY-MM-DD');
    const endDate = endInput > today ? today : endInput;
    const startDate = startInput > endDate ? endDate : startInput;
    const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
    if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');
    try {
      const { groupDayOfWeekSummary, averageStaffByWeekday, averageStaffHoursByWeekday } = await import('./day-of-week-summary');
      const { DEFAULT_BUSINESS_HOURS } = await import('../coverage/business-hours');
      const { parseHoursWorkedToMinutes } = await import('../reports/reports/staff-performance');
      const params = { startDateIso: `${startDate}T00:00:00`, endDateIso: `${endDate}T00:00:00`, organisationId, locationId: null, staffId: null };
      const client = createReportClient(config);
      const r = reportRegistry.dayOfWeekSummary;
      const defs = await client.getParameters(r.reportType, r.buildParameterDiscovery(params, resolveYotKey(config, 'report')));
      const inst = await client.createInstance(r.reportType, r.buildInstanceParams(params));
      const doc = await client.createDocument(inst, r.preferredFormat);
      await client.waitForDocument(inst, doc.documentId);
      const file = await client.fetchDocument(inst, doc.documentId);
      const parsed = r.parseDocument(file.buffer, defs);

      const { db, sqlite } = initializeDatabase(teamId);
      // Head count per (shop, date): everyone with a Staff Performance row.
      const staffCounts = sqlite.prepare(
        `SELECT location_name AS locationName, date, COUNT(DISTINCT staff_name) AS staffCount
         FROM staff_performance_facts
         WHERE team_id = ? AND date >= ? AND date <= ?
         GROUP BY location_name, date`,
      ).all(teamId, startDate, endDate) as Array<{ locationName: string; date: string; staffCount: number }>;
      const headcountByShop = averageStaffByWeekday(staffCounts, canonicalLocationName);
      // Hours worked per (shop, date), and the open hours they are measured
      // against: the same store hours Staff Coverage staffs to.
      const staffHours = (sqlite.prepare(
        `SELECT location_name AS locationName, date, hours_worked_raw AS hoursWorkedRaw
         FROM staff_performance_facts
         WHERE team_id = ? AND date >= ? AND date <= ? AND hours_worked_raw IS NOT NULL`,
      ).all(teamId, startDate, endDate) as Array<{ locationName: string; date: string; hoursWorkedRaw: string | null }>)
        .map((r) => ({ locationName: r.locationName, date: r.date, minutesWorked: parseHoursWorkedToMinutes(r.hoursWorkedRaw) }));
      const openMinutes = (weekday: number): number | null => {
        const hours = DEFAULT_BUSINESS_HOURS[weekday as 0 | 1 | 2 | 3 | 4 | 5 | 6];
        if (!hours) return null;
        const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
        return toMinutes(hours.close) - toMinutes(hours.open);
      };
      const staffByShop = averageStaffHoursByWeekday(staffHours, canonicalLocationName, openMinutes);
      const rows = db.select().from(schema.locations).where(eq(schema.locations.teamId, teamId)).all() as schema.Location[];
      const byName = new Map<string, schema.Location[]>();
      for (const loc of rows) {
        const key = normalizeNameForLookup(canonicalLocationName(loc.name));
        if (!key) continue;
        byName.set(key, [...(byName.get(key) || []), loc]);
      }
      const resolveId = (name: string): string | null => {
        const matches = byName.get(normalizeNameForLookup(name) || '') || [];
        const hit = matches.length === 1 ? matches[0] : matches.find((l) => cleanString(l.name) === cleanString(name));
        return hit?.id ?? null;
      };
      const locations = groupDayOfWeekSummary(parsed.rows, canonicalLocationName, resolveId, staffByShop, headcountByShop);
      return { status: 200, data: { ok: true, startDate, endDate, locationCount: locations.length, fetchedAt: new Date().toISOString(), locations } };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to run the day of week summary');
    }
  }

  // ─── Weekly Performance (MonthlyPerformanceSummary, on-demand) ─────────
  // GET /weekly-performance?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
  // Reuses the MonthlyPerformanceSummary YOT report — it accepts arbitrary
  // date ranges and returns per-(location, month) detail rows. We aggregate
  // per location across whatever month-detail rows fall in the requested
  // range so a week that crosses a month boundary still returns one row
  // per location. Fetched fresh each call (no DB cache yet); takes ~30-60s
  // because it's a Telerik report fetch. Powers /weekly-marketing's new
  // Location Performance Ranking section on the dashboard.
  if (req.path === '/weekly-performance' && req.method === 'GET') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    try {
      const startDate = toDateOnlyInput(req.query.startDate || req.query.start);
      const endDate = toDateOnlyInput(req.query.endDate || req.query.end);
      if (!startDate || !endDate) return apiError(400, 'BAD_REQUEST', 'startDate and endDate required (YYYY-MM-DD)');
      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');

      const params = {
        startDateIso: `${startDate}T00:00:00`,
        endDateIso: `${endDate}T00:00:00`,
        organisationId,
        locationId: null,
        staffId: null,
      };
      const client = createReportClient(config);
      const r = reportRegistry.monthlyPerformanceSummary;
      const defs = await client.getParameters(r.reportType, r.buildParameterDiscovery(params, resolveYotKey(config, 'report')));
      const inst = await client.createInstance(r.reportType, r.buildInstanceParams(params));
      const doc = await client.createDocument(inst, r.preferredFormat);
      await client.waitForDocument(inst, doc.documentId);
      const file = await client.fetchDocument(inst, doc.documentId);
      const parsed = r.parseDocument(file.buffer, defs);

      // Aggregate per location across any monthDetail rows that fall in the
      // requested range. For week ranges that fit inside one month each
      // location has 1 row; for week ranges that cross a month boundary
      // (e.g. Apr 27 - May 3) each location has 2 rows that we sum.
      type Acc = {
        locationName: string;
        appointments: number; cancelled: number; noShows: number;
        onlineBookings: number; voucherCount: number;
        salesCount: number; productSales: number; serviceSales: number;
        totalSales: number; yoyAmount: number;
        // newClients IS additive — genuinely new people each month — so it sums
        // across month rows when a window crosses a boundary.
        newClients: number;
        // totalClients is a client-database snapshot (the location's current
        // client count), not additive — take the max across month rows rather
        // than summing when a week crosses a boundary.
        totalClients: number;
        // YoY % is already a percent on each row — when a week crosses a
        // month, prefer the latest month's value (last row wins) since
        // there's no clean way to combine two YoY percents.
        yoyPct: number | null;
      };
      const buckets = new Map<string, Acc>();
      for (const row of parsed.rows) {
        if (row.rowKind !== 'monthDetail' || !row.locationName) continue;
        const acc = buckets.get(row.locationName) || {
          locationName: row.locationName,
          appointments: 0, cancelled: 0, noShows: 0,
          onlineBookings: 0, voucherCount: 0,
          salesCount: 0, productSales: 0, serviceSales: 0,
          totalSales: 0, yoyAmount: 0, newClients: 0, totalClients: 0, yoyPct: null,
        };
        acc.appointments += Number(row.appointments || 0);
        acc.cancelled += Number(row.cancelled || 0);
        acc.noShows += Number(row.noShows || 0);
        acc.onlineBookings += Number(row.onlineBookings || 0);
        acc.voucherCount += Number(row.voucherCount || 0);
        acc.salesCount += Number(row.salesCount || 0);
        acc.productSales += Number(row.productSales || 0);
        acc.serviceSales += Number(row.serviceSales || 0);
        acc.totalSales += Number(row.totalSales || 0);
        acc.yoyAmount += Number(row.yoyAmount || 0);
        acc.newClients += Number(row.newClients || 0);
        acc.totalClients = Math.max(acc.totalClients, Number(row.totalClients || 0));
        if (row.yoyPct != null) acc.yoyPct = Number(row.yoyPct);
        buckets.set(row.locationName, acc);
      }
      const dayMs = 24 * 60 * 60 * 1000;
      const dayCount = Math.max(1, Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / dayMs) + 1);
      const rows = Array.from(buckets.values()).map((a) => ({
        ...a,
        // Recompute sales/day from the actual day count of the requested
        // range — the report's own salesPerDay is per the response's window.
        salesPerDay: a.salesCount > 0 ? Math.round(a.salesCount / dayCount) : 0,
      })).sort((a, b) => b.totalSales - a.totalSales);
      return { status: 200, data: { ok: true, startDate, endDate, dayCount, rowCount: rows.length, rows } };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to fetch weekly performance');
    }
  }

  // ─── Staff Performance (StaffPerformance_2121 report) ──────────────────
  // GET /staff-performance/monthly?endMonth=YYYY-MM&months=6
  // Per-(location, stylist, month) sales value and count from
  // staff_performance_facts, for the /stylists Avg ticket trend. Ships only
  // the two additive columns: avg ticket is value / count and is rederived by
  // whoever folds the rows (per person across shops, per month), the same
  // rule GET /staff-performance follows for ratios. Default window = the six
  // months ending with the last COMPLETE month — the month in progress is
  // never a full month's figure.
  if (req.path === '/staff-performance/monthly' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const endMonthRaw = cleanString(req.query.endMonth);
      if (endMonthRaw && !/^\d{4}-(0[1-9]|1[0-2])$/.test(endMonthRaw)) {
        return apiError(400, 'BAD_REQUEST', 'endMonth must be YYYY-MM');
      }
      const monthsRaw = Number(req.query.months);
      const monthCount = Number.isFinite(monthsRaw) && monthsRaw > 0 ? Math.min(24, Math.floor(monthsRaw)) : 6;
      // "YYYY-MM" shifted by a number of months; UTC arithmetic on the 1st so
      // no month length or DST can move it.
      const shiftMonth = (yearMonth: string, by: number) => {
        const [y, m] = yearMonth.split('-').map(Number);
        const d = new Date(Date.UTC(y, m - 1 + by, 1));
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      };
      const endMonth = endMonthRaw || shiftMonth(dateOnlyNow().slice(0, 7), -1);
      const months: string[] = [];
      for (let i = monthCount - 1; i >= 0; i -= 1) months.push(shiftMonth(endMonth, -i));
      const rows = sqlite.prepare(
        `SELECT location_name AS locationName, staff_name AS staffName, substr(date, 1, 7) AS yearMonth,
                SUM(COALESCE(total_sales_value, 0)) AS totalSalesValue,
                SUM(COALESCE(total_sales_count, 0)) AS totalSalesCount
           FROM staff_performance_facts
          WHERE team_id = ? AND date >= ? AND date < ?
          GROUP BY location_name, staff_name, substr(date, 1, 7)`,
      ).all(teamId, `${months[0]}-01`, `${shiftMonth(endMonth, 1)}-01`) as Array<{
        locationName: string; staffName: string; yearMonth: string; totalSalesValue: number; totalSalesCount: number;
      }>;
      // The facts keep the shop name the report printed that day, so a renamed
      // shop spans two spellings. Fold them, summing a stylist's month.
      const { mergeMonthlyStaffPerformance } = await import('./canonical-rows');
      const merged = mergeMonthlyStaffPerformance(rows, canonicalLocationName);
      return { status: 200, data: { ok: true, months, rowCount: merged.length, rows: merged } };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to read monthly staff performance facts');
    }
  }

  // GET /staff-performance?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
  // Aggregates per (location, staff) across the requested date range from
  // staff_performance_facts. Sums additive columns; ratios are recomputed
  // from sums. Default range = today (single day) in UTC.
  if (req.path === '/staff-performance' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const { parseHoursWorkedToMinutes, formatMinutesAsHours } = await import('../reports/reports/staff-performance');
      const today = dateOnlyNow();
      const startDate = toDateOnlyInput(req.query.startDate || req.query.start || req.query.date) || today;
      const endDate = toDateOnlyInput(req.query.endDate || req.query.end || req.query.date) || startDate;
      type StaffPerfFact = {
        locationName: string; staffName: string; date: string;
        totalSalesCount: number | null; serviceSold: number | null; servicesValue: number | null;
        servicesPerSale: number | null; productsSold: number | null; productsValue: number | null;
        totalSalesValue: number | null; pointsEarned: number | null; clientsPerPoint: number | null;
        commissionTipsTotal: number | null; avgSaleValue: number | null;
        averageTip: number | null; hoursWorkedRaw: string | null; totalPerHour: number | null;
        lastUpdatedAt: string | null;
      };
      const facts = sqlite.prepare(
        `SELECT location_name AS locationName, staff_name AS staffName, date,
          total_sales_count AS totalSalesCount, service_sold AS serviceSold,
          services_value AS servicesValue, services_per_sale AS servicesPerSale,
          products_sold AS productsSold, products_value AS productsValue,
          total_sales_value AS totalSalesValue, points_earned AS pointsEarned,
          clients_per_point AS clientsPerPoint, commission_tips_total AS commissionTipsTotal,
          avg_sale_value AS avgSaleValue, average_tip AS averageTip,
          hours_worked_raw AS hoursWorkedRaw, total_per_hour AS totalPerHour,
          last_updated_at AS lastUpdatedAt
         FROM staff_performance_facts WHERE team_id = ? AND date BETWEEN ? AND ?`,
      ).all(teamId, startDate, endDate) as StaffPerfFact[];

      // StaffPerformance reports commission and tips as ONE combined figure
      // ("Commission & Tips Total"), and its "Average Tip" column can't be
      // multiplied back into a tips total — YOT appears to average over tipped
      // sales only, so avg_tip × sale_count exceeds the combined total on some
      // days and would yield a negative commission.
      //
      // StaffCashout, synced daily into staff_cashout_facts, carries a real
      // `tips` column for the same (date, location, staff). Joining it gives a
      // YOT-sourced tips figure, leaving commission as a single subtraction:
      //
      //   tips       = StaffCashout.tips
      //   commission = StaffPerformance.commissionTipsTotal - tips
      //
      // The two reports disagree on whitespace for the same person and shop
      // ("Allison  Indra", "Clinton Twp.  MI"), so the join key collapses runs
      // of spaces on both sides. Without that the join lands ~73%; with it,
      // 109/109 on a spot-checked day.
      const tipsKey = (locationName: string | null, staffName: string | null, date: string) =>
        `${canonicalLocationName(locationName).replace(/\s+/g, ' ').trim().toLowerCase()}::${String(staffName || '').replace(/\s+/g, ' ').trim().toLowerCase()}::${date}`;
      const cashoutTipsByKey = new Map<string, number>();
      try {
        const cashoutRows = sqlite.prepare(
          `SELECT location_name AS locationName, staff_name AS staffName, date, tips
             FROM staff_cashout_facts WHERE team_id = ? AND date BETWEEN ? AND ? AND tips IS NOT NULL`,
        ).all(teamId, startDate, endDate) as Array<{ locationName: string | null; staffName: string | null; date: string; tips: number | null }>;
        for (const row of cashoutRows) {
          cashoutTipsByKey.set(tipsKey(row.locationName, row.staffName, row.date), Number(row.tips || 0));
        }
      } catch {
        // Cashout is a separate sync — if its table is missing or unsynced,
        // fall through with an empty map so tips/commission come back null
        // rather than taking the whole endpoint down.
      }

      type Acc = {
        locationName: string; staffName: string;
        totalSalesCount: number; serviceSold: number; servicesValue: number;
        productsSold: number; productsValue: number; totalSalesValue: number;
        pointsEarned: number; commissionTipsTotal: number;
        // avgTipWeighted = Σ(avg_tip × sale_count), the numerator behind the
        // range/subtotal average tip (a weighted mean, not a mean of means).
        // Distinct from tipsTotal, which is StaffCashout's actual tips column;
        // hoursMinutes sums parsed "Xh, Ym" cells.
        avgTipWeighted: number; tipsTotal: number; tipsMatched: boolean; hoursMinutes: number;
        // StaffWorkSummary's Avg Length is an average, so it's accumulated as
        // Σ(value × weight) and divided by Σ(weight) at the end — a weighted
        // mean, never a mean of means.
        avgLengthWeighted: number; avgLengthWeight: number;
      };
      // StaffWorkSummary facts for the same window, keyed like the cashout join
      // above — the two reports disagree on whitespace for the same person and
      // shop, so runs of spaces collapse on both sides.
      type WorkSummaryFact = {
        locationName: string | null; staffName: string | null; date: string;
        salesPerHour: number | null; avgLengthMinutes: number | null;
        workLessBreaksMinutes: number | null; daysWorked: number | null;
      };
      const workSummaryByKey = new Map<string, WorkSummaryFact>();
      // Same facts keyed by (staff, date) only. StaffWorkSummary attributes a
      // stylist to the shop they were SCHEDULED at, while StaffPerformance
      // attributes them to where the SALE happened — so for anyone covering a
      // second shop the location-keyed join misses (6 of 125 on 2026-08-04).
      // This is the fallback for those rows.
      const workSummaryByStaff = new Map<string, WorkSummaryFact[]>();
      try {
        const wsRows = sqlite.prepare(
          `SELECT location_name AS locationName, staff_name AS staffName, date,
            sales_per_hour AS salesPerHour, avg_length_minutes AS avgLengthMinutes,
            work_less_breaks_minutes AS workLessBreaksMinutes, days_worked AS daysWorked
           FROM staff_work_summary_facts WHERE team_id = ? AND date BETWEEN ? AND ?`,
        ).all(teamId, startDate, endDate) as WorkSummaryFact[];
        for (const row of wsRows) {
          workSummaryByKey.set(tipsKey(row.locationName, row.staffName, row.date), row);
          const staffKey = `${String(row.staffName || '').replace(/\s+/g, ' ').trim().toLowerCase()}::${row.date}`;
          workSummaryByStaff.set(staffKey, [...(workSummaryByStaff.get(staffKey) || []), row]);
        }
      } catch {
        // Separate sync with its own failure mode — if the table is missing or
        // unsynced, salesPerHour/chairTime come back null rather than taking
        // the whole endpoint down.
      }

      /** Weight for one day's ratios: minutes actually worked, else days, else
       *  a nominal hour — so a stylist whose shift YOT never recorded still
       *  contributes instead of vanishing from their own average.
       *
       *  Still used for chair time (Avg Length), which IS an average this can
       *  legitimately weight. Sales per hour is not read from this report at
       *  all — it is haircuts over hours worked, below. */
      const workSummaryWeightOf = (ws: WorkSummaryFact) => (
        Number(ws.workLessBreaksMinutes || 0) > 0
          ? Number(ws.workLessBreaksMinutes)
          : (Number(ws.daysWorked || 0) > 0 ? Number(ws.daysWorked) * 60 : 60)
      );

      /* Sales per hour = haircuts over hours worked, both from this same
       * StaffPerformance report, rederived from the window's sums below. It is
       * NOT YOT's Staff Work Summary "Sales per hour": that figure's divisor
       * is neither worked nor scheduled hours and could not be reproduced
       * (see staff-work-summary.ts), and its range form disagreed with the
       * Haircuts and Hours worked columns sitting next to it — one stylist,
       * 2026-10-01..26: 83 cuts in 52h 15m on the page, 0.89 from YOT.
       * The customer's definition is the one next to it: 83 / 52.25 = 1.59. */

      const buckets = new Map<string, Acc>();
      let lastUpdatedAt: string | null = null;
      for (const f of facts) {
        // Collapse historical name variants of one shop onto its canonical name
        // so a single store doesn't appear as several locations.
        const locationName = canonicalLocationName(f.locationName);
        const key = `${locationName}::${f.staffName}`;
        const acc = buckets.get(key) || {
          locationName, staffName: f.staffName,
          totalSalesCount: 0, serviceSold: 0, servicesValue: 0,
          productsSold: 0, productsValue: 0, totalSalesValue: 0,
          pointsEarned: 0, commissionTipsTotal: 0,
          avgTipWeighted: 0, tipsTotal: 0, tipsMatched: false, hoursMinutes: 0,
          avgLengthWeighted: 0, avgLengthWeight: 0,
        };
        acc.totalSalesCount += Number(f.totalSalesCount || 0);
        acc.serviceSold += Number(f.serviceSold || 0);
        acc.servicesValue += Number(f.servicesValue || 0);
        acc.productsSold += Number(f.productsSold || 0);
        acc.productsValue += Number(f.productsValue || 0);
        acc.totalSalesValue += Number(f.totalSalesValue || 0);
        acc.pointsEarned += Number(f.pointsEarned || 0);
        acc.commissionTipsTotal += Number(f.commissionTipsTotal || 0);
        acc.avgTipWeighted += Number(f.averageTip || 0) * Number(f.totalSalesCount || 0);
        const dayTips = cashoutTipsByKey.get(tipsKey(f.locationName, f.staffName, f.date));
        if (dayTips != null) { acc.tipsTotal += dayTips; acc.tipsMatched = true; }
        acc.hoursMinutes += parseHoursWorkedToMinutes(f.hoursWorkedRaw);

        // Exact (location, staff, date) match first; fall back to the person's
        // rows anywhere that day for stylists who covered a second shop.
        const exact = workSummaryByKey.get(tipsKey(f.locationName, f.staffName, f.date));
        const staffKey = `${String(f.staffName || '').replace(/\s+/g, ' ').trim().toLowerCase()}::${f.date}`;
        const matches = exact ? [exact] : (workSummaryByStaff.get(staffKey) || []);
        for (const ws of matches) {
          const weight = workSummaryWeightOf(ws);
          if (ws.avgLengthMinutes != null) {
            acc.avgLengthWeighted += Number(ws.avgLengthMinutes) * weight;
            acc.avgLengthWeight += weight;
          }
        }
        buckets.set(key, acc);
        lastUpdatedAt = mostRecentIso(lastUpdatedAt, f.lastUpdatedAt);
      }
      const rows = Array.from(buckets.values()).map((a) => {
        const hours = a.hoursMinutes / 60;
        return {
          ...a,
          // Recompute ratios from sums so multi-day ranges aggregate correctly.
          servicesPerSale: a.totalSalesCount > 0 ? a.serviceSold / a.totalSalesCount : null,
          avgSaleValue: a.totalSalesCount > 0 ? a.totalSalesValue / a.totalSalesCount : null,
          clientsPerPoint: a.pointsEarned > 0 ? a.totalSalesCount / a.pointsEarned : null,
          averageTip: a.totalSalesCount > 0 ? a.avgTipWeighted / a.totalSalesCount : null,
          // Null (not zero) when no StaffCashout row matched — an unmatched
          // stylist has unknown tips, and a zero would read as "tipped nothing".
          tipsTotal: a.tipsMatched ? a.tipsTotal : null,
          commissionTotal: a.tipsMatched ? a.commissionTipsTotal - a.tipsTotal : null,
          hoursWorkedMinutes: a.hoursMinutes,
          hoursWorked: formatMinutesAsHours(a.hoursMinutes),
          totalPerHour: hours > 0 ? a.totalSalesValue / hours : null,
          // Haircuts over hours worked. Null (not zero) with no hours — a
          // zero would read as "sold nothing per hour", and three cuts on a
          // day with no timecard is not a rate. The weight is the minutes so
          // a per-person merge across shops rederives cuts / hours from sums.
          salesPerHour: hours > 0 ? a.totalSalesCount / hours : null,
          salesPerHourWeight: a.hoursMinutes,
          chairTimeMinutes: a.avgLengthWeight > 0 ? a.avgLengthWeighted / a.avgLengthWeight : null,
        };
      }).sort((a, b) => b.totalSalesValue - a.totalSalesValue);
      return {
        status: 200,
        data: {
          ok: true, startDate, endDate, rowCount: rows.length, lastUpdatedAt, rows,
        },
      };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to read staff performance facts');
    }
  }

  // POST /staff-performance/sync?date=YYYY-MM-DD (default today)
  // Pulls the YOT StaffPerformance_2121 report for a single day and upserts
  // per-(location, staff) facts. To sync a range, call once per day.
  if (req.path === '/staff-performance/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    const { db: perfDb } = initializeDatabase(teamId);
    try {
      const date = toDateOnlyInput(req.query.date || req.query.startDate || req.query.start) || dateOnlyNow();
      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');

      // `?only=work-summary` skips the StaffPerformance half.
      //
      // StaffWorkSummary rides this endpoint, which is right for the nightly
      // job — same cadence, same day, one call. It is wrong for a backfill:
      // staff_work_summary_facts only goes back as far as it has been synced
      // (7 days when it was introduced), so catching it up to
      // staff_performance_facts' history means re-running the performance
      // report for every past date and rewriting rows that were already
      // correct. That doubles the work and needlessly touches good data.
      const onlyWorkSummary = cleanString(req.query.only) === 'work-summary';
      if (onlyWorkSummary) {
        const { sqlite: wsSqlite } = initializeDatabase(teamId);
        const workSummary = await syncStaffWorkSummaryDay(wsSqlite, perfDb, teamId, date, organisationId, config);
        return {
          status: workSummary.error ? 502 : 200,
          data: { ok: !workSummary.error, date, only: 'work-summary', workSummary },
        };
      }

      // `?only=popularity` is the same escape hatch for StaffPopularity: its
      // history is backfilled without re-pulling the other two reports.
      if (cleanString(req.query.only) === 'popularity') {
        const { sqlite: popSqlite } = initializeDatabase(teamId);
        const popularity = await syncStaffPopularityDay(popSqlite, perfDb, teamId, date, organisationId, config);
        return {
          status: popularity.error ? 502 : 200,
          data: { ok: !popularity.error, date, only: 'popularity', popularity },
        };
      }

      const params = {
        startDateIso: `${date}T00:00:00`,
        endDateIso: `${date}T00:00:00`,
        organisationId,
        locationId: null,
        staffId: null,
      };
      const client = createReportClient(config);
      const r = reportRegistry.staffPerformance;
      const defs = await client.getParameters(r.reportType, r.buildParameterDiscovery(params, resolveYotKey(config, 'report')));
      const inst = await client.createInstance(r.reportType, r.buildInstanceParams(params));
      const doc = await client.createDocument(inst, r.preferredFormat);
      await client.waitForDocument(inst, doc.documentId);
      const file = await client.fetchDocument(inst, doc.documentId);
      const parsed = r.parseDocument(file.buffer, defs);

      const { sqlite } = initializeDatabase(teamId);
      const startedAt = new Date().toISOString();
      const upsert = sqlite.prepare(
        `INSERT INTO staff_performance_facts (
          team_id, location_name, staff_name, date,
          total_sales_count, service_sold, services_value, services_per_sale,
          average_tip, products_sold, products_value, total_sales_value,
          points_earned, clients_per_point, commission_tips_total, avg_sale_value,
          hours_worked_raw, total_per_hour, last_updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT (team_id, location_name, staff_name, date) DO UPDATE SET
          total_sales_count = excluded.total_sales_count,
          service_sold = excluded.service_sold,
          services_value = excluded.services_value,
          services_per_sale = excluded.services_per_sale,
          average_tip = excluded.average_tip,
          products_sold = excluded.products_sold,
          products_value = excluded.products_value,
          total_sales_value = excluded.total_sales_value,
          points_earned = excluded.points_earned,
          clients_per_point = excluded.clients_per_point,
          commission_tips_total = excluded.commission_tips_total,
          avg_sale_value = excluded.avg_sale_value,
          hours_worked_raw = excluded.hours_worked_raw,
          total_per_hour = excluded.total_per_hour,
          last_updated_at = excluded.last_updated_at`,
      );

      // Wipe the day's existing rows first so deletions on YOT side are reflected.
      sqlite.prepare('DELETE FROM staff_performance_facts WHERE team_id = ? AND date = ?').run(teamId, date);
      let rowsWritten = 0;
      for (const row of parsed.rows) {
        if (row.rowKind !== 'staff' || !row.locationName || !row.staffName) continue;
        upsert.run(
          teamId, row.locationName, row.staffName, date,
          row.totalSalesCount, row.serviceSold, row.servicesValue, row.servicesPerSale,
          row.averageTip, row.productsSold, row.productsValue, row.totalSalesValue,
          row.pointsEarned, row.clientsPerPoint, row.commissionTipsTotal, row.avgSaleValue,
          row.hoursWorkedRaw, row.totalPerHour, startedAt,
        );
        rowsWritten += 1;
      }
      const completedAt = new Date().toISOString();
      upsertSyncState(perfDb, teamId, 'staff_performance_facts', {
        lastSyncedAt: completedAt, lastSuccessAt: completedAt, lastError: null, rowCount: rowsWritten,
      });

      // StaffWorkSummary rides this same job: same report family, same cadence,
      // same day. Piggybacking avoids a second cron and keeps the two tables on
      // the same date. Deliberately non-fatal — a failure here must not fail a
      // staff-performance sync that already succeeded, so it is reported in the
      // response and its own sync_state row instead of throwing.
      const workSummary = await syncStaffWorkSummaryDay(sqlite, perfDb, teamId, date, organisationId, config);
      // StaffPopularity rides along on the same terms.
      const popularity = await syncStaffPopularityDay(sqlite, perfDb, teamId, date, organisationId, config);

      return {
        status: 200,
        data: {
          ok: true, date, rowsWritten, locationCount: parsed.locations.length,
          startedAt, completedAt, workSummary, popularity,
        },
      };
    } catch (error: any) {
      const now = new Date().toISOString();
      upsertSyncState(perfDb, teamId, 'staff_performance_facts', { lastSyncedAt: now, lastError: error?.message || String(error) });
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to sync staff performance');
    }
  }

  // ─── Staff Utilization (schedule fill rate) ───────────────────────────
  // GET /staff-utilization?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
  //
  // "What share of a stylist's scheduled shift time was actually booked."
  //
  //   filledPct = booked appointment minutes / rostered shift minutes
  //
  // Both sides come from data we already cache — no Telerik report, no YOT
  // call. The denominator is the coverage roster (location_coverage_facts
  // .rostered_payload, synced by the coverage cron), the numerator is the
  // `appointments` table (15-min sync).
  //
  // Two things keep the ratio honest:
  //   1. Only days with a synced roster count. A day we never rostered would
  //      otherwise contribute booked minutes against a zero denominator and
  //      inflate every stylist who worked it.
  //   2. Split shifts sum their chunks rather than taking the widest
  //      envelope (which /coverage/day-schedule does, deliberately, for
  //      drawing a single row) — a 9-12 + 4-8 day is 7 rostered hours, not 11.
  //
  // No-shows and cancellations are excluded from the numerator: the slot was
  // booked but the chair sat empty, and "filled" should track chair time.
  if (req.path === '/staff-utilization' && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const today = dateOnlyNow();
      const firstOfMonth = today.slice(0, 8) + '01';
      const startDate = toDateOnlyInput(req.query.startDate || req.query.start) || firstOfMonth;
      const endDate = toDateOnlyInput(req.query.endDate || req.query.end) || today;

      type CoverageRow = { locationId: string; date: string; rosteredPayload: string | null };
      const coverageRows = sqlite.prepare(
        `SELECT location_id AS locationId, date, rostered_payload AS rosteredPayload
           FROM location_coverage_facts
          WHERE team_id = ? AND date BETWEEN ? AND ?`,
      ).all(teamId, startDate, endDate) as CoverageRow[];

      type RosterEntry = { stylistId?: string | null; stylistName?: string | null; status?: string | null; startsAt?: string | null; endsAt?: string | null };
      type Bucket = { locationId: string; stylistId: string; stylistName: string | null; rosteredMinutes: number; bookedMinutes: number };
      const buckets = new Map<string, Bucket>();
      // (locationId, stylistId) → the set of dates we hold a scheduled shift
      // for, so the appointment scan can ignore everything else.
      const rosteredDays = new Map<string, Set<string>>();
      const bucketKey = (locationId: string, stylistId: string) => `${locationId}::${stylistId}`;

      for (const cov of coverageRows) {
        if (!cov.rosteredPayload) continue;
        let entries: RosterEntry[] = [];
        try {
          entries = (JSON.parse(cov.rosteredPayload) as { rows?: RosterEntry[] }).rows ?? [];
        } catch { continue; }
        for (const entry of entries) {
          if (entry.status !== 'scheduled') continue;
          if (!entry.stylistId || !entry.startsAt || !entry.endsAt) continue;
          const minutes = (Date.parse(entry.endsAt) - Date.parse(entry.startsAt)) / 60000;
          if (!Number.isFinite(minutes) || minutes <= 0) continue;
          const key = bucketKey(cov.locationId, entry.stylistId);
          const bucket = buckets.get(key) || {
            locationId: cov.locationId, stylistId: entry.stylistId,
            stylistName: null, rosteredMinutes: 0, bookedMinutes: 0,
          };
          bucket.rosteredMinutes += minutes;
          if (!bucket.stylistName && entry.stylistName) bucket.stylistName = entry.stylistName;
          buckets.set(key, bucket);
          const days = rosteredDays.get(key) || new Set<string>();
          days.add(cov.date);
          rosteredDays.set(key, days);
        }
      }

      // Booked minutes per (location, stylist, date). Appointments carry the
      // bare YOT stylist id, the same id the roster payload uses, so these
      // join directly (no name matching).
      type ApptRow = { locationId: string | null; stylistId: string | null; date: string; minutes: number | null };
      const apptRows = sqlite.prepare(
        `SELECT location_id AS locationId, stylist_id AS stylistId,
                substr(start_at, 1, 10) AS date, SUM(duration_minutes) AS minutes
           FROM appointments
          WHERE team_id = ? AND substr(start_at, 1, 10) BETWEEN ? AND ?
            AND COALESCE(cancelled_flag, 0) = 0
            AND CAST(COALESCE(status_code, '') AS TEXT) <> '5'
          GROUP BY location_id, stylist_id, date`,
      ).all(teamId, startDate, endDate) as ApptRow[];

      for (const appt of apptRows) {
        if (!appt.locationId || !appt.stylistId) continue;
        const key = bucketKey(appt.locationId, appt.stylistId);
        const bucket = buckets.get(key);
        if (!bucket) continue;                              // never rostered here
        if (!rosteredDays.get(key)?.has(appt.date)) continue; // no roster that day
        bucket.bookedMinutes += Number(appt.minutes || 0);
      }

      // Names + location labels. Roster display names win; the stylists table
      // fills gaps (keyed LOCATION:YOT_ID, so resolve through private_id —
      // same reasoning as buildStylistNameMap).
      const locationRows = sqlite.prepare(
        'SELECT id, name FROM locations WHERE team_id = ?',
      ).all(teamId) as Array<{ id: string; name: string | null }>;
      const locationNameById = new Map(locationRows.map((l) => [String(l.id), l.name || '']));
      const stylistRows = db.select().from(schema.stylists)
        .where(eq(schema.stylists.teamId, teamId)).all() as schema.Stylist[];
      const nameById = buildStylistNameMap(
        [...buckets.values()].map((b) => ({ stylistId: b.stylistId, stylistName: b.stylistName })),
        stylistRows,
      );

      const rows = [...buckets.values()].map((b) => {
        const rosteredMinutes = Math.round(b.rosteredMinutes);
        const bookedMinutes = Math.round(b.bookedMinutes);
        return {
          locationId: b.locationId,
          locationName: canonicalLocationName(locationNameById.get(b.locationId) || ''),
          stylistId: b.stylistId,
          // Strip YOT's role suffix ("Alaysa Kwek (Stylist)") and collapse
          // double spaces so callers can match this against the name-keyed
          // StaffPerformance rows.
          staffName: cleanRosterStylistName(nameById.get(b.stylistId) || b.stylistName || ''),
          rosteredMinutes,
          bookedMinutes,
          filledPct: rosteredMinutes > 0 ? bookedMinutes / rosteredMinutes : null,
        };
      }).sort((a, b) => (b.filledPct ?? -1) - (a.filledPct ?? -1));

      return { status: 200, data: { ok: true, startDate, endDate, rowCount: rows.length, rows } };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to compute staff utilization');
    }
  }

  // ─── Staff Timecards (StaffTimeCardSummary report) ────────────────────
  // GET /staff-timecards?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
  // Aggregates staff_timecard_facts over the requested window. Returns
  // per-location stylist rows plus a flagged subset for stylists with
  // more than LATE_THRESHOLD late arrivals.
  if (req.path === '/staff-timecards' && req.method === 'GET') {
    const LATE_THRESHOLD = 4;
    try {
      const { sqlite } = initializeDatabase(teamId);
      const today = dateOnlyNow();
      const firstOfMonth = today.slice(0, 8) + '01';
      const startDate = toDateOnlyInput(req.query.startDate || req.query.start) || firstOfMonth;
      const endDate = toDateOnlyInput(req.query.endDate || req.query.end) || today;

      type ShiftFact = {
        locationName: string | null;
        staffName: string;
        shiftDate: string;
        syncedAt: string;
      };
      const facts = sqlite.prepare(
        `SELECT location_name AS locationName, staff_name AS staffName,
                shift_date AS shiftDate, synced_at AS syncedAt
         FROM staff_timecard_facts
         WHERE team_id = ? AND shift_date BETWEEN ? AND ?`
      ).all(teamId, startDate, endDate) as ShiftFact[];

      // The YOT report is pre-filtered server-side with LateArrivals=-14, so every
      // row coming out of staff_timecard_facts is by definition a late arrival
      // (15+ min past scheduled). No per-row late/on-time recompute is needed —
      // count the rows and take the most recent shift_date as the last-late date.
      type StylistAgg = {
        locationName: string | null;
        staffName: string;
        lateCount: number;
        lastLateDate: string | null;
      };
      const buckets = new Map<string, StylistAgg>();
      let lastSyncedAt: string | null = null;

      for (const f of facts) {
        // Stored under the name the report printed that day; fold renames so a
        // stylist's late arrivals at one shop are counted together.
        const locationName = f.locationName == null ? null : canonicalLocationName(f.locationName);
        const key = `${locationName ?? ''}::${f.staffName}`;
        const agg = buckets.get(key) || {
          locationName,
          staffName: f.staffName,
          lateCount: 0,
          lastLateDate: null,
        };
        agg.lateCount += 1;
        if (!agg.lastLateDate || f.shiftDate > agg.lastLateDate) {
          agg.lastLateDate = f.shiftDate;
        }
        buckets.set(key, agg);
        if (!lastSyncedAt || f.syncedAt > lastSyncedAt) lastSyncedAt = f.syncedAt;
      }

      // Group by location.
      const locationsMap = new Map<string, { locationName: string; stylists: Array<StylistAgg & { flagged: boolean }> }>();
      for (const agg of buckets.values()) {
        const locKey = agg.locationName ?? '(no location)';
        const bucket = locationsMap.get(locKey) || { locationName: agg.locationName ?? '(no location)', stylists: [] };
        bucket.stylists.push({ ...agg, flagged: agg.lateCount > LATE_THRESHOLD });
        locationsMap.set(locKey, bucket);
      }

      const locations = Array.from(locationsMap.values())
        .sort((a, b) => a.locationName.localeCompare(b.locationName))
        .map((loc) => ({
          ...loc,
          stylists: loc.stylists.sort((a, b) => {
            if (a.flagged !== b.flagged) return a.flagged ? -1 : 1;
            if (a.lateCount !== b.lateCount) return b.lateCount - a.lateCount;
            return a.staffName.localeCompare(b.staffName);
          }),
        }));

      const flaggedStylists = Array.from(buckets.values())
        .filter((a) => a.lateCount > LATE_THRESHOLD)
        .sort((a, b) => b.lateCount - a.lateCount)
        .map((a) => ({
          staffName: a.staffName,
          locationName: a.locationName,
          lateCount: a.lateCount,
          lastLateDate: a.lastLateDate,
        }));

      return {
        status: 200,
        data: {
          ok: true,
          scope: { startDate, endDate },
          lateThreshold: LATE_THRESHOLD,
          lastSyncedAt,
          locations,
          flaggedStylists,
        },
      };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to read staff timecard facts');
    }
  }

  // ─── Staff Popularity ────────────────────────────────────────────────
  // GET /staff-popularity?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
  // YOT's Staff Popularity report (bookings that asked for each stylist,
  // online vs. made by the shop) for any window, grouped by location, with
  // customers per hour, sales dollars per hour and the last four months'
  // new-client returns alongside. See ./staff-popularity for the rules.
  // `cohortMonths` (default 4, max 12) sets how many months of returns.
  if (req.path === '/staff-popularity' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const { buildStaffPopularity, trailingCohortMonths } = await import('./staff-popularity');
      const today = dateOnlyNow();
      const firstOfMonth = today.slice(0, 8) + '01';
      const startDate = toDateOnlyInput(req.query.startDate || req.query.start) || firstOfMonth;
      const requestedEndDate = toDateOnlyInput(req.query.endDate || req.query.end) || today;
      const endDate = requestedEndDate < startDate ? startDate : requestedEndDate;
      const requestedMonths = Number(cleanString(req.query.cohortMonths) || '4');
      const monthCount = Number.isFinite(requestedMonths) ? Math.min(12, Math.max(1, Math.floor(requestedMonths))) : 4;
      const cohortMonths = trailingCohortMonths(today, monthCount);

      const popularityRows = sqlite.prepare(
        `SELECT location_name AS locationName, staff_name AS staffName,
                MAX(first_available) AS firstAvailable,
                SUM(online_bookings) AS onlineBookings, SUM(regular_bookings) AS regularBookings
           FROM staff_popularity_facts
          WHERE team_id = ? AND date BETWEEN ? AND ?
          GROUP BY location_name, staff_name`,
      ).all(teamId, startDate, endDate) as Array<{
        locationName: string; staffName: string; firstAvailable: number | null;
        onlineBookings: number | null; regularBookings: number | null;
      }>;
      // Hours are stored as YOT's "8h, 15m" text, so the rows come back per
      // day and are summed in the builder rather than in SQL.
      const performanceRows = sqlite.prepare(
        `SELECT location_name AS locationName, staff_name AS staffName,
                total_sales_count AS totalSalesCount, total_sales_value AS totalSalesValue,
                hours_worked_raw AS hoursWorkedRaw
           FROM staff_performance_facts
          WHERE team_id = ? AND date BETWEEN ? AND ?`,
      ).all(teamId, startDate, endDate) as Array<{
        locationName: string; staffName: string; totalSalesCount: number | null;
        totalSalesValue: number | null; hoursWorkedRaw: string | null;
      }>;
      // Same name rule as GET /new-client-cohort-retention: "First Last" when
      // the staff API has a surname, else whatever full_name holds.
      const cohortRows = sqlite.prepare(
        `SELECT n.scope AS scope, l.name AS locationName,
                CASE
                  WHEN s.surname IS NOT NULL AND TRIM(s.surname) <> ''
                    THEN TRIM(TRIM(COALESCE(s.given_name, s.full_name, '')) || ' ' || TRIM(s.surname))
                  ELSE s.full_name
                END AS stylistName,
                n.cohort_month AS cohortMonth, n.new_count AS newCount, n.returned_count AS returnedCount
           FROM new_client_cohort_retention n
           LEFT JOIN locations l ON l.team_id = n.team_id AND l.id = n.location_id
           LEFT JOIN stylists s ON s.team_id = n.team_id AND s.id = (n.location_id || ':' || n.stylist_id)
          WHERE n.team_id = ? AND n.cohort_month IN (${cohortMonths.map(() => '?').join(',')})`,
      ).all(teamId, ...cohortMonths) as Array<{
        scope: 'stylist' | 'location'; locationName: string | null; stylistName: string | null;
        cohortMonth: string; newCount: number | null; returnedCount: number | null;
      }>;

      const coverage = sqlite.prepare(
        `SELECT MIN(date) AS dataFrom, MAX(date) AS dataTo, MAX(last_updated_at) AS lastSyncedAt
           FROM staff_popularity_facts WHERE team_id = ?`,
      ).get(teamId) as { dataFrom: string | null; dataTo: string | null; lastSyncedAt: string | null } | undefined;
      const cohortComputedAt = (sqlite.prepare(
        'SELECT MAX(computed_at) AS at FROM new_client_cohort_retention WHERE team_id = ?',
      ).get(teamId) as { at: string | null } | undefined)?.at ?? null;

      const result = buildStaffPopularity({
        popularityRows, performanceRows, cohortRows, cohortMonths,
        canonicalLocation: canonicalLocationName,
      });

      // The reports name a shop in free text; the dashboard scopes and filters
      // by location id and by the locations table's exact spelling ("Yulee Rt.
      // 200  FL." has two spaces there, one in the report). Tie each shop back
      // to its locations row, active record first.
      const shopKey = (name: string | null) => normalizeLocationName(canonicalLocationName(name));
      const directory = new Map<string, { id: string; name: string }>();
      for (const row of sqlite.prepare(
        'SELECT id, name FROM locations WHERE team_id = ? AND name IS NOT NULL ORDER BY COALESCE(active, 0) DESC, id',
      ).all(teamId) as Array<{ id: string; name: string }>) {
        if (!directory.has(shopKey(row.name))) directory.set(shopKey(row.name), { id: String(row.id), name: row.name });
      }
      const locations = result.locations.map((loc) => {
        const known = directory.get(shopKey(loc.locationName));
        return { ...loc, locationId: known?.id ?? null, locationName: known?.name ?? loc.locationName };
      });

      return {
        status: 200,
        data: {
          startDate, endDate,
          dataFrom: coverage?.dataFrom ?? null,
          dataTo: coverage?.dataTo ?? null,
          lastSyncedAt: coverage?.lastSyncedAt ?? null,
          cohortComputedAt,
          ...result,
          locations,
        },
      };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to read staff popularity');
    }
  }

  // ─── Staff Attendance ────────────────────────────────────────────────
  // GET /staff-attendance?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
  // Per-stylist absences (from the cached roster grid) and late arrivals
  // (from staff_timecard_facts) grouped by location, for the /staff-attendance
  // dashboard page. See ./staff-attendance for the rules. The window is
  // clamped to today: a future roster day has nobody absent yet.
  if (req.path === '/staff-attendance' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const { buildStaffAttendance } = await import('./staff-attendance');
      const { isSameShop } = await import('../disbursements/location-drift');
      const LATE_THRESHOLD = 4;
      const today = dateOnlyNow();
      const firstOfMonth = today.slice(0, 8) + '01';
      const startDate = toDateOnlyInput(req.query.startDate || req.query.start) || firstOfMonth;
      const requestedEndDate = toDateOnlyInput(req.query.endDate || req.query.end) || today;
      const endDate = requestedEndDate > today ? today : requestedEndDate;

      const locationNameById = new Map<string, string>();
      for (const row of sqlite.prepare('SELECT id, name FROM locations WHERE team_id = ?').all(teamId) as Array<{ id: string; name: string | null }>) {
        if (row.name) locationNameById.set(String(row.id), row.name);
      }
      const coverageFrom = (sqlite.prepare(
        'SELECT MIN(date) AS d FROM location_coverage_facts WHERE team_id = ?'
      ).get(teamId) as { d: string | null } | undefined)?.d ?? null;

      const empty = startDate > endDate;
      const rosterRows = empty ? [] : sqlite.prepare(
        `SELECT location_id AS locationId, date, rostered_payload AS rosteredPayload, computed_at AS computedAt
           FROM location_coverage_facts
          WHERE team_id = ? AND date BETWEEN ? AND ?`
      ).all(teamId, startDate, endDate) as Array<{ locationId: string; date: string; rosteredPayload: string | null; computedAt: string | null }>;
      const timecardRows = empty ? [] : sqlite.prepare(
        `SELECT location_name AS locationName, staff_name AS staffName, shift_date AS shiftDate,
                arrived_minutes AS arrivedMinutes, synced_at AS syncedAt
           FROM staff_timecard_facts
          WHERE team_id = ? AND shift_date BETWEEN ? AND ?`
      ).all(teamId, startDate, endDate) as Array<{ locationName: string | null; staffName: string; shiftDate: string; arrivedMinutes: number | null; syncedAt: string | null }>;

      const result = buildStaffAttendance({
        rosterRows,
        timecardRows,
        locationNameById,
        lateThreshold: LATE_THRESHOLD,
        sameLocation: (rosterName, reportName) =>
          canonicalLocationName(rosterName) === canonicalLocationName(reportName) || isSameShop(rosterName, reportName),
      });

      return {
        status: 200,
        data: {
          ok: true,
          scope: { startDate, endDate, requestedEndDate },
          lateThreshold: LATE_THRESHOLD,
          coverageFrom,
          ...result,
        },
      };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to build staff attendance');
    }
  }

  // POST /staff-timecards/sync?startDate=&endDate=
  // Triggers the sync library. Wraps options in the same way the other
  // /sync endpoints do.
  if (req.path === '/staff-timecards/sync' && req.method === 'POST') {
    const { db, sqlite } = initializeDatabase(teamId);
    try {
      const today = dateOnlyNow();
      const firstOfMonth = today.slice(0, 8) + '01';
      const startDate = toDateOnlyInput(req.query.startDate || req.query.start) || firstOfMonth;
      const endDate = toDateOnlyInput(req.query.endDate || req.query.end) || today;
      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');
      const { syncStaffTimecards } = await import('../reports/sync-staff-timecards');
      const result = await syncStaffTimecards({ teamId, startDate, endDate, organisationId });
      const now = new Date().toISOString();
      const rowsWritten = ((result as any)?.rowsInserted || 0) + ((result as any)?.rowsUpdated || 0);
      upsertSyncState(db, teamId, 'staff_timecard_facts', {
        lastSyncedAt: now, lastSuccessAt: now, lastError: null,
        rowCount: rowsWritten || null,
      });
      return { status: 200, data: result };
    } catch (error: any) {
      const now = new Date().toISOString();
      upsertSyncState(db, teamId, 'staff_timecard_facts', { lastSyncedAt: now, lastError: error?.message || String(error) });
      return apiError(500, 'INTERNAL', error?.message || 'Failed to sync staff timecards');
    }
  }

  // ─── Staff Retention (StaffRetentionDay report) ───────────────────────
  // GET /staff-retention?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
  // Returns the most-recently-synced retention rows whose period overlaps
  // the requested window. Each row is per (location, staff) and carries
  // counts/percentages for the window plus the trailing-3-month retention.
  if (req.path === '/staff-retention' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const today = dateOnlyNow();
      const firstOfMonth = today.slice(0, 8) + '01';
      const startDate = toDateOnlyInput(req.query.startDate || req.query.start) || firstOfMonth;
      const endDate = toDateOnlyInput(req.query.endDate || req.query.end) || today;

      // Match exact window first (the common case after a sync); fall back
      // to the most recent window that contains either endpoint.
      type RetentionRow = {
        periodStart: string;
        periodEnd: string;
        locationName: string;
        staffName: string;
        totalSales: number;
        returnedToStaffCount: number | null;
        returnedToStaffPct: number | null;
        returnedToBusinessCount: number | null;
        returnedToBusinessPct: number | null;
        newClientsCount: number | null;
        newClientsPct: number | null;
        totalRebookedCount: number | null;
        totalRebookedPct: number | null;
        newClientsRebookedCount: number | null;
        newClientsRebookedPct: number | null;
        retentionM1Count: number | null;
        retentionM1Pct: number | null;
        retentionM1Label: string | null;
        retentionM2Count: number | null;
        retentionM2Pct: number | null;
        retentionM2Label: string | null;
        retentionM3Count: number | null;
        retentionM3Pct: number | null;
        retentionM3Label: string | null;
        syncedAt: string;
      };

      const SELECT_RETENTION_COLUMNS = `period_start AS periodStart, period_end AS periodEnd,
                location_name AS locationName, staff_name AS staffName,
                total_sales AS totalSales,
                returned_to_staff_count AS returnedToStaffCount,
                returned_to_staff_pct AS returnedToStaffPct,
                returned_to_business_count AS returnedToBusinessCount,
                returned_to_business_pct AS returnedToBusinessPct,
                new_clients_count AS newClientsCount,
                new_clients_pct AS newClientsPct,
                total_rebooked_count AS totalRebookedCount,
                total_rebooked_pct AS totalRebookedPct,
                new_clients_rebooked_count AS newClientsRebookedCount,
                new_clients_rebooked_pct AS newClientsRebookedPct,
                retention_m1_count AS retentionM1Count,
                retention_m1_pct AS retentionM1Pct,
                retention_m1_label AS retentionM1Label,
                retention_m2_count AS retentionM2Count,
                retention_m2_pct AS retentionM2Pct,
                retention_m2_label AS retentionM2Label,
                retention_m3_count AS retentionM3Count,
                retention_m3_pct AS retentionM3Pct,
                retention_m3_label AS retentionM3Label,
                synced_at AS syncedAt`;

      let rows = sqlite.prepare(
        `SELECT ${SELECT_RETENTION_COLUMNS}
         FROM staff_retention_facts
         WHERE team_id = ? AND period_start = ? AND period_end = ?`,
      ).all(teamId, startDate, endDate) as RetentionRow[];

      let matchedWindow: { startDate: string; endDate: string } | null = rows.length
        ? { startDate, endDate }
        : null;
      let isFallback = false;
      // Stale-window fallback. The nightly sync's window-end advances each
      // day (this-month: 2026-05-01 → today). When YOT returns 0 rows the
      // script keeps the previous good snapshot — but its period_end is
      // pinned to the date of that successful sync. The dashboard's strict
      // exact-match query then sees no data even though we have a valid
      // recent snapshot. Fall back to the latest stored window whose start
      // matches and whose end is on/before the requested end. The dashboard
      // surfaces `isFallback` + the actual matchedWindow so users can see
      // the data is from an earlier snapshot date.
      if (rows.length === 0) {
        const fallback = sqlite.prepare(
          `SELECT period_end AS periodEnd
           FROM staff_retention_facts
           WHERE team_id = ? AND period_start = ? AND period_end <= ?
           ORDER BY period_end DESC
           LIMIT 1`,
        ).get(teamId, startDate, endDate) as { periodEnd: string } | undefined;
        if (fallback) {
          rows = sqlite.prepare(
            `SELECT ${SELECT_RETENTION_COLUMNS}
             FROM staff_retention_facts
             WHERE team_id = ? AND period_start = ? AND period_end = ?`,
          ).all(teamId, startDate, fallback.periodEnd) as RetentionRow[];
          matchedWindow = { startDate, endDate: fallback.periodEnd };
          isFallback = rows.length > 0;
        }
      }
      const hasData = rows.length > 0;

      // Group rows by shop under its canonical name; a shop stored under two
      // spellings in one window keeps only its newest snapshot.
      const { groupRetentionByLocation } = await import('./staff-retention');
      const locations = groupRetentionByLocation(rows, canonicalLocationName);
      const keptRows = locations.flatMap((loc) => loc.staff);
      let lastSyncedAt: string | null = null;
      const trailingMonthLabels = { m1: null as string | null, m2: null as string | null, m3: null as string | null };
      for (const r of keptRows) {
        if (!lastSyncedAt || r.syncedAt > lastSyncedAt) lastSyncedAt = r.syncedAt;
        if (!trailingMonthLabels.m1 && r.retentionM1Label) trailingMonthLabels.m1 = r.retentionM1Label;
        if (!trailingMonthLabels.m2 && r.retentionM2Label) trailingMonthLabels.m2 = r.retentionM2Label;
        if (!trailingMonthLabels.m3 && r.retentionM3Label) trailingMonthLabels.m3 = r.retentionM3Label;
      }

      return {
        status: 200,
        data: {
          ok: true,
          scope: { startDate, endDate },
          matchedWindow,
          isFallback,
          hasData,
          trailingMonthLabels,
          lastSyncedAt,
          locations,
          rowCount: keptRows.length,
        },
      };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to read staff retention facts');
    }
  }

  // GET /new-client-cohort-retention?windowStart=YYYY-MM-DD&windowEnd=YYYY-MM-DD
  // Reads the precomputed `new_client_cohort_retention` table (refreshed
  // nightly via run-new-client-cohort-retention.ts) and maps absolute
  // cohort months to relative M-1/M-2/M-3 buckets based on the requested
  // window's start month.
  if (req.path === '/new-client-cohort-retention' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const today = dateOnlyNow();
      const firstOfMonth = today.slice(0, 8) + '01';
      const windowStart = toDateOnlyInput(req.query.windowStart || req.query.start) || firstOfMonth;

      // M-N is the cohort month N months before the window's start month.
      const windowMonth = windowStart.slice(0, 7); // YYYY-MM
      const monthOffset = (ym: string, delta: number): string => {
        const [y, m] = ym.split('-').map(Number);
        const d = new Date(Date.UTC(y!, m! - 1 + delta, 1));
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      };
      const m1 = monthOffset(windowMonth, -1);
      const m2 = monthOffset(windowMonth, -2);
      const m3 = monthOffset(windowMonth, -3);
      const monthList = [m1, m2, m3];

      type Row = {
        scope: 'stylist' | 'location';
        locationId: string;
        locationName: string | null;
        stylistId: string | null;
        stylistName: string | null;
        cohortMonth: string;
        newCount: number;
        returnedCount: number;
        returnedToStylistCount: number | null;
        computedAt: string;
      };
      const placeholders = monthList.map(() => '?').join(',');
      // Join to locations and stylists. Stylists' id format is
      // `<locationId>:<stylistId>`, so we match on the composite key.
      // LEFT JOINs preserve cohort rows when a name lookup misses.
      // stylistName: prefer a real "First Last" built from given_name +
      // surname (YOT now supplies surname on the staff API). The dashboard
      // bridges this to staff_retention's full "First Last" staff_name, so
      // emitting the full name lets it disambiguate same-first-name stylists
      // at one location (e.g. Allison Indra vs Allison Grider). Falls back to
      // full_name (often first-name-only) when surname isn't populated yet.
      const rows = sqlite.prepare(`
        SELECT n.scope AS scope, n.location_id AS locationId, l.name AS locationName,
               n.stylist_id AS stylistId,
               CASE
                 WHEN s.surname IS NOT NULL AND TRIM(s.surname) <> ''
                   THEN TRIM(TRIM(COALESCE(s.given_name, s.full_name, '')) || ' ' || TRIM(s.surname))
                 ELSE s.full_name
               END AS stylistName,
               n.cohort_month AS cohortMonth, n.new_count AS newCount,
               n.returned_count AS returnedCount,
               n.returned_to_stylist_count AS returnedToStylistCount,
               n.computed_at AS computedAt
        FROM new_client_cohort_retention n
        LEFT JOIN locations l ON l.team_id = n.team_id AND l.id = n.location_id
        LEFT JOIN stylists s ON s.team_id = n.team_id AND s.id = (n.location_id || ':' || n.stylist_id)
        WHERE n.team_id = ?
          AND n.cohort_month IN (${placeholders})
      `).all(teamId, ...monthList) as Row[];

      // Pivot: one record per (scope, locationId, stylistId?) with m1/m2/m3
      // bucket subobjects. Empty bucket = zero counts (cohort had no new
      // clients that month). returnedToStylistCount is nullable on pre-
      // migration-0016 rows; coerce to 0 so the UI can always do math.
      type Bucket = { newCount: number; returnedCount: number; returnedToStylistCount: number };
      type StylistRecord = {
        scope: 'stylist';
        locationId: string;
        locationName: string | null;
        stylistId: string;
        stylistName: string | null;
        m1: Bucket & { month: string };
        m2: Bucket & { month: string };
        m3: Bucket & { month: string };
      };
      type LocationRecord = {
        scope: 'location';
        locationId: string;
        locationName: string | null;
        m1: Bucket & { month: string };
        m2: Bucket & { month: string };
        m3: Bucket & { month: string };
      };
      const stylistMap = new Map<string, StylistRecord>();
      const locationMap = new Map<string, LocationRecord>();
      const blank = (month: string): Bucket & { month: string } => ({ month, newCount: 0, returnedCount: 0, returnedToStylistCount: 0 });

      for (const r of rows) {
        const bucketKey = r.cohortMonth === m1 ? 'm1' : r.cohortMonth === m2 ? 'm2' : 'm3';
        const monthLabel = r.cohortMonth === m1 ? m1 : r.cohortMonth === m2 ? m2 : m3;
        if (r.scope === 'stylist' && r.stylistId) {
          const key = `${r.locationId}::${r.stylistId}`;
          let rec = stylistMap.get(key);
          if (!rec) {
            rec = {
              scope: 'stylist',
              locationId: r.locationId,
              locationName: r.locationName,
              stylistId: r.stylistId,
              stylistName: r.stylistName,
              m1: blank(m1), m2: blank(m2), m3: blank(m3),
            };
            stylistMap.set(key, rec);
          }
          rec[bucketKey] = { month: monthLabel, newCount: r.newCount, returnedCount: r.returnedCount, returnedToStylistCount: r.returnedToStylistCount ?? 0 };
        } else if (r.scope === 'location') {
          let rec = locationMap.get(r.locationId);
          if (!rec) {
            rec = {
              scope: 'location',
              locationId: r.locationId,
              locationName: r.locationName,
              m1: blank(m1), m2: blank(m2), m3: blank(m3),
            };
            locationMap.set(r.locationId, rec);
          }
          rec[bucketKey] = { month: monthLabel, newCount: r.newCount, returnedCount: r.returnedCount, returnedToStylistCount: r.returnedToStylistCount ?? 0 };
        }
      }

      const computedAt = rows.length ? rows.reduce((acc, r) => (r.computedAt > acc ? r.computedAt : acc), rows[0]!.computedAt) : null;
      return {
        status: 200,
        data: {
          windowStart,
          windowMonth,
          months: { m1, m2, m3 },
          computedAt,
          perStylist: Array.from(stylistMap.values()),
          perLocation: Array.from(locationMap.values()),
        },
      };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to read new-client cohort retention');
    }
  }

  // POST /new-client-cohort-retention/recompute?startMonth=YYYY-MM&endMonth=YYYY-MM
  // Triggers the local-derived cohort recompute (reads from
  // `appointments`, writes to `new_client_cohort_retention`). Mirrors the
  // staff-retention sync trigger but with no YOT API call — everything's
  // computed off data we already have, so this is fast (<1s for 6 months
  // on a ~100k-row appointments table).
  if (req.path === '/new-client-cohort-retention/recompute' && req.method === 'POST') {
    try {
      const startMonth = (req.query.startMonth as string | undefined) || undefined;
      const endMonth = (req.query.endMonth as string | undefined) || undefined;
      if (startMonth && !/^\d{4}-\d{2}$/.test(startMonth)) return apiError(400, 'BAD_REQUEST', 'startMonth must be YYYY-MM');
      if (endMonth && !/^\d{4}-\d{2}$/.test(endMonth)) return apiError(400, 'BAD_REQUEST', 'endMonth must be YYYY-MM');
      const { computeNewClientCohortRetention } = await import('../reports/compute-new-client-cohort-retention');
      const result = computeNewClientCohortRetention({ teamId, startMonth, endMonth });
      return { status: 200, data: result };
    } catch (error: any) {
      return apiError(500, 'INTERNAL', error?.message || 'Failed to recompute new-client cohort retention');
    }
  }

  // POST /staff-retention/sync?startDate=&endDate=&organisationId=
  if (req.path === '/staff-retention/sync' && req.method === 'POST') {
    const { db, sqlite } = initializeDatabase(teamId);
    const today = dateOnlyNow();
    const firstOfMonth = today.slice(0, 8) + '01';
    const startDate = toDateOnlyInput(req.query.startDate || req.query.start) || firstOfMonth;
    const endDate = toDateOnlyInput(req.query.endDate || req.query.end) || today;
    try {
      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');
      const { syncStaffRetention } = await import('../reports/sync-staff-retention');
      const result = await syncStaffRetention({ teamId, startDate, endDate, organisationId });
      const now = new Date().toISOString();
      upsertSyncState(db, teamId, 'staff_retention_facts', {
        lastSyncedAt: now, lastSuccessAt: now, lastError: null,
        rowCount: (result as any)?.rowsWritten ?? (result as any)?.rowsUpserted ?? null,
      });
      return { status: 200, data: result };
    } catch (error: any) {
      const now = new Date().toISOString();
      upsertSyncState(db, teamId, 'staff_retention_facts', { lastSyncedAt: now, lastError: error?.message || String(error) });
      return apiError(500, 'INTERNAL', error?.message || 'Failed to sync staff retention');
    }
  }

  if (req.path === '/promotion-usage' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const locationId = cleanString(req.query.locationId || req.query.location);
      const allRows = listPromotionUsageRows(db, teamId, { locationId });
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end);
      const range = resolvePromotionDateRange(allRows, requestedStart, requestedEnd);
      const rows = allRows.filter((row) => (!range.startDate || row.date! >= range.startDate) && (!range.endDate || row.date! <= range.endDate));
      const promotions = buildPromotionSummaries(rows);
      const matrix = buildPromotionMatrix(rows, promotions);
      const data: PromotionUsageQueryResponse = {
        locationId,
        startDate: range.startDate,
        endDate: range.endDate,
        availableRange: {
          minDate: range.minDate,
          maxDate: range.maxDate,
        },
        totals: computePromotionTotals(rows),
        promotions,
        matrixColumns: matrix.matrixColumns,
        matrixRows: matrix.matrixRows,
      };
      return { status: 200, data };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read promotion usage');
    }
  }

  if (req.path === '/promotion-usage/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    try {
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end);
      const explicitDays = req.query.days != null;
      const noExplicit = !requestedStart && !requestedEnd && !explicitDays;
      let startDate: string;
      let endDate: string;
      if (noExplicit) {
        const auto = autoResumeRange(teamId, 'promotion_usage');
        startDate = auto.startDate;
        endDate = auto.endDate;
      } else {
        const days = clampDays(parseInt(req.query.days || '1', 10), 1);
        const includeToday = parseBooleanFilter(req.query.includeToday) === true;
        const anchorEnd = includeToday ? dateOnlyNow() : addDaysToDateOnly(dateOnlyNow(), -1);
        endDate = requestedEnd || anchorEnd;
        startDate = requestedStart || addDaysToDateOnly(endDate, -(days - 1));
      }
      const locationIdText = cleanString(req.query.locationId || req.query.location);
      const staffIdText = cleanString(req.query.staffId || req.query.staff);
      const locationId = locationIdText ? Number(locationIdText) : null;
      const staffId = staffIdText ? Number(staffIdText) : null;
      if (locationIdText && !Number.isFinite(locationId)) return apiError(400, 'BAD_REQUEST', 'locationId must be numeric');
      if (staffIdText && !Number.isFinite(staffId)) return apiError(400, 'BAD_REQUEST', 'staffId must be numeric');

      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');

      const result = await syncPromotionUsageRange({
        teamId,
        startDateIso: toIsoDayStart(startDate),
        endDateIso: toIsoDayStart(endDate),
        organisationId,
        locationId,
        staffId,
      });
      return { status: 200, data: { ok: true, ...result } };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to sync promotion usage');
    }
  }

  if (req.path === '/staff-cashout' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start || req.query.date);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end || req.query.date);
      const anchorEnd = addDaysToDateOnly(dateOnlyNow(), -1);
      const endDate = requestedEnd || anchorEnd;
      const startDate = requestedStart || endDate;
      const locationName = cleanString(req.query.location || req.query.locationName);
      // Rows are stored under the name the report printed that day. Return the
      // shop's current name, and match the optional location filter the same
      // way so asking for a shop by either spelling finds all of its rows.
      const { canonicalizeRowLocations } = await import('./canonical-rows');
      const rows = canonicalizeRowLocations(
        listStaffCashoutFacts(sqlite, teamId, { startDate, endDate }),
        canonicalLocationName,
        locationName,
      );
      const lastSyncedAt = (sqlite
        .prepare("SELECT last_synced_at AS lastSyncedAt FROM sync_state WHERE team_id = ? AND resource = 'staff_cashout_facts'")
        .get(teamId) as { lastSyncedAt?: string } | undefined)?.lastSyncedAt || null;
      return { status: 200, data: { startDate, endDate, locationName: locationName || null, rows, lastSyncedAt } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read staff cashout facts');
    }
  }

  if (req.path === '/payouts' && req.method === 'GET') {
    try {
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start || req.query.date);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end || req.query.date);
      const anchorEnd = addDaysToDateOnly(dateOnlyNow(), -1);
      const endDate = requestedEnd || anchorEnd;
      const startDate = requestedStart || endDate;
      const locationName = cleanString(req.query.location || req.query.locationName);
      const groupId = cleanString(req.query.group || req.query.groupId);
      if (groupId && !Object.prototype.hasOwnProperty.call(GROUP_CONFIGS, groupId)) {
        return apiError(400, 'UNKNOWN_GROUP', `Unknown group: ${groupId}`);
      }
      const loaded = listPayoutFactsFromExports({ startDate, endDate, locationName, groupId });
      const rows = loaded.rows.filter((row) => asNumber(row.originalPayoutAmount) > 0);
      const locationTotals = buildPayoutLocationTotals(rows);
      const totals = computePayoutTotals(rows);
      // Per (date, group) download availability, so the dashboard renders only
      // links that resolve to a file on disk.
      const exportFiles = resolveGroupsFilter(groupId).flatMap((group) => {
        const weekendByDate = weekendExportsForGroup(group);
        const entries: Array<{ date: string; groupId: string; daily: boolean; weekend: WeekendExportFile | null }> = [];
        for (let cursor = startDate; cursor <= endDate; cursor = addDaysToDateOnly(cursor, 1)) {
          entries.push({
            date: cursor,
            groupId: group.id,
            daily: existsSync(path.join(payoutExportDir(), `${group.filePrefix}disbursements-${cursor}.csv`)),
            weekend: weekendByDate.get(cursor) || null,
          });
        }
        return entries;
      });
      return {
        status: 200,
        data: {
          startDate,
          endDate,
          locationName: locationName || null,
          groupId: groupId || null,
          groups: resolveGroupsFilter(groupId).map((group) => ({ id: group.id, label: group.displayLabel })),
          rows,
          locationTotals,
          totals,
          exportFiles,
          lastSyncedAt: loaded.lastExportedAt,
          lastSyncedAtByGroup: loaded.lastExportedAtByGroup,
        },
      };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read payout export facts');
    }
  }

  // Group registry for the read path. The dashboard's CSV download route needs
  // filePrefix to resolve a filename; serving it from here keeps
  // group-config.ts the single source of truth instead of copying prefixes
  // into the dashboard.
  if (req.path === '/payouts/groups' && req.method === 'GET') {
    return {
      status: 200,
      data: {
        groups: listDisbursementGroups().map((group) => ({
          id: group.id,
          label: group.displayLabel,
          filePrefix: group.filePrefix,
        })),
      },
    };
  }

  if (req.path === '/payouts/status' && req.method === 'GET') {
    try {
      return { status: 200, data: composePayoutRuntimeSummary(payoutExportDir()) };
    } catch (error: any) {
      return apiError(500, 'PAYOUT_STATUS_ERROR', error?.message || 'Failed to read payout runtime status');
    }
  }

  if (req.path === '/payouts/sync' && req.method === 'POST') {
    try {
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start || req.query.date);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end || req.query.date);
      const anchorEnd = addDaysToDateOnly(dateOnlyNow(), -1);
      const endDate = requestedEnd || anchorEnd;
      const startDate = requestedStart || endDate;
      const scriptPath = resolvePluginFile(__dirname, path.join('scripts', 'export-branch-deposits.ts'));
      if (!scriptPath) return apiError(500, 'CONFIG_ERROR', 'Could not locate the branch deposit export script.');

      const results: any[] = [];
      for (let cursor = startDate; cursor <= endDate; cursor = addDaysToDateOnly(cursor, 1)) {
        const out = execFileSync('npx', ['tsx', scriptPath, `--date=${cursor}`, `--teamId=${teamId}`, `--organisationId=${DEFAULT_REVENUE_ORGANISATION_ID}`, `--outputDir=${payoutExportDir()}`], {
          encoding: 'utf8',
          maxBuffer: 20 * 1024 * 1024,
        });
        try {
          results.push(JSON.parse(out));
        } catch {
          results.push({ date: cursor, raw: out.trim() });
        }
      }

      return { status: 200, data: { ok: true, startDate, endDate, dayCount: results.length, results } };
    } catch (error: any) {
      return apiError(502, 'EXPORT_ERROR', error?.message || 'Failed to regenerate payout export files');
    }
  }

  if (req.path === '/staff-cashout/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    try {
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start || req.query.date);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end || req.query.date);
      const noExplicit = !requestedStart && !requestedEnd;
      let startDate: string;
      let endDate: string;
      if (noExplicit) {
        const auto = autoResumeRange(teamId, 'staff_cashout_facts');
        startDate = auto.startDate;
        endDate = auto.endDate;
      } else {
        const anchorEnd = addDaysToDateOnly(dateOnlyNow(), -1);
        endDate = requestedEnd || anchorEnd;
        startDate = requestedStart || endDate;
      }
      const locationIdText = cleanString(req.query.locationId || req.query.location);
      const staffIdText = cleanString(req.query.staffId || req.query.staff);
      const locationId = locationIdText ? Number(locationIdText) : null;
      const staffId = staffIdText ? Number(staffIdText) : null;
      if (locationIdText && !Number.isFinite(locationId)) return apiError(400, 'BAD_REQUEST', 'locationId must be numeric');
      if (staffIdText && !Number.isFinite(staffId)) return apiError(400, 'BAD_REQUEST', 'staffId must be numeric');
      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');

      const result = await syncStaffCashoutFromReport({
        teamId,
        startDateIso: toIsoDayStart(startDate),
        endDateIso: toIsoDayStart(endDate),
        organisationId,
        locationId,
        staffId,
      });
      return { status: 200, data: { ok: true, startDate: result.startDate, endDate: result.endDate, rowsSeen: result.rowsSeen, rowsWritten: result.rowsWritten } };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to sync staff cashout');
    }
  }

  if (req.path === '/staff-cashout/run' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    try {
      const requestedStart = toDateOnlyInput(req.query.startDate || req.query.dateFrom || req.query.start);
      const requestedEnd = toDateOnlyInput(req.query.endDate || req.query.dateTo || req.query.end);
      const anchorEnd = addDaysToDateOnly(dateOnlyNow(), -1);
      const endDate = requestedEnd || anchorEnd;
      const startDate = requestedStart || endDate;
      const locationIdText = cleanString(req.query.locationId || req.query.location);
      const staffIdText = cleanString(req.query.staffId || req.query.staff);
      const locationId = locationIdText ? Number(locationIdText) : null;
      const staffId = staffIdText ? Number(staffIdText) : null;
      if (locationIdText && !Number.isFinite(locationId)) return apiError(400, 'BAD_REQUEST', 'locationId must be numeric');
      if (staffIdText && !Number.isFinite(staffId)) return apiError(400, 'BAD_REQUEST', 'staffId must be numeric');
      const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
      if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');

      const includeDebugRows = parseBooleanFilter(req.query.debug) === true;
      const result = await runStaffCashoutReport({
        teamId,
        startDateIso: toIsoDayStart(startDate),
        endDateIso: toIsoDayStart(endDate),
        organisationId,
        locationId,
        staffId,
        includeDebugRows,
      });
      return { status: 200, data: { ok: true, startDate, endDate, ...result } };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to run staff cashout report');
    }
  }

  if (req.path === '/locations' && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const { limit, offset } = parsePagination(req.query);
      const activeFilter = parseBooleanFilter(req.query.active);
      const locationFilter = cleanString(req.query.locationId || req.query.location);
      const stylistFilter = cleanString(req.query.stylistId || req.query.stylist || req.query.staffId);
      const clientFilter = cleanString(req.query.clientId || req.query.client);
      let rows = db.select().from(schema.locations).where(eq(schema.locations.teamId, teamId)).all();
      if (activeFilter !== null) rows = rows.filter((row: schema.Location) => row.active === activeFilter);
      if (locationFilter) rows = rows.filter((row: schema.Location) => row.id === locationFilter);
      if (stylistFilter || clientFilter) {
        const allowedLocationIds = new Set<string>();
        if (stylistFilter) {
          const stylists = db.select().from(schema.stylists).where(eq(schema.stylists.teamId, teamId)).all() as schema.Stylist[];
          for (const stylist of stylists) {
            if (stylist.id === stylistFilter || stylist.privateId === stylistFilter) {
              if (stylist.locationId) allowedLocationIds.add(stylist.locationId);
              if (stylist.sourceLocationId) allowedLocationIds.add(stylist.sourceLocationId);
            }
          }
        }
        if (clientFilter) {
          const clients = db.select().from(schema.clients).where(eq(schema.clients.teamId, teamId)).all() as schema.Client[];
          for (const client of clients) {
            if (client.id === clientFilter && client.sourceLocationId) allowedLocationIds.add(client.sourceLocationId);
          }
        }
        for (const id of locationIdsWithAppointmentsFor(sqlite, teamId, { stylistId: stylistFilter, clientId: clientFilter })) {
          allowedLocationIds.add(id);
        }
        rows = rows.filter((row: schema.Location) => allowedLocationIds.has(row.id));
      }
      if (req.query.search) {
        const term = String(req.query.search).toLowerCase();
        rows = rows.filter((row: schema.Location) =>
          [row.name, row.suburb, row.state, row.postcode, row.emailAddress, row.businessPhone, row.mobilePhone]
            .some((value) => String(value || '').toLowerCase().includes(term))
        );
      }
      rows.sort((a: schema.Location, b: schema.Location) => String(a.name || '').localeCompare(String(b.name || '')));
      const total = rows.length;
      return { status: 200, data: { data: rows.slice(offset, offset + limit).map(mapLocationRecord), total, limit, offset } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read locations');
    }
  }

  const locationMatch = req.path.match(/^\/locations\/([^/]+)$/);
  if (locationMatch && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const rows = db.select().from(schema.locations).where(and(eq(schema.locations.teamId, teamId), eq(schema.locations.id, locationMatch[1]!))).all();
      if (!rows.length) return apiError(404, 'NOT_FOUND', 'Location not found');
      return { status: 200, data: mapLocationDetailRecord(rows[0], buildRelationshipSummary(db, sqlite, teamId, { locationId: rows[0].id })) };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read location');
    }
  }

  if (req.path === '/locations/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');

    const startedAt = new Date().toISOString();
    const runId = randomUUID();
    try {
      const { db } = initializeDatabase(teamId);
      db.insert(schema.syncRuns).values({ id: runId, teamId, resource: 'locations', status: 'running', startedAt }).run();
      const raw = await fetchLocations(config);
      const now = new Date().toISOString();
      let upserts = 0;
      for (const item of raw) {
        if (!item?.id) continue;
        const values: schema.NewLocation = {
          id: String(item.id),
          teamId,
          name: cleanString(item.name),
          emailAddress: cleanString(item.emailAddress),
          businessPhone: cleanString(item.businessPhone),
          mobilePhone: cleanString(item.mobilePhone),
          canBookOnline: typeof item.canBookOnline === 'boolean' ? item.canBookOnline : null,
          active: typeof item.active === 'boolean' ? item.active : null,
          street: cleanString(item.street),
          suburb: cleanString(item.suburb),
          state: cleanString(item.state),
          postcode: cleanString(item.postcode),
          country: cleanString(item.country),
          raw: JSON.stringify(item),
          syncedAt: now,
        };
        const existing = db.select().from(schema.locations).where(eq(schema.locations.id, values.id)).all();
        if (existing.length) {
          db.update(schema.locations).set({ ...values }).where(eq(schema.locations.id, values.id)).run();
        } else {
          db.insert(schema.locations).values(values).run();
        }
        upserts++;
      }
      upsertSyncState(db, teamId, 'locations', { lastSyncedAt: now, lastSuccessAt: now, lastError: null, rowCount: upserts });
      db.update(schema.syncRuns).set({ status: 'success', completedAt: now, rowsSeen: raw.length, rowsWritten: upserts, pageCount: 1 }).where(eq(schema.syncRuns.id, runId)).run();
      return { status: 200, data: { ok: true, synced: upserts, startedAt, completedAt: now } };
    } catch (error: any) {
      const errMsg = error?.message || String(error);
      const now = new Date().toISOString();
      try {
        const { db } = initializeDatabase(teamId);
        db.update(schema.syncRuns).set({ status: 'error', completedAt: now, error: errMsg }).where(eq(schema.syncRuns.id, runId)).run();
        upsertSyncState(db, teamId, 'locations', { lastSyncedAt: now, lastError: errMsg });
      } catch {}
      return apiError(502, 'YOT_ERROR', errMsg);
    }
  }

  if (req.path === '/clients' && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const { limit, offset } = parsePagination(req.query);
      const activeFilter = parseBooleanFilter(req.query.active);
      const locationFilter = cleanString(req.query.locationId || req.query.location);
      const clientFilter = cleanString(req.query.clientId || req.query.client);
      const stylistFilter = cleanString(req.query.stylistId || req.query.stylist || req.query.staffId);
      const search = cleanString(req.query.search || req.query.q);
      const { field, direction } = parseSort(req.query);

      let rows = db.select().from(schema.clients).where(eq(schema.clients.teamId, teamId)).all() as schema.Client[];
      if (activeFilter !== null) rows = rows.filter((row) => row.active === activeFilter);
      if (locationFilter) {
        // Match clients with at least one appointment at this location, mirroring
        // the popup's `relationships.uniqueClientCount`. The previous `sourceLocationId`
        // filter under-counted because YOT's home-location field is sparsely populated.
        const allowedClientIds = clientIdsWithAppointmentsAtLocation(sqlite, teamId, locationFilter);
        rows = rows.filter((row) => allowedClientIds.has(row.id));
      }
      if (clientFilter) rows = rows.filter((row) => row.id === clientFilter || row.privateId === clientFilter);
      if (stylistFilter) {
        const allowedClientIds = clientIdsWithAppointmentsForStylist(sqlite, teamId, stylistFilter);
        rows = rows.filter((row) => allowedClientIds.has(row.id));
      }

      // Recency window filter: `lastVisitNever=1` keeps only clients with no recorded visit.
      // `lastVisitBefore` / `lastVisitAfter` keep clients with a non-null last visit on the
      // matching side of the cutoff (unlike the previous behavior which conflated null with
      // "before"). This lets the UI wire "never" and "within N days" as independent options.
      const lastVisitNever = String(req.query.lastVisitNever || '').toLowerCase();
      if (lastVisitNever === '1' || lastVisitNever === 'true' || lastVisitNever === 'yes') {
        rows = rows.filter((row) => !row.lastVisitAt);
      } else {
        const before = cleanString(req.query.lastVisitBefore);
        const after = cleanString(req.query.lastVisitAfter);
        if (before) rows = rows.filter((row) => !!row.lastVisitAt && row.lastVisitAt <= before);
        if (after) rows = rows.filter((row) => !!row.lastVisitAt && row.lastVisitAt >= after);
      }

      if (search) {
        const term = search.toLowerCase();
        rows = rows.filter((row) =>
          [row.fullName, row.firstName, row.lastName, row.email, row.emailAddress, row.mobilePhone, row.homePhone, row.businessPhone, row.phone]
            .some((value) => String(value || '').toLowerCase().includes(term))
        );
      }

      rows.sort((a, b) => {
        const dir = direction === 'asc' ? 1 : -1;
        const aRaw = (a as any)[field];
        const bRaw = (b as any)[field];
        if (NUMERIC_SORT_FIELDS.has(field)) {
          const aNum = typeof aRaw === 'number' ? aRaw : Number.NEGATIVE_INFINITY;
          const bNum = typeof bRaw === 'number' ? bRaw : Number.NEGATIVE_INFINITY;
          if (aNum === bNum) return 0;
          return (aNum < bNum ? -1 : 1) * dir;
        }
        // String/date compare: treat null/empty as empty string so they sort together at one end.
        const aValue = aRaw == null ? '' : String(aRaw);
        const bValue = bRaw == null ? '' : String(bRaw);
        return aValue.localeCompare(bValue) * dir;
      });

      const total = rows.length;
      return { status: 200, data: { data: rows.slice(offset, offset + limit).map(mapClientRecord), total, limit, offset } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read clients');
    }
  }

  if (req.path === '/clients/first-seen' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const rows = sqlite
        .prepare(`SELECT client_id AS clientId, MIN(starts_at) AS firstAppointmentAt
                  FROM appointments
                  WHERE team_id = ? AND client_id IS NOT NULL
                  GROUP BY client_id`)
        .all(teamId) as Array<{ clientId: string; firstAppointmentAt: string | null }>;
      return { status: 200, data: { rows, total: rows.length } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to compute first-seen map');
    }
  }

  if (req.path === '/clients/paging-characterization' && req.method === 'GET') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    try {
      const locationIdRaw = cleanString(req.query.locationId);
      const result = await characterizeClientPaging(config, {
        locationId: locationIdRaw ? Number(locationIdRaw) : undefined,
        maxPages: parseInt(String(req.query.maxPages || '25'), 10) || 25,
      });
      return { status: 200, data: result };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || String(error));
    }
  }

  // POST /clients — add a client by hand (walk-in, lead). YOT is the system
  // of record: save there first, then cache the record exactly as the roster
  // sync would so Client Marketing segments can see it at once.
  if (req.path === '/clients' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const givenName = cleanString(b.givenName ?? b.firstName);
    const mobilePhone = cleanString(b.mobilePhone);
    const homePhone = cleanString(b.homePhone);
    const businessPhone = cleanString(b.businessPhone);
    if (!givenName) return apiError(400, 'BAD_REQUEST', 'givenName (first name) is required');
    const primaryPhone = mobilePhone ?? homePhone ?? businessPhone;
    if (!primaryPhone) return apiError(400, 'BAD_REQUEST', 'a phone number is required (mobilePhone, homePhone or businessPhone)');
    const { db } = initializeDatabase(teamId);
    // Same person twice is the usual mistake; match on the digits of the
    // primary phone against every phone column on the roster.
    const digits = primaryPhone.replace(/\D/g, '').replace(/^1(\d{10})$/, '$1');
    if (digits.length >= 10) {
      const rows = db.select().from(schema.clients).where(eq(schema.clients.teamId, teamId)).all() as schema.Client[];
      const same = (v: string | null | undefined) => !!v && v.replace(/\D/g, '').replace(/^1(\d{10})$/, '$1') === digits;
      const existing = rows.find((r) => same(r.mobilePhone) || same(r.phone) || same(r.homePhone) || same(r.businessPhone));
      if (existing) {
        return apiError(409, 'DUPLICATE_PHONE', `That number already belongs to ${existing.firstName ?? 'a client'} on the roster`, {
          existing: { id: existing.id, firstName: existing.firstName, lastName: existing.lastName, mobilePhone: existing.mobilePhone },
        });
      }
    }
    const payload: Record<string, any> = { givenName, active: true };
    for (const [from, to] of [
      ['surname', 'surname'], ['lastName', 'surname'], ['otherName', 'otherName'], ['mobilePhone', 'mobilePhone'],
      ['homePhone', 'homePhone'], ['businessPhone', 'businessPhone'], ['emailAddress', 'emailAddress'], ['email', 'emailAddress'],
      ['birthday', 'birthday'], ['gender', 'gender'], ['street', 'street'], ['suburb', 'suburb'], ['state', 'state'],
      ['postcode', 'postcode'], ['country', 'country'],
    ] as const) {
      const v = cleanString(b[from]);
      if (v && payload[to] == null) payload[to] = v;
    }
    let saved: Record<string, any>;
    try {
      saved = await saveClient(config, payload, { timeoutMs: 30_000 });
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'YOT rejected the client');
    }
    const newId = saved?.id ?? saved?.privateId;
    if (newId == null) return apiError(502, 'YOT_ERROR', 'YOT saved the client but returned no id');
    // Re-read so the cache holds YOT's canonical shape; fall back to the save
    // reply if the read lags behind the write.
    let record: Record<string, any> | null = null;
    try { record = await fetchClient(config, newId, { timeoutMs: 15_000 }); } catch { record = null; }
    const item = record ?? { ...payload, ...saved, id: newId };
    const sourceLocationId = cleanString(b.sourceLocationId ?? b.locationId);
    const values = mapClientRow(item, { teamId, now: new Date().toISOString(), locationIdRaw: sourceLocationId ?? null });
    const existingRow = db.select().from(schema.clients).where(and(eq(schema.clients.teamId, teamId), eq(schema.clients.id, values.id))).all();
    if (existingRow.length) db.update(schema.clients).set({ ...values }).where(and(eq(schema.clients.teamId, teamId), eq(schema.clients.id, values.id))).run();
    else db.insert(schema.clients).values(values).run();
    const client = db.select().from(schema.clients).where(and(eq(schema.clients.teamId, teamId), eq(schema.clients.id, values.id))).all()[0];
    return { status: 201, data: { ok: true, client, yot: { id: newId, reRead: !!record } } };
  }

  const clientMatch = req.path.match(/^\/clients\/([^/]+)$/);
  if (clientMatch && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const rows = db.select().from(schema.clients).where(and(eq(schema.clients.teamId, teamId), eq(schema.clients.id, clientMatch[1]!))).all();
      if (!rows.length) return apiError(404, 'NOT_FOUND', 'Client not found');
      return { status: 200, data: mapClientDetailRecord(rows[0], buildRelationshipSummary(db, sqlite, teamId, { clientId: rows[0].id })) };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read client');
    }
  }

  const stylistMatch = req.path.match(/^\/stylists\/([^/]+)$/);
  if (stylistMatch && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const rows = db.select().from(schema.stylists).where(and(eq(schema.stylists.teamId, teamId), eq(schema.stylists.id, stylistMatch[1]!))).all();
      if (!rows.length) return apiError(404, 'NOT_FOUND', 'Stylist not found');
      return { status: 200, data: mapStylistDetailRecord(rows[0], buildRelationshipSummary(db, sqlite, teamId, { stylistId: rows[0].privateId })) };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read stylist');
    }
  }

  if (req.path === '/stylists' && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const { limit, offset } = parsePagination(req.query);
      const activeFilter = parseBooleanFilter(req.query.active);
      const locationFilter = cleanString(req.query.locationId || req.query.location);
      const stylistFilter = cleanString(req.query.stylistId || req.query.stylist || req.query.staffId);
      const clientFilter = cleanString(req.query.clientId || req.query.client);
      const search = cleanString(req.query.search || req.query.q);

      let rows = db.select().from(schema.stylists).where(eq(schema.stylists.teamId, teamId)).all() as schema.Stylist[];
      if (activeFilter !== null) rows = rows.filter((row) => row.active === activeFilter);
      if (locationFilter) rows = rows.filter((row) => row.locationId === locationFilter || row.sourceLocationId === locationFilter);
      if (stylistFilter) rows = rows.filter((row) => row.id === stylistFilter || row.privateId === stylistFilter);
      if (clientFilter) {
        const allowedStylistIds = stylistIdsWithAppointmentsForClient(sqlite, teamId, clientFilter);
        rows = rows.filter((row) => allowedStylistIds.has(row.privateId || '') || allowedStylistIds.has(row.id));
      }
      if (search) {
        const term = search.toLowerCase();
        rows = rows.filter((row) =>
          [row.fullName, row.givenName, row.surname, row.emailAddress, row.mobilePhone, row.privateId]
            .some((value) => String(value || '').toLowerCase().includes(term))
        );
      }

      rows.sort((a, b) => String(a.fullName || a.givenName || '').localeCompare(String(b.fullName || b.givenName || '')));
      const total = rows.length;
      return { status: 200, data: { data: rows.slice(offset, offset + limit).map(mapStylistRecord), total, limit, offset } };
    } catch (error: any) {
      if (String(error?.message || '').toLowerCase().includes('no such table')) {
        return { status: 200, data: { data: [], total: 0, limit: parsePagination(req.query).limit, offset: parsePagination(req.query).offset } };
      }
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read stylists');
    }
  }

  if (req.path === '/clients/sync' && req.method === 'POST') {
    // The heavy clients walk is implemented in ../sync/sync-clients so it can
    // also run OUT-OF-PROCESS (scripts/sync-clients.ts) — see that module's
    // header for why (DB-corruption avoidance). This route is a thin adapter.
    try {
      const result = await runClientsSync({
        teamId,
        startPage: req.query.startPage != null && req.query.startPage !== '' ? Number(req.query.startPage) : undefined,
        maxPages: req.query.maxPages != null && req.query.maxPages !== '' ? Number(req.query.maxPages) : undefined,
        locationId: cleanString(req.query.locationId) ? Number(cleanString(req.query.locationId)) : undefined,
        pageTimeoutMs: req.query.pageTimeoutMs != null && req.query.pageTimeoutMs !== '' ? Number(req.query.pageTimeoutMs) : undefined,
        pageRetries: req.query.pageRetries != null && req.query.pageRetries !== '' ? Number(req.query.pageRetries) : undefined,
        retryBackoffMs: req.query.retryBackoffMs != null && req.query.retryBackoffMs !== '' ? Number(req.query.retryBackoffMs) : undefined,
        maxSkippedPages: req.query.maxSkippedPages != null && req.query.maxSkippedPages !== '' ? Number(req.query.maxSkippedPages) : undefined,
      });
      return { status: 200, data: result };
    } catch (error: any) {
      if (error instanceof NotConfiguredError) return apiError(400, 'NOT_CONFIGURED', error.message);
      return apiError(502, 'YOT_ERROR', error?.message || String(error));
    }
  }

  if (req.path === '/stylists/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');

    const startedAt = new Date().toISOString();
    const runId = randomUUID();
    try {
      const { db } = initializeDatabase(teamId);
      db.insert(schema.syncRuns).values({ id: runId, teamId, resource: 'stylists', status: 'running', startedAt }).run();
      const locations = await fetchLocations(config);
      const activeLocations = locations.filter((item) => item?.id != null && item?.active !== false);
      const now = new Date().toISOString();
      let rowsSeen = 0;
      let rowsWritten = 0;
      for (const location of activeLocations) {
        const locationId = String(location.id);
        const raw = await fetchLocationStaff(config, Number(location.id), { services: true });
        rowsSeen += raw.length;
        for (const item of raw) {
          if (item?.id == null) continue;
          const stylistId = String(item.id);
          let profile: Record<string, any> | null = null;
          try {
            profile = await fetchStaffProfile(config, Number(item.id));
          } catch {}
          const profileDetails = collectStylistProfileDetails(profile);
          const values: schema.NewStylist = {
            id: `${locationId}:${stylistId}`,
            teamId,
            locationId,
            privateId: stylistId,
            givenName: cleanString(profile?.givenName ?? profile?.firstName ?? item.givenName ?? item.firstName),
            surname: cleanString(profile?.surname ?? profile?.lastName ?? item.surname ?? item.lastName),
            fullName: normalizeFullName(profile ?? item),
            initial: cleanString(item.initial ?? profile?.initial),
            jobTitle: cleanString(profile?.jobTitle ?? item.jobTitle),
            jobDescription: cleanString(profile?.jobDescription ?? item.jobDescription),
            emailAddress: cleanString(profile?.emailAddress ?? item.emailAddress),
            mobilePhone: cleanString(profile?.mobilePhone ?? item.mobilePhone),
            active: typeof item.active === 'boolean' ? item.active : null,
            sourceLocationId: locationId,
            serviceCategoryNames: JSON.stringify(profileDetails.categoryNames),
            serviceIds: JSON.stringify(profileDetails.serviceIds),
            serviceNames: JSON.stringify(profileDetails.serviceNames),
            profileRaw: profile ? JSON.stringify(profile) : null,
            raw: JSON.stringify(item),
            syncedAt: now,
          };
          const existing = db.select().from(schema.stylists).where(eq(schema.stylists.id, values.id)).all();
          if (existing.length) {
            db.update(schema.stylists).set({ ...values }).where(eq(schema.stylists.id, values.id)).run();
          } else {
            db.insert(schema.stylists).values(values).run();
          }
          rowsWritten++;
        }
      }

      upsertSyncState(db, teamId, 'stylists', { lastSyncedAt: now, lastSuccessAt: now, lastError: null, rowCount: rowsWritten });
      db.update(schema.syncRuns).set({ status: 'success', completedAt: now, rowsSeen, rowsWritten, pageCount: activeLocations.length, notes: `locations=${activeLocations.length}` }).where(eq(schema.syncRuns.id, runId)).run();
      return { status: 200, data: { ok: true, synced: rowsWritten, rowsSeen, locationCount: activeLocations.length, startedAt, completedAt: now } };
    } catch (error: any) {
      const errMsg = error?.message || String(error);
      const now = new Date().toISOString();
      try {
        const { db } = initializeDatabase(teamId);
        db.update(schema.syncRuns).set({ status: 'error', completedAt: now, error: errMsg }).where(eq(schema.syncRuns.id, runId)).run();
        upsertSyncState(db, teamId, 'stylists', { lastSyncedAt: now, lastError: errMsg });
      } catch {}
      return apiError(502, 'YOT_ERROR', errMsg);
    }
  }

  if (req.path === '/appointments' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      // view=aggregate returns the slim projection the dashboard's roll-ups
      // need, and is the only view allowed to page in bulk.
      const aggregate = cleanString(req.query.view) === 'aggregate';
      const { limit, offset } = parsePagination(req.query, aggregate ? AGGREGATE_PAGE_LIMIT : 500);
      const search = cleanString(req.query.search || req.query.q);
      const filters = {
        locationId: cleanString(req.query.locationId || req.query.location),
        stylistId: cleanString(req.query.stylistId || req.query.stylist || req.query.staffId),
        clientId: cleanString(req.query.clientId || req.query.client),
        appointmentId: cleanString(req.query.appointmentId || req.query.appointment),
        statusCode: cleanString(req.query.statusCode || req.query.status),
        categoryId: cleanString(req.query.categoryId || req.query.category),
        startsAfter: cleanString(req.query.startsAfter || req.query.startAtGte || req.query.dateFrom),
        startsBefore: cleanString(req.query.startsBefore || req.query.startAtLte || req.query.dateTo),
        search,
      };

      // Search filter spans joined fields (clientName, stylistName, etc.) and
      // can't be cheaply pushed into SQL. Pass a post-filter callback that
      // runs after the WHERE clause has narrowed the working set.
      const searchPostFilter = search
        ? (rows: schema.Appointment[]): schema.Appointment[] => {
            const term = search.toLowerCase();
            const lookups = buildAppointmentLookupsForRows(db, teamId, rows);
            return rows.filter((row) => {
              const mapped = mapAppointmentRecordWithLookups(row, lookups);
              return [
                row.appointmentId,
                row.internalId,
                row.clientId,
                mapped.clientName,
                mapped.clientPhone,
                mapped.locationName,
                mapped.stylistName,
                mapped.serviceName,
                row.serviceNameRaw,
                row.categoryName,
                row.status,
                row.statusCode,
                row.statusDescription,
                row.descriptionText,
                row.clientNotes,
              ].some((value) => String(value || '').toLowerCase().includes(term));
            });
          }
        : undefined;

      const { rows, total } = listAppointmentsForRequest(
        db, teamId, filters, { limit, offset }, searchPostFilter,
        aggregate ? AGGREGATE_COLUMNS : undefined,
      );
      const lookups = buildAppointmentLookupsForRows(db, teamId, rows, { includeClients: !aggregate });
      return {
        status: 200,
        data: {
          data: aggregate
            ? rows.map((row) => mapAppointmentAggregateRecord(row, lookups))
            : rows.map((row) => mapAppointmentRecordWithLookups(row, lookups)),
          total,
          limit,
          offset,
        },
      };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read appointments');
    }
  }

  if (req.path === '/stylists-by-location' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const startsAfter  = cleanString(req.query.startsAfter  || req.query.startAtGte || req.query.dateFrom);
      const startsBefore = cleanString(req.query.startsBefore || req.query.startAtLte || req.query.dateTo);
      return {
        status: 200,
        data: { data: stylistsByLocationForRange(db, teamId, { startsAfter, startsBefore }) },
      };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read stylists by location');
    }
  }

  const appointmentMatch = req.path.match(/^\/appointments\/([^/]+)$/);
  if (appointmentMatch && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const requestedId = appointmentMatch[1]!;
      let rows = db.select().from(schema.appointments).where(and(eq(schema.appointments.teamId, teamId), eq(schema.appointments.id, requestedId))).all() as schema.Appointment[];
      if (!rows.length) {
        rows = db.select().from(schema.appointments).where(and(eq(schema.appointments.teamId, teamId), eq(schema.appointments.appointmentId, requestedId))).all() as schema.Appointment[];
      }
      if (!rows.length) return apiError(404, 'NOT_FOUND', 'Appointment not found');
      rows.sort((a, b) => String(b.startAt || b.startsAt || '').localeCompare(String(a.startAt || a.startsAt || '')));
      const lookups = buildAppointmentLookupsForRows(db, teamId, rows.slice(0, 1));
      return { status: 200, data: mapAppointmentDetailRecord(rows[0], lookups) };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read appointment');
    }
  }

  if (req.path === '/appointments/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');

    const startedAt = new Date().toISOString();
    const runId = randomUUID();
    let window: AppointmentsSyncWindow;
    try {
      window = resolveAppointmentsSyncWindow(req.query, Date.now(), () => autoResumeRange(teamId, 'appointments').lookbackDays);
    } catch (error: any) {
      return apiError(400, 'BAD_REQUEST', error?.message || 'invalid sync window');
    }
    const { lookbackDays, forwardDays, windowStartDate, windowEndDate, date, enddate } = window;
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      db.insert(schema.syncRuns).values({ id: runId, teamId, resource: 'appointments', status: 'running', startedAt, notes: window.note }).run();
      const locations = await fetchLocations(config);
      const activeLocations = locations.filter((item) => item?.id != null && item?.active !== false);
      const now = new Date().toISOString();
      const rawCutoff = rawRetentionCutoff();
      let appointmentsPruned = 0;
      let rowsSeen = 0;
      let rowsWritten = 0;
      let locationsSynced = 0;
      for (const location of activeLocations) {
        const locationId = String(location.id);
        const staff = await fetchLocationStaff(config, Number(location.id), { services: true });
        const actor = staff.find((item) => item?.id != null);
        if (!actor?.id) continue;
        const serviceRows = db.select().from(schema.services).where(and(eq(schema.services.teamId, teamId), eq(schema.services.locationId, locationId))).all() as schema.Service[];
        const serviceNameToId = new Map<string, string>();
        for (const row of serviceRows) {
          const norm = normalizeNameForLookup(row.name);
          if (norm && row.privateId) serviceNameToId.set(norm, row.privateId);
        }
        const payload = await fetchAppointmentsRange(config, { locationId: Number(location.id), staffId: Number(actor.id), date, enddate });
        const appointments = extractAppointmentsRangeRows(payload);
        const statuses = Array.isArray(payload?.statuses) ? payload.statuses : [];
        const categories = Array.isArray(payload?.categories) ? payload.categories : [];
        const statusById = new Map<string, Record<string, any>>();
        const categoryById = new Map<string, Record<string, any>>();
        for (const item of statuses) if (item?.id != null) statusById.set(String(item.id), item);
        for (const item of categories) if (item?.id != null) categoryById.set(String(item.id), item);
        rowsSeen += appointments.length;
        for (const item of appointments) {
          if (item?.appointmentId == null) continue;
          const appointmentId = String(item.appointmentId);
          const serviceNameRaw = cleanString(item.service);
          const serviceNameNorm = normalizeNameForLookup(item.service);
          const statusId = cleanString(item.status);
          const categoryId = cleanString(item.category);
          const statusMeta = statusId ? statusById.get(statusId) : null;
          const categoryMeta = categoryId ? categoryById.get(categoryId) : null;
          const startAt = localIsoFromParts(item, 'startHour', 'startMinute');
          const values: schema.NewAppointment = {
            id: `${locationId}:${appointmentId}`,
            teamId,
            appointmentId,
            internalId: cleanString(item.id),
            clientId: cleanString(item.clientId),
            clientName: cleanString(item.clientName),
            clientPhone: cleanString(item.clientPhone),
            clientNotes: cleanString(item.clientNotes),
            staffId: cleanString(item.resourceId),
            stylistId: cleanString(item.resourceId),
            serviceId: serviceNameNorm ? serviceNameToId.get(serviceNameNorm) ?? null : null,
            serviceNameRaw,
            serviceNameNorm,
            locationId,
            startsAt: startAt,
            endsAt: localIsoFromParts(item, 'endHour', 'endMinute'),
            startAt,
            endAt: localIsoFromParts(item, 'endHour', 'endMinute'),
            status: cleanString(statusMeta?.description ?? item.status),
            statusCode: cleanString(statusMeta?.code ?? item.status),
            statusDescription: cleanString(statusMeta?.description),
            categoryId,
            categoryName: cleanString(categoryMeta?.description),
            durationMinutes: computeDurationMinutes(item),
            descriptionHtml: cleanString(item.description),
            descriptionText: stripHtml(item.description),
            referrer: cleanString(item.referrer),
            promotionCode: cleanString(item.promotionCode),
            arrivalNote: cleanString(item.arrivalNote),
            reminderSent: typeof item.reminderSent === 'boolean' ? item.reminderSent : null,
            cancelledFlag: typeof item.cancelled === 'boolean' ? item.cancelled : null,
            onlineBooking: typeof item.onlineBooking === 'boolean' ? item.onlineBooking : null,
            newClient: typeof item.newClient === 'boolean' ? item.newClient : null,
            isClass: typeof item.isClass === 'boolean' ? item.isClass : null,
            processingLength: typeof item.processingLength === 'number' ? item.processingLength : null,
            total: null,
            grossAmount: null,
            discountAmount: null,
            netAmount: null,
            createdAtRemote: cleanString(item.createdAt),
            createdBy: cleanString(item.createdBy),
            updatedAtRemote: cleanString(item.updatedAt),
            updatedBy: cleanString(item.updatedBy),
            raw: rawForStorage(item, startAt, rawCutoff),
            syncedAt: now,
          };
          const existing = db.select().from(schema.appointments).where(eq(schema.appointments.id, values.id)).all();
          if (existing.length) {
            db.update(schema.appointments).set({ ...values }).where(eq(schema.appointments.id, values.id)).run();
          } else {
            db.insert(schema.appointments).values(values).run();
          }
          rowsWritten++;
        }

        // Prune this location's cached appointments that fall inside the
        // fetched window but the current feed no longer returns (e.g. a stylist
        // who left the shop — their appointments drop out of /appointmentsrange
        // but the upsert-only sync would otherwise keep them forever). Guarded
        // by a non-empty feed so a zombie/empty response can't wipe good data.
        const seen = new Set(
          appointments.map((a: any) => (a?.appointmentId != null ? String(a.appointmentId) : '')).filter(Boolean),
        );
        if (seen.size > 0) {
          const cached = sqlite.prepare(
            `SELECT id, appointment_id AS appointmentId, start_at AS startAt
               FROM appointments WHERE team_id = ? AND location_id = ?`,
          ).all(teamId, locationId) as Array<{ id: string; appointmentId: string | null; startAt: string | null }>;
          for (const staleId of selectStaleAppointmentRows(cached, seen, windowStartDate, windowEndDate)) {
            db.delete(schema.appointments).where(eq(schema.appointments.id, staleId)).run();
            appointmentsPruned++;
          }
        }
        locationsSynced++;
      }

      // Safety net for the rare case where the same appointment is returned
      // under two locations within a single run: collapse any appointmentId
      // still cached under >1 location to a single best copy.
      let duplicatesPruned = 0;
      if (rowsWritten > 0) {
        const dupRows = sqlite.prepare(
          `SELECT id, appointment_id AS appointmentId, status_description AS statusDescription, synced_at AS syncedAt
             FROM appointments
            WHERE team_id = ? AND appointment_id IN (
              SELECT appointment_id FROM appointments
               WHERE team_id = ? AND appointment_id IS NOT NULL
               GROUP BY appointment_id HAVING COUNT(DISTINCT location_id) > 1)`,
        ).all(teamId, teamId) as Array<{ id: string; appointmentId: string | null; statusDescription: string | null; syncedAt: string | null }>;
        for (const dupId of selectDuplicateAppointmentRows(dupRows)) {
          db.delete(schema.appointments).where(eq(schema.appointments.id, dupId)).run();
          duplicatesPruned++;
        }
      }

      // Appointments that have aged past the retention window lose their
      // stored YOT payload; see ./appointment-raw-retention.
      const rawTrimmed = trimAppointmentRaw(sqlite, teamId, rawCutoff);

      upsertSyncState(db, teamId, 'appointments', { lastSyncedAt: now, lastSuccessAt: now, lastError: null, rowCount: rowsWritten });
      db.update(schema.syncRuns).set({ status: 'success', completedAt: now, rowsSeen, rowsWritten, pageCount: locationsSynced, notes: `lookbackDays=${lookbackDays}; locations=${locationsSynced}; appointmentsPruned=${appointmentsPruned}; duplicatesPruned=${duplicatesPruned}; rawTrimmed=${rawTrimmed}` }).where(eq(schema.syncRuns.id, runId)).run();
      return { status: 200, data: { ok: true, synced: rowsWritten, rowsSeen, locationCount: locationsSynced, lookbackDays, appointmentsPruned, duplicatesPruned, rawTrimmed, startedAt, completedAt: now } };
    } catch (error: any) {
      const errMsg = error?.message || String(error);
      const now = new Date().toISOString();
      try {
        const { db } = initializeDatabase(teamId);
        db.update(schema.syncRuns).set({ status: 'error', completedAt: now, error: errMsg }).where(eq(schema.syncRuns.id, runId)).run();
        upsertSyncState(db, teamId, 'appointments', { lastSyncedAt: now, lastError: errMsg });
      } catch {}
      return apiError(502, 'YOT_ERROR', errMsg);
    }
  }

  const serviceMatch = req.path.match(/^\/services\/([^/]+)$/);
  if (serviceMatch && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const rows = db.select().from(schema.services).where(and(eq(schema.services.teamId, teamId), eq(schema.services.id, serviceMatch[1]!))).all();
      if (!rows.length) return apiError(404, 'NOT_FOUND', 'Service not found');
      return { status: 200, data: mapServiceDetailRecord(rows[0]) };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read service');
    }
  }

  if (req.path === '/services' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const { limit, offset } = parsePagination(req.query);
      const locationFilter = cleanString(req.query.locationId || req.query.location);
      const activeFilter = parseBooleanFilter(req.query.active);
      const search = cleanString(req.query.search || req.query.q);
      let rows = db.select().from(schema.services).where(eq(schema.services.teamId, teamId)).all() as schema.Service[];
      if (locationFilter) rows = rows.filter((row) => row.locationId === locationFilter);
      if (activeFilter !== null) rows = rows.filter((row) => row.active === activeFilter);
      if (search) {
        const term = search.toLowerCase();
        rows = rows.filter((row) => [row.name, row.id].some((value) => String(value || '').toLowerCase().includes(term)));
      }
      rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
      const total = rows.length;
      return { status: 200, data: { data: rows.slice(offset, offset + limit).map(mapServiceRecord), total, limit, offset } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read services');
    }
  }

  if (req.path === '/services/sync' && req.method === 'POST') {
    const config = readYotConfig(teamId);
    if (!config) return apiError(400, 'NOT_CONFIGURED', 'YOT apiKey not set for this team. POST /config first.');

    const startedAt = new Date().toISOString();
    const runId = randomUUID();
    try {
      const { db } = initializeDatabase(teamId);
      db.insert(schema.syncRuns).values({ id: runId, teamId, resource: 'services', status: 'running', startedAt }).run();
      const locations = await fetchLocations(config);
      const activeLocations = locations.filter((item) => item?.id != null && item?.active !== false);
      const now = new Date().toISOString();
      let rowsSeen = 0;
      let rowsWritten = 0;
      for (const location of activeLocations) {
        const locationId = String(location.id);
        const categories = await fetchLocationServices(config, Number(location.id));
        for (const category of categories) {
          const services = Array.isArray(category?.services) ? category.services : [];
          rowsSeen += services.length;
          for (const item of services) {
            if (item?.serviceId == null) continue;
            const serviceId = String(item.serviceId);
            const staffPrices = Array.isArray(item?.staffPrices) ? item.staffPrices : [];
            const nonEmptyStaffPrices = staffPrices.filter((row: any) => cleanString(row?.price) != null);
            const values: schema.NewService = {
              id: `${locationId}:${serviceId}`,
              teamId,
              locationId,
              privateId: serviceId,
              name: cleanString(item.serviceName ?? item.name),
              categoryId: cleanString(item.categoryId ?? category?.categoryId),
              categoryName: cleanString(item.categoryName ?? category?.category),
              durationMinutes: parseDurationMinutes(item.length),
              lengthDisplay: cleanString(item.length),
              price: typeof item.priceValue === 'number' ? item.priceValue : null,
              priceDisplay: cleanString(item.price),
              description: cleanString(item.description),
              active: typeof item.active === 'boolean' ? item.active : null,
              staffPriceCount: staffPrices.length || 0,
              staffPriceOverrides: JSON.stringify(nonEmptyStaffPrices),
              raw: JSON.stringify({ ...item, locationId, category: cleanString(category?.category) }),
              syncedAt: now,
            };
            const existing = db.select().from(schema.services).where(eq(schema.services.id, values.id)).all();
            if (existing.length) {
              db.update(schema.services).set({ ...values }).where(eq(schema.services.id, values.id)).run();
            } else {
              db.insert(schema.services).values(values).run();
            }
            rowsWritten++;
          }
        }
      }
      upsertSyncState(db, teamId, 'services', { lastSyncedAt: now, lastSuccessAt: now, lastError: null, rowCount: rowsWritten });
      db.update(schema.syncRuns).set({ status: 'success', completedAt: now, rowsSeen, rowsWritten, pageCount: activeLocations.length, notes: `locations=${activeLocations.length}` }).where(eq(schema.syncRuns.id, runId)).run();
      return { status: 200, data: { ok: true, synced: rowsWritten, rowsSeen, locationCount: activeLocations.length, startedAt, completedAt: now } };
    } catch (error: any) {
      const errMsg = error?.message || String(error);
      const now = new Date().toISOString();
      try {
        const { db } = initializeDatabase(teamId);
        db.update(schema.syncRuns).set({ status: 'error', completedAt: now, error: errMsg }).where(eq(schema.syncRuns.id, runId)).run();
        upsertSyncState(db, teamId, 'services', { lastSyncedAt: now, lastError: errMsg });
      } catch {}
      return apiError(502, 'YOT_ERROR', errMsg);
    }
  }

  if (req.path === '/sync-state' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const rows = db.select().from(schema.syncState).where(eq(schema.syncState.teamId, teamId)).all();
      return { status: 200, data: { state: rows } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read sync state');
    }
  }

  // ---- GET /sync-status ----
  // sync_state answers "when did this last run". It does NOT answer "how much
  // history does it hold", and that gap is exactly what let the stylist
  // leaderboard show "—" for a whole month: staff_work_summary_facts had 7
  // days of data while staff_performance_facts had 214, and nothing surfaced
  // the difference. This joins each resource's freshness to its actual
  // coverage.
  if (req.path === '/sync-status' && req.method === 'GET') {
    try {
      const { db, sqlite } = initializeDatabase(teamId);
      const state = db.select().from(schema.syncState).where(eq(schema.syncState.teamId, teamId)).all() as any[];

      // Resource → the table and date expression that define its coverage.
      // Reference data (locations, stylists, services, clients) has no date
      // dimension; it reports row counts only rather than a fake range.
      // `grain` decides whether "missing days" is a meaningful number.
      // staff_retention_facts is one row per PERIOD (monthly windows), so
      // counting absent calendar days there reports ~205 missing on a healthy
      // table. A status report whose loudest number is a false alarm gets
      // ignored, so period-grained sources report their span and leave the
      // gap count null.
      const COVERAGE: Record<string, { table: string; dateExpr: string; grain: 'day' | 'period' }> = {
        revenue_facts: { table: 'revenue_facts', dateExpr: 'date', grain: 'day' },
        staff_performance_facts: { table: 'staff_performance_facts', dateExpr: 'date', grain: 'day' },
        staff_work_summary_facts: { table: 'staff_work_summary_facts', dateExpr: 'date', grain: 'day' },
        staff_popularity_facts: { table: 'staff_popularity_facts', dateExpr: 'date', grain: 'day' },
        staff_cashout_facts: { table: 'staff_cashout_facts', dateExpr: 'date', grain: 'day' },
        staff_retention_facts: { table: 'staff_retention_facts', dateExpr: 'period_start', grain: 'period' },
        monthly_revenue_summary_facts: { table: 'monthly_revenue_summary_facts', dateExpr: "year_month || '-01'", grain: 'period' },
        location_coverage_facts: { table: 'location_coverage_facts', dateExpr: 'date', grain: 'day' },
        appointments: { table: 'appointments', dateExpr: 'substr(starts_at,1,10)', grain: 'day' },
        promotion_usage: { table: 'promotion_usage', dateExpr: 'substr(used_at,1,10)', grain: 'day' },
      };
      const ROW_ONLY: Record<string, string> = {
        stylists: 'stylists', services: 'services', locations: 'locations',
      };

      // `clients` used to sit in ROW_ONLY, reporting only a row count — and a
      // healthy-looking 187,165 rows is exactly how a 10-week sync stall stayed
      // invisible: the paginated /clients walk had parked on a page that 500s
      // every attempt, and by 2026-08-25 roughly 47% of the clients who had
      // visited in the trailing year were absent from the roster (and so
      // unreachable by SMS marketing, which joins clients for the phone).
      //
      // Reference data has no date range, but it does have a coverage question:
      // of the clients the appointments stream actually references, how many do
      // we hold? That linkage number is the one that would have screamed.
      const CLIENT_LINKAGE_WINDOW_DAYS = 365;
      const clientLinkage = () => {
        const since = new Date(Date.now() - CLIENT_LINKAGE_WINDOW_DAYS * 86_400_000).toISOString();
        const r = sqlite.prepare(`
          SELECT COUNT(*) AS referenced, SUM(CASE WHEN c.id IS NULL THEN 1 ELSE 0 END) AS missing
          FROM (
            SELECT DISTINCT a.client_id AS id
            FROM appointments a
            WHERE a.team_id = ? AND a.start_at >= ?
              AND a.client_id IS NOT NULL AND a.client_id <> '' AND a.client_id <> '0'
          ) a
          LEFT JOIN clients c ON c.id = a.id
        `).get(teamId, since) as { referenced: number; missing: number };
        const referenced = Number(r?.referenced ?? 0);
        const missing = Number(r?.missing ?? 0);
        return {
          windowDays: CLIENT_LINKAGE_WINDOW_DAYS,
          referenced,
          present: referenced - missing,
          missing,
          missingPct: referenced ? Math.round((missing / referenced) * 1000) / 10 : 0,
        };
      };

      const resources = state.map((row) => {
        const resource = String(row.resource);
        const out: Record<string, unknown> = {
          resource,
          lastSyncedAt: row.lastSyncedAt ?? null,
          lastSuccessAt: row.lastSuccessAt ?? null,
          lastError: row.lastError ?? null,
          rowCount: row.rowCount ?? null,
          coverage: null,
        };
        const cov = COVERAGE[resource];
        if (cov) {
          try {
            const r = sqlite.prepare(
              `SELECT min(${cov.dateExpr}) AS earliest, max(${cov.dateExpr}) AS latest,
                      count(DISTINCT ${cov.dateExpr}) AS days, count(*) AS rows
                 FROM ${cov.table} WHERE team_id = ?`,
            ).get(teamId) as { earliest: string | null; latest: string | null; days: number; rows: number };
            // spanDays is the calendar distance between the ends; `days` is how
            // many of those actually hold data. A large gap between the two is
            // the signal that a backfill never ran or a sync has been failing
            // quietly.
            let spanDays: number | null = null;
            if (r.earliest && r.latest) {
              const ms = Date.parse(`${r.latest}T00:00:00Z`) - Date.parse(`${r.earliest}T00:00:00Z`);
              if (Number.isFinite(ms)) spanDays = Math.round(ms / 86400000) + 1;
            }
            out.coverage = {
              grain: cov.grain,
              earliest: r.earliest, latest: r.latest,
              days: r.days, spanDays, rows: r.rows,
              missingDays: cov.grain === 'day' && spanDays != null ? Math.max(0, spanDays - r.days) : null,
            };
          } catch {
            out.coverage = null;   // table absent on an older DB
          }
        } else if (resource === 'clients') {
          try {
            const rows = (sqlite.prepare('SELECT count(*) AS rows FROM clients WHERE team_id = ?').get(teamId) as { rows: number }).rows;
            const linkage = clientLinkage();
            out.coverage = {
              grain: 'reference', earliest: null, latest: null, days: null, spanDays: null,
              rows, missingDays: null, linkage,
            };
          } catch {
            out.coverage = null;
          }
        } else if (ROW_ONLY[resource]) {
          try {
            const r = sqlite.prepare(`SELECT count(*) AS rows FROM ${ROW_ONLY[resource]} WHERE team_id = ?`).get(teamId) as { rows: number };
            out.coverage = { grain: 'reference', earliest: null, latest: null, days: null, spanDays: null, rows: r.rows, missingDays: null };
          } catch {
            out.coverage = null;
          }
        }
        return out;
      }).sort((a, b) => String(a.resource).localeCompare(String(b.resource)));

      return { status: 200, data: { teamId, checkedAt: new Date().toISOString(), resources } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read sync status');
    }
  }

  if (req.path === '/sync-runs' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const { limit, offset } = parsePagination(req.query);
      const resourceFilter = cleanString(req.query.resource);
      let rows = db.select().from(schema.syncRuns).where(eq(schema.syncRuns.teamId, teamId)).all() as schema.SyncRun[];
      if (resourceFilter) rows = rows.filter((row) => row.resource === resourceFilter);
      rows.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
      const total = rows.length;
      return { status: 200, data: { data: rows.slice(offset, offset + limit).map(mapSyncRun), total, limit, offset } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read sync runs');
    }
  }

  // ============================================================
  // Coverage endpoints (staff coverage + light windows + find cover)
  // ============================================================

  if (req.path === '/coverage/sync' && req.method === 'POST') {
    const { db: covDb, sqlite: covSqlite } = initializeDatabase(teamId);
    try {
      const body = (req.body || {}) as {
        locationId?: string;
        date?: string;
        ratios?: { weekday?: number; saturday?: number; sunday?: number };
        averagingDays?: number;
        slotMinutes?: number;
      };
      if (!body.locationId || !body.date) return apiError(400, 'BAD_REQUEST', 'locationId and date required');
      const { syncCoverageForLocationDay } = await import('../coverage/sync');
      const ratios = body.ratios
        ? {
            weekday: Number(body.ratios.weekday) || 10,
            saturday: Number(body.ratios.saturday) || 8,
            sunday: Number(body.ratios.sunday) || 6,
          }
        : undefined;
      const slotMinutes = Number.isFinite(Number(body.slotMinutes)) && Number(body.slotMinutes) > 0
        ? Math.round(Number(body.slotMinutes))
        : undefined;
      const result = await syncCoverageForLocationDay({
        teamId,
        locationId: body.locationId,
        date: body.date,
        ratios,
        averagingDays: body.averagingDays,
        slotMinutes,
      });
      const now = new Date().toISOString();
      // Row count = current cached rows for this team (multiple location-days
      // accumulate; the per-call result rebuilds one week of one location).
      let rowCount: number | null = null;
      try {
        const r = covSqlite.prepare('SELECT COUNT(*) AS c FROM location_coverage_facts WHERE team_id = ?').get(teamId) as { c: number };
        rowCount = r?.c ?? null;
      } catch { /* tolerate missing table */ }
      upsertSyncState(covDb, teamId, 'location_coverage_facts', {
        lastSyncedAt: now, lastSuccessAt: now, lastError: null, rowCount,
      });
      const { holidaysByDate } = await import('../coverage/sync-holidays');
      const holidayName = holidaysByDate(covSqlite, teamId, [body.date!], body.locationId).get(body.date!) ?? null;
      return { status: 200, data: { ...result, holiday: holidayName ? { name: holidayName } : null } };
    } catch (err: any) {
      const msg = err?.message || 'Coverage sync failed';
      const now = new Date().toISOString();
      upsertSyncState(covDb, teamId, 'location_coverage_facts', { lastSyncedAt: now, lastError: msg });
      if (err?.name === 'MvcAuthMissingError') return apiError(412, 'MVC_AUTH_MISSING', msg);
      if (err?.name === 'MvcAuthExpiredError') return apiError(401, 'MVC_AUTH_EXPIRED', msg);
      return apiError(500, 'COVERAGE_SYNC_FAILED', msg);
    }
  }

  if (req.path === '/coverage/slots' && req.method === 'GET') {
    const locationId = cleanString(req.query.locationId);
    const date = cleanString(req.query.date);
    if (!locationId || !date) return apiError(400, 'BAD_REQUEST', 'locationId and date required');
    const { readCachedCoverage } = await import('../coverage/sync');
    const cached = readCachedCoverage(teamId, locationId, date);
    if (!cached) return apiError(404, 'NO_COVERAGE_CACHE', 'Run /coverage/sync first');
    const { holidaysByDate } = await import('../coverage/sync-holidays');
    const { sqlite: covSqlite } = initializeDatabase(teamId);
    const holidayName = holidaysByDate(covSqlite, teamId, [date], locationId).get(date) ?? null;
    return { status: 200, data: { ...cached, holiday: holidayName ? { name: holidayName } : null } };
  }

  if (req.path === '/coverage/light-windows' && req.method === 'GET') {
    const locationId = cleanString(req.query.locationId);
    const date = cleanString(req.query.date);
    if (!locationId || !date) return apiError(400, 'BAD_REQUEST', 'locationId and date required');
    const { readCachedCoverage, aggregateLightWindows } = await import('../coverage/sync');
    const cached = readCachedCoverage(teamId, locationId, date);
    if (!cached) return apiError(404, 'NO_COVERAGE_CACHE', 'Run /coverage/sync first');
    const windows = aggregateLightWindows(cached.slots);
    return { status: 200, data: { date: cached.date, computedAt: cached.computedAt, windows } };
  }

  // Per-location daily summary across a date range. Uses the same per-DOW
  // 90-day historical average that powers the single-day coverage heatmap,
  // so weekly and daily views agree on "expected demand". Per cell:
  //   appts      = averageByDow[dowOf(date)]      (decimal, expected demand)
  //   stylists   = COUNT(DISTINCT stylist_id) from appointments that day
  //                (actual workers — best available proxy for past rosters)
  //   required   = round(appts / ratio(dayOfWeek))
  //   lightHours = number of business hours during which the per-hour distinct
  //                stylist count fell below the day's `required` value
  //   underCover = lightHours >= LIGHT_HOURS_RED_THRESHOLD (6)
  // Locations with zero appointments across the entire window are omitted.
  // New-client referral sources, broken out by calendar month. For each month
  // overlapping the range we run YOT's ClientNew_2121 report (full calendar
  // month, like /monthly-leadership's per-month figures) and roll the Referrer
  // column up into normalized per-source counts. Cached per (team, month, org)
  // so ranges reuse each month's result and only the current month re-runs.
  if (req.path === '/new-client-referrals' && req.method === 'GET') {
    const startDate = toDateOnlyInput(req.query.startDate || req.query.start);
    const endDate = toDateOnlyInput(req.query.endDate || req.query.end);
    if (!startDate || !endDate) return apiError(400, 'BAD_REQUEST', 'startDate and endDate required (YYYY-MM-DD)');
    const organisationId = Number(cleanString(req.query.organisationId || req.query.org) || String(DEFAULT_REVENUE_ORGANISATION_ID));
    if (!Number.isFinite(organisationId)) return apiError(400, 'BAD_REQUEST', 'organisationId must be a number');
    const refreshParam = cleanString(req.query.refresh);
    const refresh = !!refreshParam && refreshParam !== '0' && refreshParam !== 'false';
    const months = enumerateYearMonths(startDate, endDate);
    try {
      const { runClientNewReport } = await import('../reports/run-client-new');
      const { normalizeReferralSource } = await import('../reports/reports/client-new');
      // Location name → id/franchise, so the dashboard's ownership filter can
      // slice the per-location rows the same way it does other pages.
      const { sqlite } = initializeDatabase(teamId);
      const locRows = sqlite.prepare(
        'SELECT id, name, franchise_id AS franchiseId, franchise_name AS franchiseName FROM locations WHERE team_id = ?',
      ).all(teamId) as Array<{ id: string; name: string; franchiseId: string | null; franchiseName: string | null }>;
      const locMetaByName = new Map<string, { id: string; franchiseId: string; franchiseName: string }>();
      for (const r of locRows) {
        if (r.name) locMetaByName.set(r.name.trim().toLowerCase(), { id: String(r.id), franchiseId: r.franchiseId ? String(r.franchiseId) : '', franchiseName: r.franchiseName || '' });
      }

      const now = Date.now();
      // Per-month, per-location aggregate (full calendar month), cached so a
      // range reuses each month and only the current month re-runs.
      type LocAgg = { total: number; blank: number; bySource: Record<string, number> };
      type MonthByLoc = Record<string, LocAgg>;
      const perMonth: Array<{ ym: string; byLoc: MonthByLoc }> = [];
      for (const ym of months) {
        const cacheKey = `${teamId}::loc::${ym}::${organisationId}`;
        const hit = CLIENT_NEW_REFERRAL_CACHE.get(cacheKey);
        let byLoc: MonthByLoc;
        if (!refresh && hit && (now - hit.at) < CLIENT_NEW_REFERRAL_TTL_MS) {
          byLoc = hit.data as MonthByLoc;
        } else {
          const rows = await runClientNewReport({
            teamId,
            startDateIso: `${ym}-01T00:00:00`,
            endDateIso: `${endOfYearMonth(ym)}T00:00:00`,
            organisationId,
          });
          byLoc = {};
          for (const row of rows) {
            const locName = (row.location || '').trim() || 'Unknown';
            const src = normalizeReferralSource(row.referrer);
            const b = byLoc[locName] || { total: 0, blank: 0, bySource: {} };
            b.total += 1;
            if (!src) b.blank += 1; else b.bySource[src] = (b.bySource[src] || 0) + 1;
            byLoc[locName] = b;
          }
          CLIENT_NEW_REFERRAL_CACHE.set(cacheKey, { at: now, data: byLoc });
        }
        perMonth.push({ ym, byLoc });
      }

      // Build per-location structure + chain-wide totals.
      type LocEntry = {
        locationName: string; locationId: string; franchiseId: string; franchiseName: string;
        total: number; blankTotal: number; specifiedTotal: number;
        sourceTotals: Record<string, number>; sourceByMonth: Record<string, Record<string, number>>;
        blankByMonth: Record<string, number>; totalByMonth: Record<string, number>;
      };
      const locMap = new Map<string, LocEntry>();
      const chainSourceTotals: Record<string, number> = {};
      const chainSourceByMonth: Record<string, Record<string, number>> = {};
      const chainBlankByMonth: Record<string, number> = {};
      const chainTotalByMonth: Record<string, number> = {};
      let chainTotal = 0; let chainBlank = 0; let chainSpecified = 0;
      for (const { ym, byLoc } of perMonth) {
        for (const [locName, agg] of Object.entries(byLoc)) {
          const key = locName.toLowerCase();
          const meta = locMetaByName.get(key);
          const e = locMap.get(key) || {
            locationName: locName, locationId: meta?.id || locName, franchiseId: meta?.franchiseId || '', franchiseName: meta?.franchiseName || '',
            total: 0, blankTotal: 0, specifiedTotal: 0, sourceTotals: {}, sourceByMonth: {}, blankByMonth: {}, totalByMonth: {},
          };
          e.total += agg.total; e.blankTotal += agg.blank;
          e.blankByMonth[ym] = (e.blankByMonth[ym] || 0) + agg.blank;
          e.totalByMonth[ym] = (e.totalByMonth[ym] || 0) + agg.total;
          for (const [src, c] of Object.entries(agg.bySource)) {
            e.specifiedTotal += c;
            e.sourceTotals[src] = (e.sourceTotals[src] || 0) + c;
            (e.sourceByMonth[src] = e.sourceByMonth[src] || {})[ym] = ((e.sourceByMonth[src] || {})[ym] || 0) + c;
            chainSpecified += c;
            chainSourceTotals[src] = (chainSourceTotals[src] || 0) + c;
            (chainSourceByMonth[src] = chainSourceByMonth[src] || {})[ym] = ((chainSourceByMonth[src] || {})[ym] || 0) + c;
          }
          locMap.set(key, e);
          chainTotal += agg.total; chainBlank += agg.blank;
          chainBlankByMonth[ym] = (chainBlankByMonth[ym] || 0) + agg.blank;
          chainTotalByMonth[ym] = (chainTotalByMonth[ym] || 0) + agg.total;
        }
      }

      const toSources = (totals: Record<string, number>, byMonth: Record<string, Record<string, number>>) =>
        Object.keys(totals).map((src) => ({ source: src, total: totals[src], byMonth: byMonth[src] || {} }))
          .sort((a, b) => b.total - a.total || a.source.localeCompare(b.source));
      const locations = [...locMap.values()].map((e) => ({
        locationId: e.locationId, locationName: e.locationName, franchiseId: e.franchiseId, franchiseName: e.franchiseName,
        total: e.total, blankTotal: e.blankTotal, specifiedTotal: e.specifiedTotal,
        sources: toSources(e.sourceTotals, e.sourceByMonth),
        blankByMonth: e.blankByMonth, totalByMonth: e.totalByMonth,
      })).sort((a, b) => b.total - a.total || a.locationName.localeCompare(b.locationName));

      return {
        status: 200,
        data: {
          startDate,
          endDate,
          organisationId,
          months: months.map((ym) => ({ periodKey: ym, label: yearMonthLabel(ym) })),
          sources: toSources(chainSourceTotals, chainSourceByMonth),
          blankByMonth: chainBlankByMonth,
          blankTotal: chainBlank,
          totalByMonth: chainTotalByMonth,
          total: chainTotal,
          specifiedTotal: chainSpecified,
          locations,
        },
      };
    } catch (error: any) {
      return apiError(502, 'YOT_ERROR', error?.message || 'Failed to run ClientNew referral report');
    }
  }

  if (req.path === '/coverage/history' && req.method === 'GET') {
    const start = cleanString(req.query.start);
    const end = cleanString(req.query.end);
    if (!start || !end) return apiError(400, 'BAD_REQUEST', 'start and end required (YYYY-MM-DD)');
    const { ratioForDate, DEFAULT_RATIOS, DEFAULT_AVERAGING_DAYS, DOW_KEYS } = await import('../coverage/types');
    const { averageDailyAppointmentsByDow } = await import('../coverage/sync');
    const ratios = {
      weekday: Number(req.query.weekdayRatio) || DEFAULT_RATIOS.weekday,
      saturday: Number(req.query.saturdayRatio) || DEFAULT_RATIOS.saturday,
      sunday: Number(req.query.sundayRatio) || DEFAULT_RATIOS.sunday,
    };
    const averagingDays = Number(req.query.averagingDays) || DEFAULT_AVERAGING_DAYS;
    const { db, sqlite } = initializeDatabase(teamId);
    const { holidaysByDate } = await import('../coverage/sync-holidays');
    const { attachHolidayToCells } = await import('./coverage-holiday');
    const { isUnderCover } = await import('./coverage-threshold');
    const { classifyAbsenceReason, cleanStaffName } = await import('./staff-attendance');
    type AbsenceKind = NonNullable<ReturnType<typeof classifyAbsenceReason>>;

    type ActualRow = { locationId: string; date: string; stylists: number };
    const actualRows = sqlite.prepare(
      `SELECT location_id AS locationId,
              substr(start_at, 1, 10) AS date,
              COUNT(DISTINCT stylist_id) AS stylists
         FROM appointments
        WHERE team_id = ?
          AND start_at IS NOT NULL
          AND substr(start_at, 1, 10) BETWEEN ? AND ?
          AND stylist_id IS NOT NULL
          AND stylist_id <> ''
        GROUP BY location_id, date`
    ).all(teamId, start, end) as ActualRow[];

    // Read the daily coverage cache. slot_payload already has the per-slot
    // `light` flag, `scheduledStylists` and `averageDailyAppointments` the
    // daily heatmap + drill-down render — surfacing all three here keeps
    // the 10-day view consistent with the views the user can drill into:
    //   - lightHours: copied directly so under-cover state matches.
    //   - peakStylists: max scheduledStylists across the day's slots, NOT
    //     the count of distinct rostered stylistIds. A stylist who only
    //     works the morning shouldn't inflate "stylists on" past what
    //     the hourly view ever shows simultaneously.
    //   - cachedAverageDailyAppts: each cached day's average was computed
    //     with its own sync-time reference date, so reading it back here
    //     guarantees the cell's "avg X/day" matches the drill-down's
    //     "avg X/day" — a live recompute with referenceDate=end would
    //     include today's in-progress sales and future-rostered-but-empty
    //     days, deflating the per-DOW average.
    type CacheRow = { locationId: string; date: string; slot_payload: string | null; rostered_payload: string | null };
    const cacheRows = sqlite.prepare(
      `SELECT location_id AS locationId, date, slot_payload, rostered_payload
         FROM location_coverage_facts
        WHERE team_id = ?
          AND date BETWEEN ? AND ?`
    ).all(teamId, start, end) as CacheRow[];

    type DayMeta = {
      lightHours: number;
      peakStylists: number;
      rosteredStylists: number;
      cachedRequired: number | null;
      cachedAverageDailyAppts: number | null;
      cachedClosed: boolean;
      // Call-outs (sick, no-show, other) for this day, one per stylist, so the
      // 10-day grid and Coverage Notes tile can flag them (0497).
      absent: Array<{ name: string; reason: string; kind: AbsenceKind }>;
    };
    const cacheByLocDate = new Map<string, Map<string, DayMeta>>();
    for (const r of cacheRows) {
      let lightHours = 0;
      let peakStylists = 0;
      let cachedRequired: number | null = null;
      let cachedAverageDailyAppts: number | null = null;
      let cachedClosed = false;
      if (r.slot_payload) {
        try {
          const parsed = JSON.parse(r.slot_payload) as {
            slots?: Array<{ light?: boolean; scheduledStylists?: number; requiredStylists?: number; startsAt?: string; endsAt?: string }>;
            requiredStylists?: number;
            averageDailyAppointments?: number;
            closed?: boolean;
          };
          cachedClosed = parsed.closed === true;
          if (typeof parsed.requiredStylists === 'number') cachedRequired = parsed.requiredStylists;
          if (typeof parsed.averageDailyAppointments === 'number') {
            cachedAverageDailyAppts = parsed.averageDailyAppointments;
          }
          // PERSON-HOURS missing, not slot count. For each short slot we
          // add `(required − scheduled) × slot_minutes / 60`. A 1-hour
          // slot needing 5 with 3 on contributes 2 hours; a 30-min slot
          // needing 5 with 3 on contributes 1 hour. This is what an
          // operator means when they ask "how much staffing did we miss?"
          let personMinutesShort = 0;
          const dayRequired = parsed.requiredStylists ?? 0;
          for (const s of parsed.slots ?? []) {
            const scheduled = typeof s.scheduledStylists === 'number' ? s.scheduledStylists : 0;
            if (scheduled > peakStylists) peakStylists = scheduled;
            // Prefer the slot's own requiredStylists if the slot payload
            // carries it (future-proofing for variable-by-hour staffing
            // levels), else fall back to the day-level required.
            const required = typeof s.requiredStylists === 'number' ? s.requiredStylists : dayRequired;
            const deficit = Math.max(0, required - scheduled);
            if (deficit === 0) continue;
            const a = s.startsAt ? Date.parse(s.startsAt) : NaN;
            const b = s.endsAt ? Date.parse(s.endsAt) : NaN;
            const minutes = Number.isFinite(a) && Number.isFinite(b) && b > a
              ? Math.round((b - a) / 60000)
              : 60; // legacy slot fallback
            personMinutesShort += deficit * minutes;
          }
          lightHours = Math.round((personMinutesShort / 60) * 10) / 10;
        } catch { /* leave defaults */ }
      }
      let rosteredStylists = 0;
      const absentList: DayMeta['absent'] = [];
      if (r.rostered_payload) {
        try {
          const parsed = JSON.parse(r.rostered_payload) as {
            rows?: Array<{ stylistId?: string; stylistName?: string; status?: string; reason?: string }>;
          };
          // A stylist marked absent (sick, no-show, …) on this date is not
          // on the floor even if another row still carries a shift (0495).
          const scheduled = new Set<string>();
          const absent = new Set<string>();
          for (const row of parsed.rows ?? []) {
            if (row.status === 'scheduled' && row.stylistId) scheduled.add(row.stylistId);
            if (row.status === 'absent' && row.stylistId) absent.add(row.stylistId);
          }
          for (const id of absent) scheduled.delete(id);
          rosteredStylists = scheduled.size;
          // First reason per stylist wins, as in /coverage/day-schedule.
          // Closure labels ("Memorial Day", "Closed") are not call-outs.
          const seen = new Set<string>();
          for (const row of parsed.rows ?? []) {
            if (row.status !== 'absent' || !row.stylistId || seen.has(row.stylistId)) continue;
            seen.add(row.stylistId);
            const reason = (row.reason || 'Out').trim() || 'Out';
            const kind = classifyAbsenceReason(row.reason);
            if (!kind) continue;
            absentList.push({ name: cleanStaffName(row.stylistName) || `Stylist ${row.stylistId}`, reason, kind });
          }
          absentList.sort((a, b) => a.name.localeCompare(b.name));
        } catch { /* leave 0 */ }
      }
      let byDate = cacheByLocDate.get(r.locationId);
      if (!byDate) { byDate = new Map(); cacheByLocDate.set(r.locationId, byDate); }
      byDate.set(r.date, { lightHours, peakStylists, rosteredStylists, cachedRequired, cachedAverageDailyAppts, cachedClosed, absent: absentList });
    }

    // Enumerate every day in the window once so we know what columns to emit.
    const days: string[] = [];
    {
      const cursor = new Date(`${start}T00:00:00`);
      const stop = new Date(`${end}T00:00:00`);
      while (cursor <= stop) {
        const yyyy = cursor.getFullYear();
        const mm = String(cursor.getMonth() + 1).padStart(2, '0');
        const dd = String(cursor.getDate()).padStart(2, '0');
        days.push(`${yyyy}-${mm}-${dd}`);
        cursor.setDate(cursor.getDate() + 1);
      }
    }
    function dowOf(dateIso: string) {
      const [y, m, d] = dateIso.split('-').map(Number);
      return DOW_KEYS[new Date(y, (m ?? 1) - 1, d ?? 1).getDay()];
    }

    // Build per-location actual-stylist lookup + the set of locations with
    // any appointments in the window (so we omit dormant admin locations).
    const actualByLoc = new Map<string, Map<string, number>>();
    for (const r of actualRows) {
      let inner = actualByLoc.get(r.locationId);
      if (!inner) { inner = new Map(); actualByLoc.set(r.locationId, inner); }
      inner.set(r.date, r.stylists);
    }

    // Union: any location with appointments OR cached coverage in the
    // window. Forward-looking windows often have no bookings yet, so the
    // cache is the primary signal for which locations have data.
    const locationIds = new Set<string>([
      ...actualByLoc.keys(),
      ...cacheByLocDate.keys(),
    ]);

    // YOT occasionally ships duplicate location records that differ only in
    // capitalization (e.g. "Treaty Oaks St. Aug. Fl." (active=0) vs
    // "Treaty Oaks St. Aug. FL." (active=1)). The inactive duplicate has
    // stale coverage cache rows from older syncs, so it'd otherwise appear
    // as a blank/garbage row on the dashboard. Drop locations flagged
    // inactive on the YOT side.
    const activeLocations = new Set(
      sqlite.prepare(
        `SELECT id FROM locations WHERE team_id = ? AND active = 1`
      ).all(teamId).map((r: any) => String(r.id))
    );
    for (const id of [...locationIds]) {
      if (!activeLocations.has(id)) locationIds.delete(id);
    }

    const data = Array.from(locationIds).map((locationId) => {
      const stylistsByDate = actualByLoc.get(locationId) ?? new Map();
      const { averageByDow, closedByDow } = averageDailyAppointmentsByDow(
        db, sqlite, teamId, locationId, end, averagingDays,
      );
      const cacheByDate = cacheByLocDate.get(locationId);
      const out = days.map((date) => {
        const dow = dowOf(date);
        const meta = cacheByDate?.get(date);
        // A specific-date closure (no shifts and no appointments) can occur
        // on a DOW the shop normally operates. The cache is the authoritative
        // per-date signal; the historical DOW flag only covers recurring
        // closures.
        if (meta?.cachedClosed) {
          return { date, stylists: 0, appts: 0, required: 0, lightHours: 0, underCover: false, closed: true, hasRoster: false };
        }
        if (closedByDow[dow]) {
          return { date, stylists: 0, appts: 0, required: 0, lightHours: 0, underCover: false, closed: true, hasRoster: false };
        }
        const ratio = ratioForDate(date, ratios);
        // Prefer the cached averageDailyAppointments (set at sync time with
        // a sync-date-anchored referenceDate, so it doesn't include today's
        // in-progress sales or future-rostered-but-empty days). Falling
        // back to the live per-DOW average only when no cache exists for
        // the day — that's normally cells outside any synced window.
        const appts = meta?.cachedAverageDailyAppts ?? averageByDow[dow] ?? 0;
        // Required also prefers the cached value so the cell agrees with
        // the daily heatmap even if ratios drifted since sync.
        const required = meta?.cachedRequired ?? (ratio > 0 ? Math.round(appts / ratio) : 0);
        // Peak concurrent rostered stylists across the day's slots — the
        // same number the hourly heatmap shows at its busiest hour. A
        // morning-only + evening-only stylist combo would inflate distinct
        // count to 2 while the floor never actually has both present.
        // Fall back to distinct-rostered (then to actual workers) when
        // no slot payload exists (unsynced day).
        const stylists = meta
          ? (meta.peakStylists > 0 ? meta.peakStylists : meta.rosteredStylists)
          : (stylistsByDate.get(date) ?? 0);
        const lightHours = meta?.lightHours ?? 0;
        const underCover = isUnderCover(lightHours);
        // Only open days carry call-outs; the field is omitted when nobody is out.
        const absentOut = meta?.absent.length ? { absent: meta.absent } : {};
        return { date, stylists, appts, required, lightHours, underCover, closed: false, hasRoster: !!meta, ...absentOut };
      });
      // A holiday closes the shop, so it carries no call-out marker.
      const withHolidays = attachHolidayToCells(out, holidaysByDate(sqlite, teamId, days, locationId))
        .map((cell) => {
          if (!cell.holiday || !('absent' in cell)) return cell;
          const { absent: _dropped, ...rest } = cell;
          return rest;
        });
      return { locationId, days: withHolidays };
    });

    // Mirror the daily heatmap's isRowInactive filter: drop locations where
    // every day in the window is either DOW-closed or has no expected appts
    // AND no rostered stylists. This hides retired/admin/test locations the
    // hourly heatmap also suppresses by default.
    const filtered = data.filter((loc) =>
      loc.days.some((d) => !d.closed && (d.appts > 0 || d.stylists > 0))
    );

    return { status: 200, data: { start, end, ratios, averagingDays, data: filtered } };
  }

  // Coverage day comments — a shared note thread on one (location, date),
  // shown under the stylist schedule in the drill-down modal.
  // GET /coverage/day-comments?locationId=X&date=YYYY-MM-DD → newest first.
  if (req.path === '/coverage/day-comments' && req.method === 'GET') {
    const locationId = cleanString(req.query.locationId);
    const date = cleanString(req.query.date);
    if (!locationId || !date) return apiError(400, 'BAD_REQUEST', 'locationId and date required');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return apiError(400, 'BAD_REQUEST', 'date must be YYYY-MM-DD');
    const { sqlite } = initializeDatabase(teamId);
    const rows = sqlite.prepare(
      `SELECT id, author_email AS authorEmail, author_name AS authorName, body, created_at AS createdAt, updated_at AS updatedAt
         FROM coverage_day_comments
        WHERE team_id = ? AND location_id = ? AND date = ?
        ORDER BY created_at DESC`
    ).all(teamId, locationId, date);
    return { status: 200, data: { comments: rows } };
  }

  // POST /coverage/day-comments { locationId, date, body, authorEmail, authorName }
  if (req.path === '/coverage/day-comments' && req.method === 'POST') {
    const body = (req.body || {}) as Record<string, unknown>;
    const locationId = cleanString(body.locationId);
    const date = cleanString(body.date);
    const text = cleanString(body.body);
    const authorEmail = cleanString(body.authorEmail);
    const authorName = cleanString(body.authorName);
    if (!locationId || !date) return apiError(400, 'BAD_REQUEST', 'locationId and date required');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return apiError(400, 'BAD_REQUEST', 'date must be YYYY-MM-DD');
    if (!text) return apiError(400, 'BAD_REQUEST', 'body required');
    if (!authorEmail) return apiError(400, 'BAD_REQUEST', 'authorEmail required');
    if (text.length > 4000) return apiError(400, 'BAD_REQUEST', 'comment too long (max 4000 chars)');
    const { sqlite } = initializeDatabase(teamId);
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    sqlite.prepare(
      `INSERT INTO coverage_day_comments (id, team_id, location_id, date, author_email, author_name, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, teamId, locationId, date, authorEmail, authorName, text, createdAt);
    return { status: 200, data: { comment: { id, authorEmail, authorName, body: text, createdAt, updatedAt: null } } };
  }

  // PATCH /coverage/day-comments { id, body, authorEmail } — author edits own only.
  if (req.path === '/coverage/day-comments' && req.method === 'PATCH') {
    const body = (req.body || {}) as Record<string, unknown>;
    const id = cleanString(body.id);
    const text = cleanString(body.body);
    const authorEmail = cleanString(body.authorEmail);
    if (!id) return apiError(400, 'BAD_REQUEST', 'id required');
    if (!authorEmail) return apiError(400, 'BAD_REQUEST', 'authorEmail required');
    if (!text) return apiError(400, 'BAD_REQUEST', 'body required');
    if (text.length > 4000) return apiError(400, 'BAD_REQUEST', 'comment too long (max 4000 chars)');
    const { sqlite } = initializeDatabase(teamId);
    const existing = sqlite.prepare(
      `SELECT author_email AS authorEmail, author_name AS authorName, location_id AS locationId, date, created_at AS createdAt
         FROM coverage_day_comments WHERE team_id = ? AND id = ?`
    ).get(teamId, id) as
      | { authorEmail: string; authorName: string | null; locationId: string; date: string; createdAt: string }
      | undefined;
    if (!existing) return apiError(404, 'NOT_FOUND', 'comment not found');
    if (existing.authorEmail !== authorEmail) return apiError(403, 'FORBIDDEN', 'you can only edit your own comments');
    const updatedAt = new Date().toISOString();
    sqlite.prepare(
      `UPDATE coverage_day_comments SET body = ?, updated_at = ? WHERE team_id = ? AND id = ?`
    ).run(text, updatedAt, teamId, id);
    return {
      status: 200,
      data: {
        comment: {
          id,
          locationId: existing.locationId,
          date: existing.date,
          authorEmail: existing.authorEmail,
          authorName: existing.authorName,
          body: text,
          createdAt: existing.createdAt,
          updatedAt,
        },
      },
    };
  }

  // DELETE /coverage/day-comments?id=X&authorEmail=Y — author deletes own only.
  if (req.path === '/coverage/day-comments' && req.method === 'DELETE') {
    const id = cleanString(req.query.id);
    const authorEmail = cleanString(req.query.authorEmail);
    if (!id || !authorEmail) return apiError(400, 'BAD_REQUEST', 'id and authorEmail required');
    const { sqlite } = initializeDatabase(teamId);
    const existing = sqlite.prepare(
      `SELECT author_email AS authorEmail FROM coverage_day_comments WHERE team_id = ? AND id = ?`
    ).get(teamId, id) as { authorEmail: string } | undefined;
    if (!existing) return apiError(404, 'NOT_FOUND', 'comment not found');
    if (existing.authorEmail !== authorEmail) return apiError(403, 'FORBIDDEN', 'you can only delete your own comments');
    sqlite.prepare(`DELETE FROM coverage_day_comments WHERE team_id = ? AND id = ?`).run(teamId, id);
    return { status: 200, data: { ok: true, id } };
  }

  // GET /coverage/day-comments/range?start=YYYY-MM-DD&end=YYYY-MM-DD
  // Every comment across all locations in [start, end] — powers the Coverage
  // Notes roll-up page. Ordered by location, then date, then newest-first.
  if (req.path === '/coverage/day-comments/range' && req.method === 'GET') {
    const start = cleanString(req.query.start);
    const end = cleanString(req.query.end);
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    if (!start || !end) return apiError(400, 'BAD_REQUEST', 'start and end required');
    if (!ymd.test(start) || !ymd.test(end)) return apiError(400, 'BAD_REQUEST', 'start and end must be YYYY-MM-DD');
    if (start > end) return apiError(400, 'BAD_REQUEST', 'start must be <= end');
    const span = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1;
    if (span > 31) return apiError(400, 'BAD_REQUEST', 'range too wide (max 31 days)');
    const { sqlite } = initializeDatabase(teamId);
    const rows = sqlite.prepare(
      `SELECT id, location_id AS locationId, date, author_email AS authorEmail,
              author_name AS authorName, body, created_at AS createdAt, updated_at AS updatedAt
         FROM coverage_day_comments
        WHERE team_id = ? AND date >= ? AND date <= ?
        ORDER BY location_id ASC, date ASC, created_at DESC`
    ).all(teamId, start, end);
    return { status: 200, data: { comments: rows } };
  }

  // GET /coverage/day-schedule?locationId=X&date=YYYY-MM-DD
  // Powers the calendar-style schedule grid in the staff-coverage daily
  // drill-down modal. Returns rostered stylists for the day (with their
  // shift bounds) plus every appointment, with enough fields to render a
  // time-line UI: who, when, what service, status, duration. Out-of-roster
  // appointments (stylist booked but not on roster) are also surfaced so
  // they can't silently disappear from the grid.
  if (req.path === '/coverage/day-schedule' && req.method === 'GET') {
    const locationId = cleanString(req.query.locationId);
    const date = cleanString(req.query.date);
    if (!locationId || !date) return apiError(400, 'BAD_REQUEST', 'locationId and date required');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return apiError(400, 'BAD_REQUEST', 'date must be YYYY-MM-DD');
    const { db, sqlite } = initializeDatabase(teamId);

    type CacheRow = { rostered_payload: string | null; slot_payload: string | null };
    const cacheRow = sqlite.prepare(
      `SELECT rostered_payload, slot_payload FROM location_coverage_facts
        WHERE team_id = ? AND location_id = ? AND date = ?`
    ).get(teamId, locationId, date) as CacheRow | undefined;

    type RosterRow = { stylistId?: string; stylistName?: string; status?: string; startsAt?: string; endsAt?: string; reason?: string };
    const rosterRows: RosterRow[] = (() => {
      if (!cacheRow?.rostered_payload) return [];
      try {
        const parsed = JSON.parse(cacheRow.rostered_payload) as { rows?: RosterRow[] };
        return parsed.rows ?? [];
      } catch { return []; }
    })();
    // A stylist with an absent row for the day is out even if another row
    // still carries a shift time — the absence wins, matching the slot math
    // and the 10-day grid (0495).
    const absentIds = new Set(rosterRows.filter((r) => r.status === 'absent' && r.stylistId).map((r) => r.stylistId as string));
    const scheduledRosterRows = rosterRows.filter((r): r is Required<Pick<RosterRow, 'stylistId' | 'startsAt' | 'endsAt'>> & RosterRow =>
      r.status === 'scheduled' && !!r.stylistId && !!r.startsAt && !!r.endsAt && !absentIds.has(r.stylistId)
    );
    // Per-stylist absences (called in sick, no-show, …): scheduled-but-out rows
    // YOT marks with a red reason label and no shift time. Surfaced in the grid
    // so a manager sees who was expected but isn't here. First reason per
    // stylist wins (a day has one cell per stylist anyway).
    const absentReasonById = new Map<string, string>();
    for (const r of rosterRows) {
      if (r.status === 'absent' && r.stylistId && !absentReasonById.has(r.stylistId)) {
        absentReasonById.set(r.stylistId, (r.reason || 'Out').trim() || 'Out');
      }
    }

    // Business hours = earliest shift start → latest shift end (with a 30-min
    // pad on each side so the time-axis header has a little breathing room
    // before/after the first/last appointment). Falls back to the slot
    // payload's first/last slot when no scheduled roster rows exist.
    let businessStart: string | null = null;
    let businessEnd: string | null = null;
    if (scheduledRosterRows.length) {
      businessStart = scheduledRosterRows.reduce((acc, r) => (!acc || r.startsAt < acc ? r.startsAt : acc), '' as string);
      businessEnd = scheduledRosterRows.reduce((acc, r) => (!acc || r.endsAt > acc ? r.endsAt : acc), '' as string);
    } else if (cacheRow?.slot_payload) {
      try {
        const parsed = JSON.parse(cacheRow.slot_payload) as { slots?: Array<{ startsAt?: string; endsAt?: string }> };
        const slots = parsed.slots ?? [];
        if (slots.length) {
          businessStart = slots[0]?.startsAt ?? null;
          businessEnd = slots[slots.length - 1]?.endsAt ?? null;
        }
      } catch { /* leave null */ }
    }

    // Pull every appointment for (location, date). Joining to stylists for
    // a clean fullName fallback when the roster row's name isn't available.
    type Appt = {
      id: string;
      stylistId: string | null;
      startAt: string | null;
      endAt: string | null;
      durationMinutes: number | null;
      serviceName: string | null;
      categoryName: string | null;
      clientName: string | null;
      statusCode: number | null;
      statusDescription: string | null;
      cancelledFlag: number | null;
      newClient: number | null;
      onlineBooking: number | null;
    };
    const appointments = sqlite.prepare(
      `SELECT id,
              stylist_id AS stylistId,
              start_at AS startAt,
              end_at AS endAt,
              duration_minutes AS durationMinutes,
              service_name_raw AS serviceName,
              category_name AS categoryName,
              client_name AS clientName,
              status_code AS statusCode,
              status_description AS statusDescription,
              cancelled_flag AS cancelledFlag,
              new_client AS newClient,
              online_booking AS onlineBooking
         FROM appointments
        WHERE team_id = ? AND location_id = ?
          AND substr(start_at, 1, 10) = ?
        ORDER BY start_at ASC`
    ).all(teamId, locationId, date) as Appt[];

    // Build a name lookup for each stylist seen in the roster or in the
    // appointments. The roster row provides the YOT-display name; stylists
    // off the roster (booked appointments but no scheduled shift) get named
    // from the stylists table — resolved by private_id, since that table is
    // keyed `LOCATION:YOT_ID` while appointments use the bare YOT id.
    const stylistRows = db.select().from(schema.stylists)
      .where(eq(schema.stylists.teamId, teamId)).all() as schema.Stylist[];
    const stylistNameById = buildStylistNameMap(rosterRows, stylistRows);

    // Stylist rows = rostered stylists, sorted by shift start time. Off-
    // roster stylists who still booked appointments get appended at the end
    // with a null shift so the UI can show their work without inventing a
    // shift it doesn't actually have.
    type StylistRow = {
      stylistId: string;
      fullName: string;
      shiftStartAt: string | null;
      shiftEndAt: string | null;
      onRoster: boolean;
      absent?: boolean;
      absenceReason?: string;
    };
    const rosteredById = new Map<string, StylistRow>();
    for (const r of scheduledRosterRows) {
      const existing = rosteredById.get(r.stylistId);
      // Multiple scheduled chunks (split shifts) → take the widest envelope
      // for simplicity. The appointments themselves still render in their
      // exact slots, so a stylist with a 2-hour mid-shift gap will just
      // have an unmarked stretch on the row.
      if (!existing) {
        rosteredById.set(r.stylistId, {
          stylistId: r.stylistId,
          fullName: stylistNameById.get(r.stylistId) || `Stylist ${r.stylistId}`,
          shiftStartAt: r.startsAt,
          shiftEndAt: r.endsAt,
          onRoster: true,
        });
      } else {
        if (r.startsAt < (existing.shiftStartAt ?? r.startsAt)) existing.shiftStartAt = r.startsAt;
        if (r.endsAt > (existing.shiftEndAt ?? r.endsAt)) existing.shiftEndAt = r.endsAt;
      }
    }
    const offRosterIds = new Set<string>();
    for (const a of appointments) {
      // An absent stylist may still have a (cancelled/reassigned) appointment
      // carrying their id — show them as absent, not as an off-roster worker.
      if (a.stylistId && !rosteredById.has(a.stylistId) && !absentReasonById.has(a.stylistId)) {
        offRosterIds.add(a.stylistId);
      }
    }
    const stylists: StylistRow[] = [...rosteredById.values()]
      .sort((a, b) => (a.shiftStartAt || '').localeCompare(b.shiftStartAt || ''));
    for (const id of offRosterIds) {
      stylists.push({
        stylistId: id,
        fullName: stylistNameById.get(id) || `Stylist ${id}`,
        shiftStartAt: null,
        shiftEndAt: null,
        onRoster: false,
      });
    }
    // Absent stylists last, alphabetical — out today with their reason badge.
    const absentRows: StylistRow[] = [...absentReasonById.entries()]
      .map(([id, reason]) => ({
        stylistId: id,
        fullName: stylistNameById.get(id) || `Stylist ${id}`,
        shiftStartAt: null,
        shiftEndAt: null,
        onRoster: false,
        absent: true,
        absenceReason: reason,
      }))
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
    stylists.push(...absentRows);

    const responseAppointments = appointments.map((a) => ({
      id: a.id,
      stylistId: a.stylistId,
      startAt: a.startAt,
      endAt: a.endAt,
      durationMinutes: a.durationMinutes,
      serviceName: a.serviceName,
      categoryName: a.categoryName,
      clientName: a.clientName,
      statusCode: a.statusCode,
      statusDescription: a.statusDescription,
      isCancelled: a.cancelledFlag === 1 || (a.statusDescription || '').toLowerCase() === 'cancelled',
      isNewClient: a.newClient === 1,
      isOnlineBooking: a.onlineBooking === 1,
    }));

    return {
      status: 200,
      data: {
        locationId,
        date,
        businessStart,
        businessEnd,
        stylists,
        appointments: responseAppointments,
      },
    };
  }

  if (req.path === '/franchises/sync' && req.method === 'POST') {
    try {
      const { syncFranchises } = await import('../coverage/sync-franchises');
      const result = await syncFranchises({ teamId });
      return { status: 200, data: result };
    } catch (err: any) {
      const msg = err?.message || 'Franchise sync failed';
      if (err?.name === 'MvcAuthMissingError') return apiError(412, 'MVC_AUTH_MISSING', msg);
      if (err?.name === 'MvcAuthExpiredError') return apiError(401, 'MVC_AUTH_EXPIRED', msg);
      return apiError(500, 'FRANCHISE_SYNC_FAILED', msg);
    }
  }

  if (req.path === '/franchises' && req.method === 'GET') {
    const { listFranchises } = await import('../coverage/sync-franchises');
    const data = listFranchises(teamId);
    return { status: 200, data: { data, total: data.length } };
  }

  if (req.path === '/franchise-overrides' && req.method === 'GET') {
    const { sqlite } = initializeDatabase(teamId);
    const { listFranchiseOwnership } = await import('../coverage/franchise-overrides');
    const { listFranchises } = await import('../coverage/sync-franchises');
    const locations = listFranchiseOwnership(sqlite, teamId);
    return {
      status: 200,
      data: {
        locations,
        franchises: listFranchises(teamId),
        overrideCount: locations.filter((row) => row.override).length,
      },
    };
  }

  const franchiseOverrideMatch = req.path.match(/^\/franchise-overrides\/([^/]+)$/);
  if (franchiseOverrideMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
    let locationId = '';
    try { locationId = decodeURIComponent(franchiseOverrideMatch[1]); } catch {}
    if (!locationId) return apiError(400, 'BAD_REQUEST', 'locationId is required');
    const { sqlite } = initializeDatabase(teamId);
    const {
      deleteFranchiseOwnershipOverride,
      upsertFranchiseOwnershipOverride,
    } = await import('../coverage/franchise-overrides');

    if (req.method === 'DELETE') {
      const removed = deleteFranchiseOwnershipOverride(sqlite, teamId, locationId);
      if (!removed) return apiError(404, 'OVERRIDE_NOT_FOUND', 'No ownership override exists for this location');
      return { status: 200, data: { removed: true, locationId } };
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const franchiseId = String(body.franchiseId || '').trim();
    const note = body.note == null ? null : String(body.note).trim().slice(0, 500);
    const updatedBy = body.updatedBy == null ? null : String(body.updatedBy).trim().slice(0, 200);
    if (!franchiseId) return apiError(400, 'BAD_REQUEST', 'franchiseId is required');
    try {
      const location = upsertFranchiseOwnershipOverride(sqlite, teamId, locationId, franchiseId, note, updatedBy);
      return { status: 200, data: { location } };
    } catch (err: any) {
      if (err?.message === 'LOCATION_NOT_FOUND') return apiError(404, 'LOCATION_NOT_FOUND', 'Location not found');
      if (err?.message === 'FRANCHISE_NOT_FOUND') return apiError(404, 'FRANCHISE_NOT_FOUND', 'Franchise not found');
      throw err;
    }
  }

  if (req.path === '/public-holidays/sync' && req.method === 'POST') {
    try {
      const { syncPublicHolidays } = await import('../coverage/sync-holidays');
      const result = await syncPublicHolidays({ teamId });
      return { status: 200, data: result };
    } catch (err: any) {
      const msg = err?.message || 'Public holidays sync failed';
      if (err?.name === 'MvcAuthMissingError') return apiError(412, 'MVC_AUTH_MISSING', msg);
      if (err?.name === 'MvcAuthExpiredError') return apiError(401, 'MVC_AUTH_EXPIRED', msg);
      return apiError(500, 'PUBLIC_HOLIDAYS_SYNC_FAILED', msg);
    }
  }

  if (req.path === '/public-holidays' && req.method === 'GET') {
    const { listPublicHolidays } = await import('../coverage/sync-holidays');
    const from = cleanString(req.query.from) || undefined;
    const to = cleanString(req.query.to) || undefined;
    return { status: 200, data: { holidays: listPublicHolidays(teamId, from, to) } };
  }

  if (req.path === '/coverage/staff-available' && req.method === 'GET') {
    const locationId = cleanString(req.query.locationId);
    const from = cleanString(req.query.from);
    const to = cleanString(req.query.to);
    const serviceMinutes = Number(req.query.serviceMinutes ?? 0);
    const pool = (cleanString(req.query.pool) === 'same' ? 'same' : 'cross') as 'cross' | 'same';
    if (!locationId || !from || !to) return apiError(400, 'BAD_REQUEST', 'locationId, from, to required');

    const { db, sqlite } = initializeDatabase(teamId);
    const { findStaffAvailable } = await import('../coverage/find-cover');

    // stylists.id is stored as `LOCATION:YOT_ID` (per-location scoped record),
    // while appointments.stylist_id and the roster's data-id attribute are the
    // YOT id alone. Strip the prefix so the appointment-overlap, rostered-
    // today, and lastWorkedHereAt joins line up. Dedup by YOT id, preferring
    // the row whose home matches the requested location.
    const stylistsRaw = db.select().from(schema.stylists).where(eq(schema.stylists.teamId, teamId)).all() as schema.Stylist[];
    const stripPrefix = (compound: string): string => {
      const i = compound.indexOf(':');
      return i >= 0 ? compound.slice(i + 1) : compound;
    };
    const stylistByYotId = new Map<string, { id: string; name: string; homeLocationId: string | null }>();
    for (const s of stylistsRaw) {
      const yotId = stripPrefix(s.id);
      const homeLocId = s.locationId ?? s.sourceLocationId ?? null;
      const name = s.fullName ?? s.id;
      const existing = stylistByYotId.get(yotId);
      if (!existing) {
        stylistByYotId.set(yotId, { id: yotId, name, homeLocationId: homeLocId });
      } else if (homeLocId === locationId && existing.homeLocationId !== locationId) {
        existing.homeLocationId = homeLocId;
      }
    }
    const stylists = Array.from(stylistByYotId.values());

    const appointments = sqlite.prepare(`
      SELECT COALESCE(stylist_id, staff_id) AS stylistId,
             COALESCE(start_at, starts_at) AS startsAt,
             COALESCE(end_at, ends_at) AS endsAt
        FROM appointments
       WHERE team_id = ?
         AND COALESCE(stylist_id, staff_id) IS NOT NULL
         AND COALESCE(start_at, starts_at) IS NOT NULL
         AND COALESCE(end_at, ends_at) IS NOT NULL
         AND COALESCE(start_at, starts_at) < ?
         AND COALESCE(end_at, ends_at) > ?
    `).all(teamId, to, from) as Array<{ stylistId: string; startsAt: string; endsAt: string }>;

    const pastAppointmentsAtLocation = new Map<string, string>();
    const pastRows = sqlite.prepare(`
      SELECT COALESCE(stylist_id, staff_id) AS stylistId,
             MAX(COALESCE(start_at, starts_at)) AS lastWorkedHereAt
        FROM appointments
       WHERE team_id = ?
         AND location_id = ?
         AND COALESCE(stylist_id, staff_id) IS NOT NULL
         AND COALESCE(start_at, starts_at) IS NOT NULL
       GROUP BY COALESCE(stylist_id, staff_id)
    `).all(teamId, locationId) as Array<{ stylistId: string; lastWorkedHereAt: string | null }>;
    for (const row of pastRows) {
      if (row.stylistId && row.lastWorkedHereAt) {
        pastAppointmentsAtLocation.set(row.stylistId, row.lastWorkedHereAt);
      }
    }

    // Roster: union all rostered shifts cached for the team on `from`'s date.
    const date = from.slice(0, 10);
    const allCached = sqlite.prepare(`
      SELECT rostered_payload AS rosteredPayload
        FROM location_coverage_facts
       WHERE team_id = ?
         AND date = ?
    `).all(teamId, date) as Array<Pick<schema.LocationCoverageFact, 'rosteredPayload'>>;
    const scheduled: Array<{ stylistId: string; startsAt: string; endsAt: string }> = [];
    const unavailableStylistIds = new Set<string>();
    for (const r of allCached) {
      try {
        const payload = JSON.parse(r.rosteredPayload) as { rows: Array<{ stylistId: string | null; status: string; startsAt: string | null; endsAt: string | null }> };
        for (const row of payload.rows) {
          if (row.status === 'scheduled' && row.stylistId && row.startsAt && row.endsAt) {
            scheduled.push({ stylistId: row.stylistId, startsAt: row.startsAt, endsAt: row.endsAt });
          } else if ((row.status === 'absent' || row.status === 'holiday') && row.stylistId) {
            unavailableStylistIds.add(row.stylistId);
          }
        }
      } catch { /* ignore malformed cache rows */ }
    }

    const candidates = findStaffAvailable({
      locationId,
      from,
      to,
      serviceMinutes,
      pool,
      stylists,
      scheduled,
      unavailableStylistIds,
      appointments: appointments.map((a) => ({ stylistId: String(a.stylistId), startsAt: a.startsAt, endsAt: a.endsAt })),
      pastAppointmentsAtLocation,
    });

    return { status: 200, data: { candidates, pool, serviceMinutes } };
  }

  return apiError(404, 'NOT_FOUND', `No handler for ${req.method} ${req.path}`);
}
