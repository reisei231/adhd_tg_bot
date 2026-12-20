// Сопоставление записей бота с событиями Google Календаря. Только чистые функции — без сети и базы.

import type { GEvent } from "./gapi.ts";
import { cleanMinutes, cleanTitle } from "./items.ts";
import { parseNth } from "./remind.ts";
import { DAY, MINUTE, fmtISODate, parseTZ, startOfDay } from "./time.ts";
import type { CalKind, Item } from "./types.ts";

/** Длительность события в Google, если пользователь её не назвал. */
export const DEFAULT_DURATION_MIN = 30;
/** Окно, в котором забираем события из Google. */
export const PULL_BEFORE = 2 * 60 * MINUTE;
export const PULL_AHEAD = 14 * DAY;

const BYDAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** Повтор бота → правило RRULE для Google. */
export function rrule(rec: string): string | null {
  if (rec === "daily") return "RRULE:FREQ=DAILY";
  if (rec === "weekly") return "RRULE:FREQ=WEEKLY";
  if (rec === "weekdays") return "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
  const nth = parseNth(rec);
  if (nth) return `RRULE:FREQ=MONTHLY;BYDAY=${[...nth.nths].sort().map((n) => `${n}${BYDAY[nth.weekday]}`).join(",")}`;
  return null;
}

/**
 * Запись бота → тело события Google.
 * withRecurrence: для записей из Google не трогаем повтор (это экземпляры серии).
 */
export function toGoogleEvent(it: Item, tz: number, calTz: string, withRecurrence: boolean): Record<string, unknown> {
  if (it.start === null) throw new Error("toGoogleEvent: нет времени");
  const ev: Record<string, unknown> = { summary: it.title };
  if (it.allDay) {
    ev.start = { date: fmtISODate(it.start, tz) };
    ev.end = { date: fmtISODate(it.start + DAY, tz) };
  } else {
    const zone = calTz ? { timeZone: calTz } : {};
    const end = it.start + (it.durationMin ?? DEFAULT_DURATION_MIN) * MINUTE;
    ev.start = { dateTime: new Date(it.start).toISOString(), ...zone };
    ev.end = { dateTime: new Date(end).toISOString(), ...zone };
  }
  if (withRecurrence) {
    const r = rrule(it.recurrence);
    ev.recurrence = r ? [r] : [];
  }
  return ev;
}

export interface Remote {
  title: string;
  start: number;
  allDay: boolean;
  durationMin: number | null;
}

const IMPORT_TYPES = new Set(["default", "fromGmail", "birthday"]);

/** Стоит ли забирать событие: не отменено, не «не в офисе», пользователь не отказался. */
export function shouldImport(ev: GEvent): boolean {
  if (ev.status === "cancelled") return false;
  if (ev.eventType && !IMPORT_TYPES.has(ev.eventType)) return false;
  if (ev.attendees?.some((a) => a.self && a.responseStatus === "declined")) return false;
  return true;
}

function parseDateOnly(s: string, tz: number): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - tz * MINUTE;
}

/** Событие Google → поля записи. null — если событие не нужно или без времени. */
export function fromGoogleEvent(ev: GEvent, tz: number): Remote | null {
  if (!shouldImport(ev) || !ev.start) return null;
  const title = cleanTitle(ev.summary) || "Без названия";
  if (ev.start.date) {
    const start = parseDateOnly(ev.start.date, tz);
    return start === null ? null : { title, start, allDay: true, durationMin: null };
  }
  const start = Date.parse(ev.start.dateTime ?? "");
  if (Number.isNaN(start)) return null;
  const end = Date.parse(ev.end?.dateTime ?? "");
  const durationMin = Number.isNaN(end) ? null : cleanMinutes(Math.round((end - start) / MINUTE));
  return { title, start, allDay: false, durationMin };
}

/** Отличается ли запись от события (длительность по умолчанию считаем равной). */
export function differs(it: Item, r: Remote): boolean {
  if (it.title !== r.title || it.start !== r.start || it.allDay !== r.allDay) return true;
  return !r.allDay && (it.durationMin ?? DEFAULT_DURATION_MIN) !== (r.durationMin ?? DEFAULT_DURATION_MIN);
}

export function applyRemote(it: Item, r: Remote): Item {
  return { ...it, title: r.title, start: r.start, allDay: r.allDay, durationMin: r.allDay ? it.durationMin : r.durationMin ?? it.durationMin };
}

/** Как запись связана с внешним календарём: id события и «есть неотправленная правка». */
export interface Link {
  id: (it: Item) => string | null | undefined;
  pending: (it: Item) => boolean;
}

export const GOOGLE_LINK: Link = { id: (it) => it.gId, pending: (it) => it.gState === "push" };
export const YANDEX_LINK: Link = { id: (it) => it.yId, pending: (it) => it.yState === "push" };

export interface SyncPlan {
  create: { gId: string; remote: Remote }[]; // новые события из Google
  update: Item[]; // записи, изменённые в Google (уже с новыми полями)
  remove: Item[]; // записи, событие которых больше не нужно (отказался от встречи)
  link: { itemId: number; gId: string }[]; // событие создано ботом, но связь ещё не записана
  check: Item[]; // записи в окне, событий которых нет в выдаче: удалены или перенесены — проверить по одному
}

/**
 * Сравнивает события из Google (окно [winStart, winEnd)) с записями бота, связанными с Google.
 * Записи, изменённые в боте и ещё не отправленные (g_state = push), не трогаем: правка в боте важнее.
 */
export function reconcile(local: Item[], events: GEvent[], tz: number, winStart: number, winEnd: number, link: Link = GOOGLE_LINK): SyncPlan {
  const plan: SyncPlan = { create: [], update: [], remove: [], link: [], check: [] };
  const byGid = new Map<string, Item>();
  for (const it of local) {
    const id = link.id(it);
    if (id) byGid.set(id, it);
  }
  const seen = new Set<string>();

  for (const ev of events) {
    // Экземпляр повторяющегося события, которое создал бот: повтор и так ведёт бот.
    if (ev.recurringEventId && byGid.has(ev.recurringEventId)) {
      seen.add(ev.recurringEventId);
      continue;
    }
    const it = byGid.get(ev.id);
    if (it) {
      seen.add(ev.id);
      if (it.status !== "active" || link.pending(it)) continue;
      const r = fromGoogleEvent(ev, tz);
      if (!r) plan.remove.push(it);
      else if (differs(it, r)) plan.update.push(applyRemote(it, r));
      continue;
    }
    const botId = Number(ev.extendedProperties?.private?.adhdItem);
    if (Number.isInteger(botId) && botId > 0) {
      plan.link.push({ itemId: botId, gId: ev.id });
      continue;
    }
    const r = fromGoogleEvent(ev, tz);
    if (r) plan.create.push({ gId: ev.id, remote: r });
  }

  for (const it of local) {
    const id = link.id(it);
    if (!id || seen.has(id) || it.status !== "active" || link.pending(it) || it.start === null) continue;
    const inWindow = it.recurrence ? true : it.start >= winStart && it.start < winEnd;
    if (inWindow) plan.check.push(it);
  }
  return plan;
}

/** Новая запись из события Google. */
export function itemFromRemote(chatId: number, extId: string, r: Remote, source: "google" | "yandex" = "google", kind: CalKind = "personal"): Item {
  return {
    id: 0,
    chatId,
    type: "event",
    title: r.title,
    start: r.start,
    allDay: r.allDay,
    durationMin: r.allDay ? null : r.durationMin,
    travelMin: null,
    recurrence: "",
    status: "active",
    source,
    cal: kind,
    ...(source === "google" ? { gId: extId, gState: null, gCal: kind } : { yId: extId, yState: null, yCal: kind }),
  };
}

/** Смещение часового пояса (IANA) сейчас, в минутах. null — если не удалось. */
export function zoneOffset(zone: string, now: number): number | null {
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(new Date(now))
      .find((p) => p.type === "timeZoneName")?.value;
    if (!name) return null;
    if (name === "GMT") return 0;
    return parseTZ(name.replace(/^GMT/, ""));
  } catch {
    return null;
  }
}

/** Начало окна синхронизации — не раньше начала сегодняшнего дня. */
export function pullWindow(now: number, tz: number): [number, number] {
  return [Math.min(now - PULL_BEFORE, startOfDay(now, tz)), now + PULL_AHEAD];
}
