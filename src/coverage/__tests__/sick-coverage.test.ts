// 0495 — a stylist marked sick in YOT must drop out of the day's coverage in
// the parser, the slot math, the 10-day grid and the hourly drill-down, and
// all of those must agree on the short hours.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseRosterHtml, workingShifts, type RosterEntry } from '../parse-roster-html';
import { buildCoverageDayFact } from '../sync';
import type { AverageByDow, ClosedByDow } from '../types';
import { handleRequest } from '../../api/handler';
import { initializeDatabase } from '../../db';

const DATE = '2026-12-29'; // a Tuesday

// Sanitised one-row roster fragment in YOT's LocationAvailability shape.
const cell = (id: string, name: string, inner: string) =>
  `<td class="schedule_column "><a class="change_staff_day_schedule" href="Javascript:void(0)" ` +
  `data-id="${id}" data-name="${name}" data-day="29" data-month="12" data-year="2026">${inner}</a></td>`;
const roster = (...cells: string[]) =>
  `<table class="grid"><tbody><tr>${cells.join('')}</tr></tbody></table>`;
const one = (inner: string): RosterEntry => {
  const entries = parseRosterHtml(roster(cell('900', 'Stylist A', inner)));
  expect(entries).toHaveLength(1);
  return entries[0]!;
};

describe('parseRosterHtml — sick cell variants (0495)', () => {
  const sickVariants: Array<[string, string, string]> = [
    ['red label only', `<span style='color:red'>Sick</span>`, 'Sick'],
    ['shift time then red label', `9:00 AM to<br/>5:00 PM<br/><span style='color:red'>Sick</span>`, 'Sick'],
    ['red label then shift time', `<span style='color:red'>Sick</span><br/>9:00 AM to<br/>5:00 PM`, 'Sick'],
    ['one-line shift + red label', `9:00 AM to 5:00 PM <span style="color: red;">Called In Sick</span>`, 'Called In Sick'],
    ['hex red label', `9:00 AM to<br/>5:00 PM <span style='color:#FF0000'>No Show</span>`, 'No Show'],
    ['plain-text sick beside shift', `9:00 AM to<br/>5:00 PM<br/>Sick`, 'Sick'],
    ['plain-text time off beside shift', `9:00 AM to<br/>5:00 PM<br/>Time Off`, 'Time Off'],
  ];
  for (const [label, inner, reason] of sickVariants) {
    it(`classifies "${label}" as absent with reason "${reason}"`, () => {
      const e = one(inner);
      expect(e.status).toBe('absent');
      expect(e.reason).toBe(reason);
      expect(e.startsAt).toBeNull();
      expect(e.endsAt).toBeNull();
    });
  }

  it('keeps a partial shift with no sick marking as scheduled for its hours', () => {
    const e = one(`11:00 AM to<br/>2:30 PM`);
    expect(e.status).toBe('scheduled');
    expect(e.startsAt).toBe(`${DATE}T11:00:00`);
    expect(e.endsAt).toBe(`${DATE}T14:30:00`);
  });

  it('accepts a one-line shift range without a sick label', () => {
    const e = one(`9:00 AM to 5:00 PM`);
    expect(e.status).toBe('scheduled');
    expect(e.startsAt).toBe(`${DATE}T09:00:00`);
  });

  it('does not drop a shift for an incidental non-red note', () => {
    expect(one(`9:00 AM to<br/>5:00 PM<br/>Front desk`).status).toBe('scheduled');
  });

  // QA (0495, 2026-12-29): incidental notes and class names that merely
  // contain an absence-like substring must never drop a real shift.
  const keepShift: Array<[string, string]> = [
    ['note "Will cover front"', `9:00 AM to<br/>5:00 PM Will cover front`],
    ['note "Training w/ Jill"', `9:00 AM to<br/>5:00 PM Training w/ Jill`],
    ['note "Fill in"', `9:00 AM to<br/>5:00 PM Fill in`],
    ['note "Family color event"', `9:00 AM to<br/>5:00 PM Family color event`],
    ['note "Off at 3"', `9:00 AM to<br/>5:00 PM Off at 3`],
    ['note "Personal client"', `9:00 AM to<br/>5:00 PM Personal client`],
    ['note "Out front"', `9:00 AM to<br/>5:00 PM Out front`],
    ['note "Sick kid coverage for Amy"', `9:00 AM to<br/>5:00 PM Sick kid coverage for Amy`],
    ['span class="text-centered"', `9:00 AM to<br/>5:00 PM <span class="text-centered">Lead</span>`],
    ['span class="covered"', `<div class="colored">9:00 AM to<br/>5:00 PM</div><span class="covered">x</span>`],
    ['span class="bored-label"', `9:00 AM to<br/>5:00 PM <span class="bored-label">Lead</span>`],
  ];
  for (const [label, inner] of keepShift) {
    it(`keeps the shift for ${label}`, () => {
      const e = one(inner);
      expect(e.status).toBe('scheduled');
      expect(e.startsAt).toBe(`${DATE}T09:00:00`);
      expect(e.endsAt).toBe(`${DATE}T17:00:00`);
    });
  }

  const extraAbsent: Array<[string, string, string]> = [
    ['rgb() red label', `9:00 AM to<br/>5:00 PM <span style="color: rgb(255,0,0)">Sick</span>`, 'Sick'],
    ['<font color=red>', `9:00 AM to<br/>5:00 PM <font color="red">Sick</font>`, 'Sick'],
    ['class token "absent"', `9:00 AM to<br/>5:00 PM <span class="label absent">Out</span>`, 'Out'],
    ['plain "Called Out"', `9:00 AM to<br/>5:00 PM<br/>Called Out`, 'Called Out'],
    ['plain "PTO"', `9:00 AM to<br/>5:00 PM PTO`, 'PTO'],
  ];
  for (const [label, inner, reason] of extraAbsent) {
    it(`classifies ${label} as absent`, () => {
      const e = one(inner);
      expect(e.status).toBe('absent');
      expect(e.reason).toBe(reason);
    });
  }

  it('still classifies a holiday beside a time as holiday', () => {
    expect(one(`9:00 AM to<br/>5:00 PM<br/><span style='color:red'>Holiday</span>`).status).toBe('holiday');
  });
});

describe('workingShifts', () => {
  it('drops a stylist whose other row on the same date is marked absent', () => {
    const entries = parseRosterHtml(roster(
      cell('1', 'Sick Stylist', `9:00 AM to<br/>1:00 PM`),
      cell('1', 'Sick Stylist', `<span style='color:red'>Sick</span>`),
      cell('2', 'Working Stylist', `9:00 AM to<br/>5:00 PM`),
    ));
    expect(workingShifts(entries).map((e) => e.stylistId)).toEqual(['2']);
  });
});

const averageByDow: AverageByDow = { sun: 0, mon: 20, tue: 20, wed: 20, thu: 20, fri: 20, sat: 20 };
const closedByDow: ClosedByDow = { sun: true, mon: false, tue: false, wed: false, thu: false, fri: false, sat: false };

function dayFact(html: string) {
  return buildCoverageDayFact({
    date: DATE,
    businessHours: { startsAt: `${DATE}T09:00:00`, endsAt: `${DATE}T17:00:00` },
    dayIsClosedByHistory: false,
    dayAvg: 20,
    customersPerStylistForDay: 10,
    requiredStylists: 2,
    averageByDow,
    closedByDow,
    averageHourlyForDay: {},
    slotMinutes: 60,
    rosterEntries: parseRosterHtml(html),
    appointments: [],
  });
}

const healthy = roster(
  cell('1', 'Alex Sample', `9:00 AM to<br/>5:00 PM`),
  cell('2', 'Blair Sample', `9:00 AM to<br/>5:00 PM`),
);
const sickAfterSync = roster(
  cell('1', 'Alex Sample', `9:00 AM to<br/>5:00 PM<br/><span style='color:red'>Sick</span>`),
  cell('2', 'Blair Sample', `9:00 AM to<br/>5:00 PM`),
);

describe('buildCoverageDayFact — sick stylist (0495)', () => {
  it('removes the sick stylist from every slot headcount', () => {
    expect(dayFact(healthy).slots.every((s) => s.scheduledStylists === 2 && !s.light)).toBe(true);
    const sick = dayFact(sickAfterSync);
    expect(sick.slots).toHaveLength(8);
    expect(sick.slots.every((s) => s.scheduledStylists === 1 && s.light)).toBe(true);
    expect(sick.rosterRows.find((r) => r.stylistId === '1')).toMatchObject({ status: 'absent', reason: 'Sick' });
  });
});

describe('coverage endpoints agree after a sick re-sync (0495)', () => {
  let tempHome: string;
  let seq = 0;
  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'yot-coverage-sick-'));
    process.env.HOME = tempHome;
    process.env.YOT_ALLOW_DB_AUTOCREATE = '1';
  });
  afterEach(() => rmSync(tempHome, { recursive: true, force: true }));

  function persist(sqlite: ReturnType<typeof initializeDatabase>['sqlite'], teamId: string, html: string) {
    const fact = dayFact(html);
    // Same statement shape as syncCoverageForLocationDay: a re-sync replaces the row.
    sqlite.prepare(
      `INSERT OR REPLACE INTO location_coverage_facts
         (team_id, location_id, date, slot_payload, rostered_payload, timecard_payload, computed_at, customers_per_stylist)
       VALUES (?, ?, ?, ?, ?, '{}', ?, 10)`,
    ).run(teamId, '2651', DATE, JSON.stringify(fact.payload), JSON.stringify({ rows: fact.rosterRows }), new Date().toISOString());
  }

  async function views(teamId: string) {
    const history: any = await handleRequest({
      method: 'GET', path: '/coverage/history',
      query: { team: teamId, start: DATE, end: DATE }, headers: {}, body: null,
    } as any, {} as any);
    const schedule: any = await handleRequest({
      method: 'GET', path: '/coverage/day-schedule',
      query: { team: teamId, locationId: '2651', date: DATE }, headers: {}, body: null,
    } as any, {} as any);
    return { day: history.data.data[0].days[0], schedule: schedule.data };
  }

  it('drops the headcount, raises short hours, and shows the absent badge without a cache clear', async () => {
    const teamId = `SK${seq++}`;
    const { sqlite } = initializeDatabase(teamId);
    sqlite.prepare(
      `INSERT INTO locations (id, team_id, name, active, synced_at) VALUES (?, ?, ?, 1, ?)`,
    ).run('2651', teamId, 'Sample Salon', '2026-12-29T00:00:00Z');
    // A prior Tuesday with trade, so the history view treats Tuesdays as open.
    sqlite.prepare(
      `INSERT INTO appointments (id, team_id, location_id, stylist_id, start_at, end_at, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('prior-tuesday', teamId, '2651', '2', '2026-12-22T10:00:00', '2026-12-22T11:00:00', '2026-12-23T00:00:00Z');

    persist(sqlite, teamId, healthy);
    const before = await views(teamId);
    expect(before.day).toMatchObject({ stylists: 2, required: 2, lightHours: 0, closed: false });

    persist(sqlite, teamId, sickAfterSync);
    const after = await views(teamId);
    expect(after.day).toMatchObject({ stylists: 1, required: 2, lightHours: 8, closed: false });

    const working = after.schedule.stylists.filter((s: any) => !s.absent);
    const absent = after.schedule.stylists.filter((s: any) => s.absent);
    expect(working.map((s: any) => s.stylistId)).toEqual(['2']);
    expect(absent).toEqual([expect.objectContaining({ stylistId: '1', absenceReason: 'Sick', onRoster: false })]);

    // Drill-down short hours = required − on-shift headcount per business hour,
    // summed: the same figure the 10-day cell (and Coverage Notes tile) shows.
    let drillShort = 0;
    for (let h = 9; h < 17; h++) {
      const onShift = working.filter((s: any) =>
        Date.parse(s.shiftStartAt) <= Date.parse(`${DATE}T${String(h).padStart(2, '0')}:00:00`)
        && Date.parse(s.shiftEndAt) > Date.parse(`${DATE}T${String(h).padStart(2, '0')}:00:00`)).length;
      drillShort += Math.max(0, 2 - onShift);
    }
    expect(drillShort).toBe(after.day.lightHours);
  });
});
