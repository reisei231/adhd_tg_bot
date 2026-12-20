import { DAY, MINUTE, fromLocal, localParts, startOfDay } from "./time.ts";
import type { Item, NewReminder, Reminder } from "./types.ts";

export const PREP_LEAD_MIN = 15; // «через 15 минут собираться / закругляться»
export const ALL_DAY_HOUR = 10; // во сколько напоминать о деле «на весь день»
export const MORNING_HOUR = 9;
export const EVENING_HOUR = 19;

/** Повторные напоминания, пока человек не нажмёт кнопку: через 5, 10, 15 и 30 минут. */
export const NAG_DELAYS_MIN = [5, 10, 15, 30];

/** Напоминание, на которое нужно ответить кнопкой (и которое повторяется). */
export const isMain = (kind: string) => kind === "start" || kind === "leave" || kind === "nag";

/** Напоминания для ближайшего повтора записи. */
export function planReminders(it: Item, tz: number, now: number): NewReminder[] {
  if (it.start === null || it.status !== "active" || it.type === "idea" || it.type === "shopping") return [];
  const start = it.start;
  const out: NewReminder[] = [];
  const add = (at: number, kind: string) => {
    if (at < now - MINUTE) return;
    out.push({ itemId: it.id, chatId: it.chatId, occAt: start, fireAt: at, kind, attempt: 0 });
  };
  if (it.allDay) {
    const p = localParts(start, tz);
    add(fromLocal(p.year, p.month, p.day, ALL_DAY_HOUR, 0, tz), "start");
    return out;
  }
  const travel = it.travelMin ?? 0;
  if (travel > 0) {
    const leave = start - travel * MINUTE;
    add(leave - PREP_LEAD_MIN * MINUTE, "prep");
    add(leave, "leave");
  } else if (it.type === "event") {
    add(start - PREP_LEAD_MIN * MINUTE, "prep");
    add(start, "start");
  } else {
    add(start, "start");
  }
  return out;
}

/** Следующее повторное напоминание, если ещё не все попытки исчерпаны. */
export function nextNag(r: Reminder | NewReminder, now: number): NewReminder | null {
  if (!isMain(r.kind) || r.attempt >= NAG_DELAYS_MIN.length) return null;
  return {
    itemId: r.itemId,
    chatId: r.chatId,
    occAt: r.occAt,
    fireAt: now + NAG_DELAYS_MIN[r.attempt] * MINUTE,
    kind: "nag",
    attempt: r.attempt + 1,
  };
}

const SIMPLE_RECURRENCES = new Set(["daily", "weekly", "weekdays"]);

/**
 * Повтор «по N-м дням недели месяца»: "nth:<день недели 0–6, 0 = вс>:<номера недель 1–5>",
 * например "nth:3:1,2,3" — 1-я, 2-я и 3-я среда месяца.
 */
const NTH_RE = /^nth:([0-6]):([1-5](?:,[1-5])*)$/;

export function parseNth(rec: string): { weekday: number; nths: Set<number> } | null {
  const m = NTH_RE.exec(rec);
  return m ? { weekday: Number(m[1]), nths: new Set(m[2].split(",").map(Number)) } : null;
}

export function isValidRecurrence(rec: unknown): rec is string {
  return typeof rec === "string" && (SIMPLE_RECURRENCES.has(rec) || NTH_RE.test(rec));
}

/** Подходит ли день под правило повтора «nth». */
export function matchesNth(ms: number, tz: number, rule: { weekday: number; nths: Set<number> }): boolean {
  const p = localParts(ms, tz);
  return p.weekday === rule.weekday && rule.nths.has(Math.ceil(p.day / 7));
}

/** Следующий повтор строго после `after`. */
export function nextOccurrence(start: number, rec: string, tz: number, after: number): number | null {
  if (!isValidRecurrence(rec)) return null;
  const nth = parseNth(rec);
  let t = start;
  for (let i = 0; i < 2000; i++) {
    if (rec === "weekly") t += 7 * DAY;
    else t += DAY;
    if (t <= after) continue;
    if (rec === "weekdays" && [0, 6].includes(localParts(t, tz).weekday)) continue;
    if (nth && !matchesNth(t, tz, nth)) continue;
    return t;
  }
  return null;
}

/** Для повтора «nth» сдвигает начало на ближайший подходящий день (если модель ошиблась с датой). */
export function alignToRule(start: number, rec: string, tz: number): number {
  const nth = parseNth(rec);
  if (!nth || matchesNth(start, tz, nth)) return start;
  return nextOccurrence(start, rec, tz, start) ?? start;
}

/**
 * Время, которое модель поставила в прошлое («в 9 таблетки», сказанное в 14:00),
 * переносим на ближайшее будущее.
 */
export function fixPast(start: number, allDay: boolean, rec: string, tz: number, now: number): { ms: number; shifted: boolean } {
  const isPast = allDay ? start < startOfDay(now, tz) : start < now - MINUTE;
  if (!isPast) return { ms: start, shifted: false };
  const next = nextOccurrence(start, rec, tz, now);
  if (next !== null) return { ms: next, shifted: true };
  // Не повторяющееся: двигаем на сутки, только если промах меньше суток.
  if (now - start < DAY) return { ms: start + DAY, shifted: true };
  return { ms: start, shifted: false };
}

/** «Вечером»: сегодня в 19:00, а если уже вечер — завтра в 9:00. */
export function snoozeEvening(now: number, tz: number): number {
  const p = localParts(now, tz);
  const evening = fromLocal(p.year, p.month, p.day, EVENING_HOUR, 0, tz);
  if (now < evening - 30 * MINUTE) return evening;
  return fromLocal(p.year, p.month, p.day + 1, MORNING_HOUR, 0, tz);
}
