// Оформление сообщений. Разметка — HTML-режим Telegram (<b>, <i>, <s>, <code>, <blockquote>):
// выглядит так же, как Markdown, но не ломается от точек, скобок и дефисов в тексте нейросети.

import { WEEKDAYS_LONG, WEEKDAYS_SHORT } from "./parse.ts";
import { ALL_DAY_HOUR, NAG_DELAYS_MIN, PREP_LEAD_MIN, parseNth } from "./remind.ts";
import { DAY, MINUTE, fmtTime, localParts, startOfDay } from "./time.ts";
import type { DueReminder, Item, Keyboard } from "./types.ts";

const MONTHS_GEN = ["", "января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

export const TYPE_ICON: Record<string, string> = { event: "📅", task: "📌", idea: "💡", shopping: "🛒" };
const REC_TEXT: Record<string, string> = { daily: "каждый день", weekdays: "по будням", weekly: "каждую неделю" };
const WEEKDAYS_DAT_PL = ["воскресеньям", "понедельникам", "вторникам", "средам", "четвергам", "пятницам", "субботам"];

/** «каждую неделю», «по 1-м, 2-м и 3-м средам месяца» */
export function recurrenceText(rec: string): string {
  if (REC_TEXT[rec]) return REC_TEXT[rec];
  const nth = parseNth(rec);
  if (!nth) return "";
  const ns = [...nth.nths].sort().map((n) => `${n}-м`);
  const list = ns.length > 1 ? `${ns.slice(0, -1).join(", ")} и ${ns[ns.length - 1]}` : ns[0];
  return `по ${list} ${WEEKDAYS_DAT_PL[nth.weekday]} месяца`;
}

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function truncate(s: string, n: number): string {
  const r = [...s.trim()];
  return r.length <= n ? r.join("") : r.slice(0, n).join("").trimEnd() + "…";
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** «ср, 23 декабря» */
export function fmtDate(ms: number, tz: number): string {
  const p = localParts(ms, tz);
  return `${WEEKDAYS_SHORT[p.weekday]}, ${p.day} ${MONTHS_GEN[p.month]}`;
}

/** «сегодня» / «завтра» / «ср, 23 декабря» */
export function fmtDay(ms: number, tz: number, now: number): string {
  const diff = Math.round((startOfDay(ms, tz) - startOfDay(now, tz)) / DAY);
  if (diff === 0) return "сегодня";
  if (diff === 1) return "завтра";
  return fmtDate(ms, tz);
}

/** «сегодня в 15:00» */
export function fmtWhen(ms: number, tz: number, now: number): string {
  return `${fmtDay(ms, tz, now)} в ${fmtTime(ms, tz)}`;
}

/** Карточка записи после создания или изменения. */
export function itemCard(it: Item, tz: number, now: number): string {
  const icon = TYPE_ICON[it.type] ?? "📌";
  const title = `${icon} <b>${esc(it.title)}</b>${it.cal === "work" ? " · 💼 <i>работа</i>" : ""}`;
  if (it.type === "idea") return `${title} · <i>в идеи</i>`;
  if (it.type === "shopping") return `${title} · <i>в покупки</i>`;
  if (it.start === null) return `${title}\n📥 <i>без даты — скажи когда, и я напомню</i>`;

  const lines = [title];
  if (it.allDay) {
    lines.push(`🗓 ${fmtDay(it.start, tz, now)} · весь день`, `⏰ напомню в ${String(ALL_DAY_HOUR).padStart(2, "0")}:00`);
  } else {
    let time = fmtTime(it.start, tz);
    if (it.durationMin) time += `–${fmtTime(it.start + it.durationMin * MINUTE, tz)}`;
    lines.push(`🗓 ${fmtDay(it.start, tz, now)} · ${time}`);
    if (it.travelMin) {
      lines.push(`🚶 выйти в ${fmtTime(it.start - it.travelMin * MINUTE, tz)} · дорога ${it.travelMin} мин`);
    }
  }
  const rec = recurrenceText(it.recurrence);
  if (rec) lines.push(`🔁 ${rec}`);
  return lines.join("\n");
}

/** Строки расписания; withDays — с заголовками дней. */
export function agendaLines(items: Item[], tz: number, withDays: boolean): string {
  const out: string[] = [];
  let lastDay = "";
  for (const it of items) {
    if (it.start === null) continue;
    if (withDays) {
      const p = localParts(it.start, tz);
      const day = `${cap(WEEKDAYS_LONG[p.weekday])}, ${p.day} ${MONTHS_GEN[p.month]}`;
      if (day !== lastDay) {
        if (lastDay) out.push("");
        out.push(`<b>${day}</b>`);
        lastDay = day;
      }
    }
    const at = it.allDay ? "весь день" : fmtTime(it.start, tz);
    let line = `<code>${at}</code>  ${TYPE_ICON[it.type] ?? "📌"} ${esc(it.title)}`;
    if (it.travelMin && !it.allDay) line += ` · <i>выйти в ${fmtTime(it.start - it.travelMin * MINUTE, tz)}</i>`;
    if (it.recurrence) line += " 🔁";
    if (it.cal === "work") line += " 💼";
    out.push(line);
  }
  return out.join("\n");
}

const INBOX_HEAD: Record<string, string> = { task: "📥 <b>Дела без даты</b>", idea: "💡 <b>Идеи</b>", shopping: "🛒 <b>Покупки</b>" };

export function inboxText(kind: string, items: Item[]): string {
  const head = INBOX_HEAD[kind] ?? INBOX_HEAD.task;
  if (items.length === 0) return `${head}\n\n<i>Пусто</i> 🌿`;
  return `${head} · ${items.length}\n\n${items.map((it) => `• ${esc(it.title)}`).join("\n")}`;
}

export const OFFTOPIC_TEXT =
  "🙂 Я помогаю только с делами, расписанием и напоминаниями.\n\nНапиши, что нужно сделать и когда — например, <i>«завтра в 10 позвонить в банк»</i>.";

export const HELP_TEXT = `👋 <b>Привет! Я помогаю не забывать.</b>

Пиши или надиктовывай голосовым — как другу:
<blockquote>завтра в 3 к зубному, ехать минут 40
каждый день в 9 утра таблетки
в среду сдать отчёт, и молоко кончилось
перенеси зубного на четверг
что у меня на неделе?</blockquote>
Я сам разложу всё по полочкам и напомню заранее: когда пора собираться и когда выходить. Не ответишь — напомню ещё раз 🙂

<b>Команды</b>
/today — что сегодня
/tomorrow — что завтра
/week — неделя вперёд
/inbox — дела без даты
/ideas — идеи
/shop — покупки
/tz — часовой пояс, например <code>/tz +3</code>
/google — подключить Google Календарь
/yandex — подключить Яндекс Календарь
/icloud — подключить календарь iPhone (iCloud)`;

export function reminderMessage(d: DueReminder): { text: string; keyboard?: Keyboard } {
  const it = d.item;
  const tz = d.tz;
  const title = esc(it.title);
  const at = it.start !== null && !it.allDay ? fmtTime(it.start, tz) : "";
  const icon = TYPE_ICON[it.type] ?? "📌";
  const travel = it.travelMin ?? 0;
  let text: string;
  switch (d.kind) {
    case "prep":
      return {
        text:
          travel > 0
            ? `🧳 <b>Через ${PREP_LEAD_MIN} минут выходить</b>\n\n${icon} ${title} в ${at}\n<i>Закругляйся и собирайся.</i>`
            : `⏳ <b>Через ${PREP_LEAD_MIN} минут</b>\n\n${icon} ${title} в ${at}\n<i>Закругляйся с тем, что сейчас делаешь.</i>`,
      };
    case "leave":
      text = `🚶 <b>Пора выходить!</b>\n\n${icon} ${title} в ${at}\n🛣 дорога ~${travel} мин`;
      break;
    case "nag":
      text =
        d.attempt >= NAG_DELAYS_MIN.length
          ? `⏰ <b>Последний раз напоминаю</b>\n\n${icon} ${title}\n<i>Если уже неактуально — просто удали.</i>`
          : `⏰ <b>Напоминаю ещё раз</b>\n\n${icon} ${title}`;
      break;
    default:
      if (it.allDay) text = `📌 <b>Сегодня:</b> ${title}`;
      else if (it.type === "event") text = `🔔 <b>Начинается:</b> ${title}`;
      else text = `🔔 <b>Пора:</b> ${title}`;
  }
  const id = String(d.id);
  const keyboard: Keyboard = {
    inline_keyboard: [
      [{ text: d.kind === "leave" ? "✅ Выхожу" : "✅ Сделал", callback_data: `d:${id}` }],
      [
        { text: "⏰ 10 мин", callback_data: `s10:${id}` },
        { text: "⏰ 1 час", callback_data: `s60:${id}` },
        { text: "🌙 Вечером", callback_data: `se:${id}` },
      ],
    ],
  };
  if (d.kind === "nag" && d.attempt >= NAG_DELAYS_MIN.length) {
    keyboard.inline_keyboard.push([{ text: "🗑 Удалить", callback_data: `x:${it.id}` }]);
  }
  return { text, keyboard };
}

/** Убирает markdown-разметку из ответа модели (мы шлём HTML). */
export function stripMarkdown(s: string): string {
  return s.replace(/\*\*|__|`/g, "");
}
