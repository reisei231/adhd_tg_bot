// Время. Внутри всё в миллисекундах UTC; часовой пояс пользователя — фиксированное
// смещение в минутах (Москва = 180). Переходов на летнее время нет, поэтому сутки — ровно DAY.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface LocalParts {
  year: number;
  month: number; // 1–12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = воскресенье
}

export function localParts(ms: number, tz: number): LocalParts {
  const t = new Date(ms + tz * MINUTE);
  return {
    year: t.getUTCFullYear(),
    month: t.getUTCMonth() + 1,
    day: t.getUTCDate(),
    hour: t.getUTCHours(),
    minute: t.getUTCMinutes(),
    weekday: t.getUTCDay(),
  };
}

/** Местное время пользователя → миллисекунды UTC. Переполнение дней/месяцев допускается. */
export function fromLocal(year: number, month: number, day: number, hour: number, minute: number, tz: number): number {
  return Date.UTC(year, month - 1, day, hour, minute) - tz * MINUTE;
}

export function startOfDay(ms: number, tz: number): number {
  const p = localParts(ms, tz);
  return fromLocal(p.year, p.month, p.day, 0, 0, tz);
}

const pad = (n: number) => String(n).padStart(2, "0");

export function fmtTime(ms: number, tz: number): string {
  const p = localParts(ms, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function fmtISODate(ms: number, tz: number): string {
  const p = localParts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function tzString(off: number): string {
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return a % 60 === 0 ? `UTC${sign}${a / 60}` : `UTC${sign}${Math.floor(a / 60)}:${pad(a % 60)}`;
}

export function parseTZ(input: string): number | null {
  const s = input.trim().toUpperCase().replace(/^UTC/, "").trim();
  const m = /^([+-]?)(\d{1,2})(?::(\d{2}))?$/.exec(s);
  if (!m) return null;
  const hours = Number(m[2]);
  const mins = m[3] ? Number(m[3]) : 0;
  if (hours > 14 || mins >= 60) return null;
  const total = hours * 60 + mins;
  if (m[1] === "-") return hours > 12 ? null : -total;
  return total;
}
