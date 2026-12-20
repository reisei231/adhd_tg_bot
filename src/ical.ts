// iCalendar (RFC 5545): ровно столько, сколько нужно для CalDAV Яндекс Календаря.
// Разбор VEVENT, развёртывание простых повторов, сборка события из записи бота.

import type { GEvent } from "./gapi.ts";
import { DEFAULT_DURATION_MIN, rrule as botRRule } from "./gsync.ts";
import { DAY, MINUTE, fmtISODate, localParts, parseTZ } from "./time.ts";
import type { Item } from "./types.ts";

export interface ICalTime {
  date?: string; // YYYY-MM-DD — событие на весь день
  ms?: number; // мс UTC
}

export interface VEvent {
  uid: string;
  summary: string;
  start: ICalTime | null;
  end: ICalTime | null;
  durationMin: number | null; // из DURATION, если нет DTEND
  rrule: string; // без "RRULE:"
  exdates: number[]; // мс UTC (для дат — полночь по tz пользователя)
  recurrenceId: number | null; // у изменённого экземпляра серии — исходное время
  status: string;
  adhdItem: string; // X-ADHD-ITEM: id записи бота
}

// ---------- разбор ----------

export function unfold(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter((l) => l.length > 0);
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

export function parseLine(line: string): Prop | null {
  // Имя;ПАРАМ=знач;ПАРАМ="знач:с:двоеточием":значение
  let i = 0;
  let inQuote = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ":" && !inQuote) break;
  }
  if (i >= line.length) return null;
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const parts = head.match(/(?:[^;"]|"[^"]*")+/g) ?? [];
  const name = (parts.shift() ?? "").toUpperCase();
  const params: Record<string, string> = {};
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name, params, value };
}

export const unescapeText = (s: string) => s.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1");
export const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");

const zoneCache = new Map<string, Intl.DateTimeFormat | null>();

/** Смещение IANA-зоны в момент ms, минуты. Форматтер кэшируется: создавать его дорого. */
function zoneOffsetAt(zone: string, ms: number): number | null {
  if (!zoneCache.has(zone)) {
    try {
      zoneCache.set(zone, new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }));
    } catch {
      zoneCache.set(zone, null);
    }
  }
  const f = zoneCache.get(zone);
  if (!f) return null;
  const name = f.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value ?? "";
  if (name === "GMT") return 0;
  return parseTZ(name.replace(/^GMT/, ""));
}

/** Местное время в зоне → UTC. Две итерации — на случай перехода на летнее время. */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string, fallbackTz: number): number {
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  let off = zoneOffsetAt(zone, naive);
  if (off === null) return naive - fallbackTz * MINUTE;
  const again = zoneOffsetAt(zone, naive - off * MINUTE);
  if (again !== null) off = again;
  return naive - off * MINUTE;
}

/** Значение DTSTART/DTEND/EXDATE/RECURRENCE-ID. tz — пояс пользователя для «плавающего» времени. */
export function parseTime(value: string, params: Record<string, string>, tz: number): ICalTime | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (params.VALUE === "DATE" || m[4] === undefined) return { date: `${m[1]}-${m[2]}-${m[3]}` };
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (m[7]) return { ms: Date.UTC(y, mo - 1, d, h, mi, s) };
  if (params.TZID) return { ms: zonedToUtc(y, mo, d, h, mi, s, params.TZID, tz) };
  return { ms: Date.UTC(y, mo - 1, d, h, mi, s) - tz * MINUTE };
}

export function dateToMs(date: string, tz: number): number {
  const [y, mo, d] = date.split("-").map(Number);
  return Date.UTC(y, mo - 1, d) - tz * MINUTE;
}

const timeMs = (t: ICalTime, tz: number) => (t.ms !== undefined ? t.ms : dateToMs(t.date!, tz));

/** P1D, PT1H30M, -PT15M → минуты. */
export function parseDuration(s: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(s.trim());
  if (!m) return null;
  const min = Number(m[2] ?? 0) * 7 * 1440 + Number(m[3] ?? 0) * 1440 + Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0);
  return m[1] === "-" ? -min : min;
}

/** Все VEVENT из календарного объекта (вложенные VALARM пропускаются). */
export function parseICS(text: string, tz: number): VEvent[] {
  const out: VEvent[] = [];
  let cur: VEvent | null = null;
  let depth = 0; // вложенность внутри VEVENT (VALARM)
  for (const line of unfold(text)) {
    const up = line.toUpperCase();
    if (up === "BEGIN:VEVENT") {
      cur = { uid: "", summary: "", start: null, end: null, durationMin: null, rrule: "", exdates: [], recurrenceId: null, status: "", adhdItem: "" };
      depth = 0;
      continue;
    }
    if (!cur) continue;
    if (up.startsWith("BEGIN:")) {
      depth++;
      continue;
    }
    if (up.startsWith("END:")) {
      if (depth > 0) depth--;
      else if (up === "END:VEVENT") {
        if (cur.uid) out.push(cur);
        cur = null;
      }
      continue;
    }
    if (depth > 0) continue;
    const p = parseLine(line);
    if (!p) continue;
    switch (p.name) {
      case "UID":
        cur.uid = p.value.trim();
        break;
      case "SUMMARY":
        cur.summary = unescapeText(p.value).trim();
        break;
      case "DTSTART":
        cur.start = parseTime(p.value, p.params, tz);
        break;
      case "DTEND":
        cur.end = parseTime(p.value, p.params, tz);
        break;
      case "DURATION":
        cur.durationMin = parseDuration(p.value);
        break;
      case "RRULE":
        cur.rrule = p.value.trim();
        break;
      case "EXDATE":
        for (const v of p.value.split(",")) {
          const t = parseTime(v, p.params, tz);
          if (t) cur.exdates.push(timeMs(t, tz));
        }
        break;
      case "RECURRENCE-ID": {
        const t = parseTime(p.value, p.params, tz);
        cur.recurrenceId = t ? timeMs(t, tz) : null;
        break;
      }
      case "STATUS":
        cur.status = p.value.trim().toUpperCase();
        break;
      case "X-ADHD-ITEM":
        cur.adhdItem = p.value.trim();
        break;
    }
  }
  return out;
}

// ---------- повторы ----------

const BYDAY_IDX: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

interface Rule {
  freq: string;
  interval: number;
  count: number | null;
  until: number | null;
  byday: { n: number; wd: number }[]; // n = 0 — любой такой день; 1..5, -1 — N-й в месяце
  bymonthday: number[];
}

export function parseRule(s: string, tz: number): Rule | null {
  const kv = Object.fromEntries(s.split(";").map((p) => p.split("=") as [string, string]).filter((p) => p.length === 2).map(([k, v]) => [k.toUpperCase(), v.toUpperCase()]));
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(kv.FREQ)) return null;
  const byday: { n: number; wd: number }[] = [];
  for (const d of (kv.BYDAY ?? "").split(",").filter(Boolean)) {
    const m = /^([+-]?\d)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(d);
    if (!m) return null;
    byday.push({ n: Number(m[1] ?? 0), wd: BYDAY_IDX[m[2]] });
  }
  const until = kv.UNTIL ? parseTime(kv.UNTIL, {}, tz) : null;
  return {
    freq: kv.FREQ,
    interval: Math.max(1, Number(kv.INTERVAL ?? 1) || 1),
    count: kv.COUNT ? Number(kv.COUNT) : null,
    until: until ? timeMs(until, tz) + (until.date ? DAY - 1 : 0) : null,
    byday,
    bymonthday: (kv.BYMONTHDAY ?? "").split(",").filter(Boolean).map(Number),
  };
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Подходит ли локальный день под правило (без учёта интервала). */
function dayMatches(rule: Rule, p: { year: number; month: number; day: number; weekday: number }, first: { month: number; day: number; weekday: number }): boolean {
  switch (rule.freq) {
    case "DAILY":
      return rule.byday.length === 0 || rule.byday.some((b) => b.wd === p.weekday);
    case "WEEKLY":
      return rule.byday.length ? rule.byday.some((b) => b.wd === p.weekday) : p.weekday === first.weekday;
    case "MONTHLY":
    case "YEARLY": {
      if (rule.freq === "YEARLY" && p.month !== first.month) return false;
      if (rule.bymonthday.length) return rule.bymonthday.some((d) => (d > 0 ? d : daysInMonth(p.year, p.month) + d + 1) === p.day);
      if (rule.byday.length) {
        return rule.byday.some((b) => {
          if (b.wd !== p.weekday) return false;
          if (b.n === 0) return true;
          if (b.n > 0) return Math.ceil(p.day / 7) === b.n;
          return Math.ceil((daysInMonth(p.year, p.month) - p.day + 1) / 7) === -b.n;
        });
      }
      return p.day === first.day;
    }
  }
  return false;
}

/** Начала повторов в окне [from, to). Понимает DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY. */
export function occurrences(start: number, ruleText: string, tz: number, from: number, to: number): number[] {
  const rule = parseRule(ruleText, tz);
  if (!rule) return start >= from && start < to ? [start] : [];
  const first = localParts(start, tz);
  const firstDay = Date.UTC(first.year, first.month - 1, first.day);
  const tod = (first.hour * 60 + first.minute) * MINUTE;
  const out: number[] = [];
  let count = 0;
  // Без COUNT можно не считать повторы с самого начала: начинаем за 400 дней до окна.
  const skipTo = rule.count === null ? Math.max(firstDay, Date.UTC(1970, 0, 1) + Math.floor((from + tz * MINUTE - 400 * DAY) / DAY) * DAY) : firstDay;
  for (let d = skipTo, i = 0; i < 6000; d += DAY, i++) {
    const t = d - tz * MINUTE + tod;
    if (t >= to || (rule.until !== null && t > rule.until)) break;
    const dt = new Date(d);
    const p = { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate(), weekday: dt.getUTCDay() };
    const days = Math.round((d - firstDay) / DAY);
    let ok = false;
    if (rule.freq === "DAILY") ok = days % rule.interval === 0;
    else if (rule.freq === "WEEKLY") {
      const weekStart = (x: number) => x - ((new Date(x).getUTCDay() + 6) % 7) * DAY; // недели с понедельника
      ok = Math.round((weekStart(d) - weekStart(firstDay)) / (7 * DAY)) % rule.interval === 0;
    } else if (rule.freq === "MONTHLY") ok = ((p.year - first.year) * 12 + p.month - first.month) % rule.interval === 0;
    else ok = (p.year - first.year) % rule.interval === 0;
    if (!ok || !dayMatches(rule, p, first)) continue;
    count++;
    if (rule.count !== null && count > rule.count) break;
    if (t >= from) out.push(t);
  }
  return out;
}

// ---------- в общий вид событий (как у Google) ----------

const toTime = (ms: number, allDay: boolean, tz: number) => (allDay ? { date: fmtISODate(ms, tz) } : { dateTime: new Date(ms).toISOString() });

/**
 * Разворачивает события календарного объекта в экземпляры в окне.
 * id экземпляра повтора: "uid|исходное время" — тот же, что у изменённого экземпляра (RECURRENCE-ID).
 */
export function toInstances(events: VEvent[], tz: number, from: number, to: number): GEvent[] {
  const out: GEvent[] = [];
  const byUid = new Map<string, VEvent[]>();
  for (const e of events) byUid.set(e.uid, [...(byUid.get(e.uid) ?? []), e]);

  const one = (e: VEvent, id: string, start: number, recurringId?: string): GEvent => {
    const allDay = e.start?.date !== undefined;
    const baseStart = timeMs(e.start!, tz);
    const len = e.end ? timeMs(e.end, tz) - baseStart : (e.durationMin ?? (allDay ? 1440 : 0)) * MINUTE;
    return {
      id,
      status: e.status === "CANCELLED" ? "cancelled" : "confirmed",
      summary: e.summary,
      start: toTime(start, allDay, tz),
      end: toTime(start + len, allDay, tz),
      recurringEventId: recurringId,
      extendedProperties: e.adhdItem ? { private: { adhdItem: e.adhdItem } } : undefined,
    };
  };

  for (const [uid, group] of byUid) {
    const master = group.find((e) => e.recurrenceId === null && e.start);
    const overrides = group.filter((e) => e.recurrenceId !== null && e.start);
    const recurring = Boolean(master?.rrule) || overrides.length > 0;
    if (master && !master.rrule && overrides.length === 0) {
      const s = timeMs(master.start!, tz);
      const len = master.end ? timeMs(master.end, tz) - s : 0;
      if (s < to && s + Math.max(len, 1) > from) out.push(one(master, uid, s));
      continue;
    }
    const replaced = new Set(overrides.map((o) => o.recurrenceId));
    if (master?.rrule) {
      const excluded = new Set(master.exdates);
      for (const t of occurrences(timeMs(master.start!, tz), master.rrule, tz, from, to)) {
        if (!excluded.has(t) && !replaced.has(t)) out.push(one(master, `${uid}|${t}`, t, uid));
      }
    }
    for (const o of overrides) {
      const s = timeMs(o.start!, tz);
      if (s >= from && s < to) out.push(one(o, `${uid}|${o.recurrenceId}`, s, recurring ? uid : undefined));
    }
  }
  return out;
}

// ---------- сборка ----------

const pad = (n: number) => String(n).padStart(2, "0");
const utcStamp = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
};
const dateStamp = (ms: number, tz: number) => fmtISODate(ms, tz).replace(/-/g, "");

/** Строка длиннее 75 байт переносится (RFC 5545, 3.1). */
export function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let cur = "";
  let len = 0;
  for (const ch of line) {
    const n = new TextEncoder().encode(ch).length;
    if (len + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
      len = 0;
    }
    cur += ch;
    len += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

function timeLines(it: Item, tz: number): string[] {
  const start = it.start!;
  if (it.allDay) return [`DTSTART;VALUE=DATE:${dateStamp(start, tz)}`, `DTEND;VALUE=DATE:${dateStamp(start + DAY, tz)}`];
  return [`DTSTART:${utcStamp(start)}`, `DTEND:${utcStamp(start + (it.durationMin ?? DEFAULT_DURATION_MIN) * MINUTE)}`];
}

/** Новое событие из записи бота. Напоминаний (VALARM) нет: напоминает бот. */
export function buildICS(it: Item, uid: string, tz: number, now: number): string {
  const rr = botRRule(it.recurrence);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//adhd-bot//RU",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${utcStamp(now)}`,
    ...timeLines(it, tz),
    `SUMMARY:${escapeText(it.title)}`,
    ...(rr ? [rr] : []),
    `X-ADHD-ITEM:${it.id}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

/**
 * Меняет название и время в существующем событии, не трогая остальное (место, описание, участников).
 * Только основное событие (без RECURRENCE-ID); повтор не меняется.
 */
export function patchICS(text: string, it: Item, tz: number, now: number): string {
  const lines = unfold(text);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].toUpperCase() !== "BEGIN:VEVENT") {
      out.push(lines[i++]);
      continue;
    }
    const block: string[] = [];
    let depth = 0;
    for (; i < lines.length; i++) {
      const up = lines[i].toUpperCase();
      block.push(lines[i]);
      if (up.startsWith("BEGIN:")) depth++;
      else if (up.startsWith("END:") && --depth === 0) {
        i++;
        break;
      }
    }
    // Свойства самого события (не вложенных VALARM).
    const top: number[] = [];
    let d = 0;
    block.forEach((l, k) => {
      const up = l.toUpperCase();
      if (up.startsWith("BEGIN:")) d++;
      else if (up.startsWith("END:")) d--;
      else if (d === 1) top.push(k);
    });
    if (top.some((k) => block[k].toUpperCase().startsWith("RECURRENCE-ID"))) {
      out.push(...block);
      continue;
    }
    const drop = new Set(top.filter((k) => ["DTSTART", "DTEND", "DURATION", "SUMMARY", "DTSTAMP"].includes(parseLine(block[k])?.name ?? "")));
    const kept = block.filter((_, k) => !drop.has(k));
    out.push(kept[0], `DTSTAMP:${utcStamp(now)}`, ...timeLines(it, tz), `SUMMARY:${escapeText(it.title)}`, ...kept.slice(1));
  }
  return out.map(fold).join("\r\n") + "\r\n";
}

/** UID для нового события бота. */
export const newUid = (itemId: number) => `adhd-${itemId}-${crypto.randomUUID()}`;

export { timeMs };
