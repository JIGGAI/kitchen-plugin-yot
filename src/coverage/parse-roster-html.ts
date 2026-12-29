// Parser for the YOT MVC LocationAvailability/list HTML response.
//
// The endpoint returns a fragment containing a single <table class="grid">
// with one <tbody> row per staff member. Each staff row has 7 schedule cells
// (Sun–Sat starting from the requested StartDate). Each cell is an <a> tag
// carrying data-id / data-name / data-day / data-month / data-year attributes
// and one of three inner-text shapes:
//
//   1. "Not Scheduled"                            → status: 'not-scheduled'
//   2. "<span style='color:red'>Holiday</span>"   → status: 'holiday'
//   3. "9:00 AM to<br/>3:00 PM"                   → status: 'scheduled' + start/end
//
// Some <a> tags in the response are not closed (the </td> closes them), so
// the entry-level regex terminates on </a> OR </td> to handle both cases.

//   4. "<span style='color:red'>Sick</span>" / "No Show" / other reasons
//                                                 → status: 'absent' + reason
//
// YOT renders a per-stylist exception (called in sick, no-show, etc.) as a
// red <span> carrying a free-text reason in place of the shift time. Those are
// distinct from store-wide closures ("Holiday", "Memorial Day", …), which we
// keep classifying as 'holiday' via a keyword list so they don't surface as
// individual absences.
export type RosterStatus = 'scheduled' | 'not-scheduled' | 'holiday' | 'absent';

export type RosterEntry = {
  stylistId: string;
  stylistName: string;
  date: string;             // ISO YYYY-MM-DD
  status: RosterStatus;
  startsAt: string | null;  // ISO datetime, null unless scheduled
  endsAt: string | null;
  reason?: string;          // free-text label for 'absent' cells (e.g. "Sick")
};

// Reason labels that mean a store-wide closure / holiday rather than one
// stylist being out. Matched case-insensitively as substrings against the
// cell's visible text. Extend as new closure labels appear in YOT.
// Exported so the attendance report can re-classify absences already cached
// before a label was added here (a cached 'absent' row whose reason matches
// is a closure, not a call-off).
//
// "labor" and "independ" are deliberately loose: the live grid has carried
// "Labor- Off" and "Independance Day Weekend" (sic), which the stricter
// "labor day" / "independence" spellings missed — 437 closure cells landed
// in the cache as individual absences.
export const CLOSURE_REASON_RE =
  /holiday|memorial|christmas|thanksgiving|new year|labor|independ|july\s*4|closed|easter/i;

const ENTRY_RE = /<a\s+class="change_staff_day_schedule"[^>]*?data-id="(\d+)"[^>]*?data-name="([^"]*)"[^>]*?data-day="(\d+)"[^>]*?data-month="(\d+)"[^>]*?data-year="(\d+)"[^>]*>([\s\S]*?)(?:<\/a>|<\/td>)/g;
// The <br/> between the two times is optional: some cells render the range
// on one line ("9:00 AM to 5:00 PM"), notably when a reason label follows it.
const TIME_RANGE_RE = /(\d{1,2}):(\d{2})\s*(AM|PM)\s*to\s*(?:<br\s*\/?>)?\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i;

// Labels that mean one stylist is out for the day even when YOT still prints
// their rostered shift time next to the label (e.g. "9:00 AM to 5:00 PM" +
// red "Sick"). Plain (unstyled) text only counts when the WHOLE leftover text
// after the time range is one of these labels, so an incidental note such as
// "Will cover front", "Off at 3" or "Family color event" never drops a shift.
export const ABSENCE_LABEL_RE =
  /^(?:(?:called?|call)[\s-]*(?:in|out|off)(?:[\s-]*sick)?|sick(?:[\s-]*(?:day|leave|call))?|out[\s-]*sick|ill|no[\s-]*show|absent|time[\s-]*off|day[\s-]*off|pto|vacation|bereavement|(?:on[\s-]*)?leave|unavailable)$/i;
// A red-styled label is how YOT marks per-stylist exceptions. Red is matched
// on the inline color (red, #f00, #ff0000, rgb(255,0,0)) or on whole class
// tokens (red / absent / sick / danger), never on a substring such as
// "text-centered" or "covered".
const RED_COLOR = String.raw`(?:red\b|#f00\b|#ff0000\b|rgba?\(\s*255\s*,\s*0\s*,\s*0\b)`;
const RED_CLASS_TOKEN = String.raw`(?:red|absent|sick|danger|text-danger|text-red)`;
const RED_LABEL_RE = new RegExp(
  String.raw`<(?:span|font|b|strong|div)\b[^>]*?(?:color\s*[:=]\s*['"]?\s*${RED_COLOR}|class\s*=\s*['"](?:[^'"]*\s)?${RED_CLASS_TOKEN}(?=[\s'"])[^'"]*['"])[^>]*>([\s\S]*?)<\/`,
  'gi',
);

function pad2(n: number): string { return String(n).padStart(2, '0'); }

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function to24h(hour: number, minute: number, ampm: string): { h: number; m: number } {
  const ap = ampm.toUpperCase();
  let h = hour % 12;
  if (ap === 'PM') h += 12;
  return { h, m: minute };
}

function isoDateTime(date: string, hour: number, minute: number): string {
  return `${date}T${pad2(hour)}:${pad2(minute)}:00`;
}

function decodeInner(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * For a cell that carries a shift time, return the absence reason printed
 * beside it (if any). A red-styled label is always an exception; plain text
 * must be an absence label on its own so an incidental note never drops a
 * real shift.
 */
function absenceReasonBesideShift(decoded: string, timeRange: string): string | undefined {
  const rest = decoded.replace(timeRange, ' ');
  for (const m of rest.matchAll(RED_LABEL_RE)) {
    const label = visibleText(m[1] ?? '');
    if (label) return label;
  }
  const leftover = visibleText(rest).replace(/^[\s:;,.\-–—()]+|[\s:;,.\-–—()!]+$/g, '');
  if (leftover && ABSENCE_LABEL_RE.test(leftover)) return leftover;
  return undefined;
}

function classifyAndExtract(inner: string, date: string): { status: RosterStatus; startsAt: string | null; endsAt: string | null; reason?: string } {
  const decoded = decodeInner(inner);
  // Visible text with tags stripped + whitespace collapsed, e.g.
  // "<span style='color:red'>Sick</span>" → "Sick". Used to detect closure
  // labels and to carry the absence reason.
  const text = visibleText(decoded);
  // Store-wide closure label (Holiday, Memorial Day, …) wins over a time match
  // (a holiday cell sometimes carries both).
  if (CLOSURE_REASON_RE.test(text)) {
    return { status: 'holiday', startsAt: null, endsAt: null };
  }
  const match = decoded.match(TIME_RANGE_RE);
  // A sick / no-show label wins over the shift time: YOT can keep printing
  // the rostered hours next to the red reason, and counting that cell as
  // 'scheduled' put a sick stylist back into the day's coverage (0495).
  if (match) {
    const reason = absenceReasonBesideShift(decoded, match[0]);
    if (reason) return { status: 'absent', startsAt: null, endsAt: null, reason };
  }
  if (match) {
    const start = to24h(Number(match[1]), Number(match[2]), match[3]);
    const end = to24h(Number(match[4]), Number(match[5]), match[6]);
    return {
      status: 'scheduled',
      startsAt: isoDateTime(date, start.h, start.m),
      endsAt: isoDateTime(date, end.h, end.m),
    };
  }
  // A non-empty reason that isn't "Not Scheduled" is a per-stylist absence
  // (called in sick, no-show, etc.) — carry the label through as the reason.
  if (text && !/^not\s*scheduled$/i.test(text)) {
    return { status: 'absent', startsAt: null, endsAt: null, reason: text };
  }
  // Default: "Not Scheduled" / empty.
  return { status: 'not-scheduled', startsAt: null, endsAt: null };
}

export function parseRosterHtml(html: string): RosterEntry[] {
  const out: RosterEntry[] = [];
  for (const m of html.matchAll(ENTRY_RE)) {
    const stylistId = m[1];
    const stylistName = decodeInner(m[2]).trim();
    const day = Number(m[3]);
    const month = Number(m[4]);
    const year = Number(m[5]);
    const inner = m[6];
    const date = isoDate(year, month, day);
    const { status, startsAt, endsAt, reason } = classifyAndExtract(inner, date);
    out.push({ stylistId, stylistName, date, status, startsAt, endsAt, ...(reason ? { reason } : {}) });
  }
  return out;
}

/**
 * Filter helper: keep only `scheduled` entries (a stylist actively rostered
 * for a shift that day). Used by the coverage compute layer.
 */
export function scheduledOnly(entries: RosterEntry[]): Array<RosterEntry & { startsAt: string; endsAt: string }> {
  return entries.filter((e): e is RosterEntry & { startsAt: string; endsAt: string } =>
    e.status === 'scheduled' && !!e.startsAt && !!e.endsAt,
  );
}

/**
 * The shifts that actually staff the floor on a day: `scheduled` entries for
 * stylists who are not also marked absent on that same date. YOT can list a
 * stylist on more than one row (e.g. a split shift), so one row may keep the
 * shift time while another carries the sick label; the absence wins. Every
 * coverage count (slot math, 10-day grid, drill-down) must use this so the
 * three views agree.
 */
export function workingShifts(entries: RosterEntry[]): Array<RosterEntry & { startsAt: string; endsAt: string }> {
  const absent = new Set<string>();
  for (const e of entries) if (e.status === 'absent') absent.add(`${e.stylistId}|${e.date}`);
  return scheduledOnly(entries).filter((e) => !absent.has(`${e.stylistId}|${e.date}`));
}
