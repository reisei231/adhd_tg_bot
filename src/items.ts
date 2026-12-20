// Превращение действий нейросети в записи — с проверкой всех полей.

import { truncate } from "./format.ts";
import { parseLocal, type Action } from "./parse.ts";
import { alignToRule, fixPast, isValidRecurrence } from "./remind.ts";
import { startOfDay } from "./time.ts";
import { isCalKind, type Item } from "./types.ts";

export const VALID_TYPES = new Set(["event", "task", "idea", "shopping"]);

/** Минуты из ответа модели: только целые от 1 до суток, иначе null. */
export function cleanMinutes(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 && n <= 24 * 60 ? n : null;
}

export function cleanTitle(v: unknown): string {
  return typeof v === "string" ? truncate(v.replace(/\s+/g, " "), 120) : "";
}

function applyStart(it: Item, a: Action, tz: number, now: number): boolean {
  if (typeof a.start !== "string") return false;
  const r = parseLocal(a.start, tz);
  if (!r) return false;
  it.allDay = r.dateOnly || a.all_day === true;
  const ms = alignToRule(it.allDay ? startOfDay(r.ms, tz) : r.ms, it.recurrence, tz);
  const fixed = fixPast(ms, it.allDay, it.recurrence, tz, now);
  it.start = fixed.ms;
  return fixed.shifted;
}

/** Новая запись из действия create. null — если даже названия нет. */
export function buildItem(a: Action, chatId: number, fallbackTitle: string, tz: number, now: number): { item: Item; shifted: boolean } | null {
  const type = typeof a.type === "string" && VALID_TYPES.has(a.type.toLowerCase()) ? a.type.toLowerCase() : "task";
  const title = cleanTitle(a.title) || truncate(fallbackTitle, 60);
  if (!title) return null;
  const it: Item = {
    id: 0,
    chatId,
    type,
    title,
    start: null,
    allDay: false,
    durationMin: cleanMinutes(a.duration_min),
    travelMin: cleanMinutes(a.travel_min),
    recurrence: isValidRecurrence(a.recurrence) ? a.recurrence : "",
    status: "active",
    cal: isCalKind(a.cal) ? a.cal : "personal",
  };
  let shifted = false;
  if (type !== "idea" && type !== "shopping") shifted = applyStart(it, a, tz, now);
  if (it.start === null) it.recurrence = "";
  return { item: it, shifted };
}

/** Применяет к записи поля из действия update (null в ответе модели — «не менять»). */
export function applyUpdate(it: Item, a: Action, tz: number, now: number): Item {
  const next: Item = { ...it };
  const title = cleanTitle(a.title);
  if (title) next.title = title;
  if (typeof a.type === "string" && VALID_TYPES.has(a.type)) next.type = a.type;
  if (a.travel_min != null) next.travelMin = cleanMinutes(a.travel_min);
  if (a.duration_min != null) next.durationMin = cleanMinutes(a.duration_min);
  // Чтобы убрать повтор, модель присылает "recurrence": "none" (null — «не менять»).
  if (a.recurrence != null) next.recurrence = isValidRecurrence(a.recurrence) ? a.recurrence : "";
  // Импортированные из календаря записи остаются в своём календаре.
  if (isCalKind(a.cal) && (it.source ?? "bot") === "bot") next.cal = a.cal;
  applyStart(next, a, tz, now);
  if (next.start === null) next.recurrence = "";
  else next.start = alignToRule(next.start, next.recurrence, tz);
  return next;
}
