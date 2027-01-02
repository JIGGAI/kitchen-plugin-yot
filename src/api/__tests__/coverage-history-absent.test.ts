// 0497 — /coverage/history lists each open day's call-outs (name, reason,
// kind) so the 10-day grid and the Coverage Notes tile can flag them.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { handleRequest } from '../handler';
import { initializeDatabase } from '../../db';
import { replaceHolidays } from '../../coverage/sync-holidays';

let tempHome: string;
let seq = 0;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'yot-history-absent-'));
  process.env.HOME = tempHome;
  process.env.YOT_ALLOW_DB_AUTOCREATE = '1';
});
afterEach(() => rmSync(tempHome, { recursive: true, force: true }));

const TUE = '2026-12-29';
const WED = '2026-12-30';

type Row = { stylistId: string; stylistName: string; status: string; reason?: string; startsAt?: string | null; endsAt?: string | null };
const shift = (id: string, name: string, date: string): Row => ({
  stylistId: id, stylistName: name, status: 'scheduled', startsAt: `${date}T09:00:00`, endsAt: `${date}T17:00:00`,
});
const out = (id: string, name: string, reason: string): Row => ({ stylistId: id, stylistName: name, status: 'absent', reason, startsAt: null, endsAt: null });

function setup(rowsByDate: Record<string, Row[]>) {
  const teamId = `HA${seq++}`;
  const { sqlite } = initializeDatabase(teamId);
  sqlite.prepare(`INSERT INTO locations (id, team_id, name, active, synced_at) VALUES (?, ?, ?, 1, ?)`)
    .run('2651', teamId, 'Sample Salon', '2026-12-29T00:00:00Z');
  // Prior Tue/Wed trade so the history view treats both days as open.
  for (const [id, at] of [['p-tue', '2026-12-22T10:00:00'], ['p-wed', '2026-12-23T10:00:00']]) {
    sqlite.prepare(
      `INSERT INTO appointments (id, team_id, location_id, stylist_id, start_at, end_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, teamId, '2651', '2', at, at.replace('10:00', '11:00'), '2026-12-24T00:00:00Z');
  }
  for (const [date, rows] of Object.entries(rowsByDate)) {
    sqlite.prepare(
      `INSERT OR REPLACE INTO location_coverage_facts
         (team_id, location_id, date, slot_payload, rostered_payload, timecard_payload, computed_at, customers_per_stylist)
       VALUES (?, ?, ?, ?, ?, '{}', ?, 10)`,
    ).run(teamId, '2651', date, JSON.stringify({
      slots: [{ startsAt: `${date}T09:00:00`, endsAt: `${date}T17:00:00`, scheduledStylists: 1, light: true }],
      requiredStylists: 2, averageDailyAppointments: 20,
    }), JSON.stringify({ rows }), new Date().toISOString());
  }
  return { teamId, sqlite };
}

async function historyDays(teamId: string) {
  const res: any = await handleRequest({
    method: 'GET', path: '/coverage/history',
    query: { team: teamId, start: TUE, end: WED }, headers: {}, body: null,
  } as any, {} as any);
  return new Map<string, any>(res.data.data[0].days.map((d: any) => [d.date, d]));
}

describe('/coverage/history call-outs (0497)', () => {
  it('lists each absent stylist once with a cleaned name, reason and kind, sorted by name', async () => {
    const { teamId } = setup({
      [TUE]: [
        shift('2', 'Blair Sample (Stylist)', TUE),
        shift('1', 'Alex  Sample (Stylist )', TUE),
        out('1', 'Alex  Sample (Stylist )', 'Sick'),
        out('1', 'Alex  Sample (Stylist )', 'No Show'),
        out('3', 'Casey Sample (Stylist)', 'NCNS'),
        out('4', 'Aaron Sample (Stylist)', ''),
      ],
      [WED]: [shift('1', 'Alex Sample', WED), shift('2', 'Blair Sample', WED)],
    });
    const days = await historyDays(teamId);
    expect(days.get(TUE).absent).toEqual([
      { name: 'Aaron Sample', reason: 'Out', kind: 'other' },
      { name: 'Alex Sample', reason: 'Sick', kind: 'sick' },
      { name: 'Casey Sample', reason: 'NCNS', kind: 'no-show' },
    ]);
    // Nobody out → the field is omitted, keeping the payload unchanged.
    expect(days.get(WED)).not.toHaveProperty('absent');
  });

  it('does not treat closure labels as call-outs', async () => {
    const { teamId } = setup({ [TUE]: [shift('2', 'Blair Sample', TUE), out('1', 'Alex Sample', 'Memorial Day')] });
    const days = await historyDays(teamId);
    expect(days.get(TUE)).not.toHaveProperty('absent');
  });

  it('carries no call-outs on a holiday', async () => {
    const { teamId, sqlite } = setup({ [TUE]: [shift('2', 'Blair Sample', TUE), out('1', 'Alex Sample', 'Sick')] });
    replaceHolidays(sqlite, teamId, [{ holidayId: 'h1', name: 'Staff Day', date: TUE }]);
    const days = await historyDays(teamId);
    expect(days.get(TUE)).toMatchObject({ closed: true, holiday: { name: 'Staff Day' } });
    expect(days.get(TUE)).not.toHaveProperty('absent');
  });

  it('carries no call-outs on a cached closed day', async () => {
    const { teamId, sqlite } = setup({});
    sqlite.prepare(
      `INSERT INTO location_coverage_facts
         (team_id, location_id, date, slot_payload, rostered_payload, timecard_payload, computed_at, customers_per_stylist)
       VALUES (?, ?, ?, ?, ?, '{}', ?, 10)`,
    ).run(teamId, '2651', TUE, JSON.stringify({ slots: [], requiredStylists: 0, closed: true }),
      JSON.stringify({ rows: [out('1', 'Alex Sample', 'Sick')] }), new Date().toISOString());
    const days = await historyDays(teamId);
    expect(days.get(TUE)).toMatchObject({ closed: true });
    expect(days.get(TUE)).not.toHaveProperty('absent');
  });
});
