import assert from "node:assert/strict";
import { test } from "node:test";
import { agendaLines, esc, itemCard, recurrenceText, reminderMessage, truncate } from "../src/format.ts";
import { applyUpdate, buildItem, cleanMinutes } from "../src/items.ts";
import { buildPrompt, parseActions, parseDate, parseLocal } from "../src/parse.ts";
import { NAG_DELAYS_MIN, fixPast, nextNag, nextOccurrence, planReminders, snoozeEvening } from "../src/remind.ts";
import { fmtTime, fromLocal, parseTZ } from "../src/time.ts";
import type { DueReminder, Item, NewReminder } from "../src/types.ts";

const TZ = 180; // Москва
const at = (s: string) => {
  const [d, t = "00:00"] = s.split(" ");
  const [y, mo, day] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  return fromLocal(y, mo, day, h, mi, TZ);
};
// 2026-12-20 — воскресенье, 14:00 по Москве.
const NOW = at("2026-12-20 14:00");

const item = (over: Partial<Item>): Item => ({
  id: 1, chatId: 9, type: "task", title: "Дело", start: null, allDay: false,
  durationMin: null, travelMin: null, recurrence: "", status: "active", ...over,
});

test("parseActions терпимо разбирает ответы модели", () => {
  const cases: [string, number][] = [
    ['{"actions":[{"op":"create","title":"A"},{"op":"delete","id":2}]}', 2],
    ['```json\n{"actions":[{"op":"create","title":"A"}]}\n```', 1],
    ['[{"type":"task","title":"A"}]', 1],
    ['{"items":[{"type":"task","title":"A"}]}', 1],
    ['\n\n Вот: {"actions":[{"op":"reply","text":"hi"}]}', 1],
    ['{"actions":[{"op":"OFFTOPIC"}]}', 1],
  ];
  for (const [raw, n] of cases) {
    const acts = parseActions(raw);
    assert.equal(acts.length, n, raw);
    assert.ok(acts[0].op, raw);
  }
  assert.equal(parseActions('{"actions":[{"op":"OFFTOPIC"}]}')[0].op, "offtopic");
  assert.equal(parseActions('[{"title":"A"}]')[0].op, "create");
  assert.throws(() => parseActions('{"actions":[]}'), "пустой ответ — пробуем запасную модель");
  assert.throws(() => parseActions("не json"));
});

test("parseLocal понимает разные форматы", () => {
  assert.deepEqual(parseLocal("2026-12-25T11:00|null", TZ), { ms: at("2026-12-25 11:00"), dateOnly: false });
  assert.deepEqual(parseLocal("2026-12-25T11:00:00+03:00", TZ), { ms: at("2026-12-25 11:00"), dateOnly: false });
  assert.deepEqual(parseLocal("2026-12-25 11:00", TZ), { ms: at("2026-12-25 11:00"), dateOnly: false });
  assert.deepEqual(parseLocal("2026-12-23", TZ), { ms: at("2026-12-23 00:00"), dateOnly: true });
  assert.equal(parseLocal("null", TZ), null);
  assert.equal(parseLocal("2026-13-01", TZ), null);
  assert.equal(parseLocal("завтра", TZ), null);
  assert.equal(parseDate("2026-12-25T11:00", TZ), at("2026-12-25 00:00"));
});

test("промпт: дни недели, часовой пояс, запрет посторонних тем", () => {
  const p = buildPrompt(NOW, TZ, [item({ id: 7, title: "Зубной", start: at("2026-12-24 15:00"), type: "event" })]);
  for (const want of ["2026-12-20 14:00 (воскресенье)", "2026-12-21 — пн (завтра)", "2026-12-25 — пт", "2026-12-26 — сб", "UTC+3", '"op":"offtopic"', "7 | event | Зубной | 2026-12-24 15:00 | -"]) {
    assert.ok(p.includes(want), `в промпте нет «${want}»`);
  }
});

test("напоминания с дорогой: подготовка и выход", () => {
  const rs = planReminders(item({ type: "event", start: at("2026-12-21 15:00"), travelMin: 40 }), TZ, NOW);
  assert.deepEqual(rs.map((r) => [r.kind, fmtTime(r.fireAt, TZ)]), [["prep", "14:05"], ["leave", "14:20"]]);
});

test("напоминания разных типов", () => {
  const s = at("2026-12-20 16:00");
  assert.deepEqual(planReminders(item({ start: s }), TZ, NOW).map((r) => r.kind), ["start"]);
  assert.deepEqual(planReminders(item({ type: "event", start: s }), TZ, NOW).map((r) => r.kind), ["prep", "start"]);
  const allDay = planReminders(item({ start: at("2026-12-23"), allDay: true }), TZ, NOW);
  assert.equal(allDay.length, 1);
  assert.equal(allDay[0].fireAt, at("2026-12-23 10:00"));
  assert.equal(planReminders(item({ type: "idea", start: s }), TZ, NOW).length, 0);
  // подготовка уже в прошлом — пропускаем её, основное оставляем
  assert.deepEqual(planReminders(item({ type: "event", start: at("2026-12-20 14:05") }), TZ, NOW).map((r) => r.kind), ["start"]);
});

test("повторные напоминания: ровно столько, сколько задержек", () => {
  let r: NewReminder | null = { itemId: 1, chatId: 9, occAt: 0, fireAt: 0, kind: "start", attempt: 0 };
  let count = 0;
  while ((r = nextNag(r, NOW))) count++;
  assert.equal(count, NAG_DELAYS_MIN.length);
  assert.equal(nextNag({ itemId: 1, chatId: 9, occAt: 0, fireAt: 0, kind: "prep", attempt: 0 }, NOW), null);
});

test("повторы: каждый день и по будням", () => {
  assert.equal(nextOccurrence(at("2026-12-25 09:00"), "weekdays", TZ, at("2026-12-25 09:00")), at("2026-12-28 09:00"));
  assert.equal(nextOccurrence(at("2026-12-20 09:00"), "daily", TZ, NOW), at("2026-12-21 09:00"));
  assert.equal(nextOccurrence(at("2026-12-20 09:00"), "weekly", TZ, NOW), at("2026-12-27 09:00"));
  assert.equal(nextOccurrence(at("2026-12-20 09:00"), "", TZ, NOW), null);
});

test("время в прошлом переносится вперёд", () => {
  assert.deepEqual(fixPast(at("2026-12-20 09:00"), false, "daily", TZ, NOW), { ms: at("2026-12-21 09:00"), shifted: true });
  assert.deepEqual(fixPast(at("2026-12-20 09:00"), false, "", TZ, NOW), { ms: at("2026-12-21 09:00"), shifted: true });
  assert.equal(fixPast(at("2026-12-20"), true, "", TZ, NOW).shifted, false);
  assert.equal(fixPast(at("2026-12-21 09:00"), false, "", TZ, NOW).shifted, false);
});

test("buildItem проверяет поля от модели", () => {
  const ev = buildItem({ op: "create", type: "event", title: "Зубной", start: "2026-12-21T15:00", travel_min: 40, duration_min: 0 }, 9, "", TZ, NOW);
  assert.ok(ev);
  assert.equal(ev.item.start, at("2026-12-21 15:00"));
  assert.equal(ev.item.travelMin, 40);
  assert.equal(ev.item.durationMin, null);
  const shop = buildItem({ op: "create", type: "shopping", title: "Молоко", start: "2026-12-20T14:00" }, 9, "", TZ, NOW);
  assert.equal(shop?.item.start, null, "у покупок нет времени");
  const weird = buildItem({ op: "create", type: "meeting", start: "2026-12-23T00:00", all_day: true }, 9, "сдать отчёт в среду", TZ, NOW);
  assert.equal(weird?.item.type, "task");
  assert.ok(weird?.item.title);
  assert.equal(weird?.item.allDay, true);
  const badRec = buildItem({ op: "create", title: "X", recurrence: "monthly" }, 9, "", TZ, NOW);
  assert.equal(badRec?.item.recurrence, "");
  assert.equal(cleanMinutes("40"), 40);
  assert.equal(cleanMinutes(-5), null);
  assert.equal(cleanMinutes(99999), null);
});

test("applyUpdate меняет только присланные поля", () => {
  const it = item({ type: "event", title: "Зубной", start: at("2026-12-21 15:00"), travelMin: 40 });
  const moved = applyUpdate(it, { op: "update", id: 1, start: "2026-12-24T15:00", title: null, travel_min: null }, TZ, NOW);
  assert.equal(moved.start, at("2026-12-24 15:00"));
  assert.equal(moved.title, "Зубной");
  assert.equal(moved.travelMin, 40);
  const rec = applyUpdate({ ...it, recurrence: "weekly" }, { op: "update", id: 1, recurrence: "none" }, TZ, NOW);
  assert.equal(rec.recurrence, "");
});

test("часовой пояс из команды /tz", () => {
  const cases: [string, number | null][] = [["+3", 180], ["3", 180], ["UTC+5", 300], ["-4", -240], ["+5:30", 330], ["мск", null], ["+20", null]];
  for (const [s, want] of cases) assert.equal(parseTZ(s), want, s);
});

test("«вечером» — сегодня в 19:00 или завтра утром", () => {
  assert.equal(snoozeEvening(NOW, TZ), at("2026-12-20 19:00"));
  assert.equal(snoozeEvening(at("2026-12-20 20:00"), TZ), at("2026-12-21 09:00"));
});

test("оформление карточки и расписания", () => {
  const card = itemCard(item({ type: "event", title: "Фсин", start: at("2026-12-23 14:00"), durationMin: 60, recurrence: "weekly" }), TZ, NOW);
  assert.equal(card, "📅 <b>Фсин</b>\n🗓 ср, 23 декабря · 14:00–15:00\n🔁 каждую неделю");
  const travel = itemCard(item({ type: "event", title: "Зубной", start: at("2026-12-21 15:00"), travelMin: 40 }), TZ, NOW);
  assert.equal(travel, "📅 <b>Зубной</b>\n🗓 завтра · 15:00\n🚶 выйти в 14:20 · дорога 40 мин");
  assert.equal(itemCard(item({ type: "shopping", title: "Молоко" }), TZ, NOW), "🛒 <b>Молоко</b> · <i>в покупки</i>");
  const lines = agendaLines([item({ type: "event", title: "Зубной", start: at("2026-12-21 15:00"), travelMin: 40 })], TZ, true);
  assert.equal(lines, "<b>Понедельник, 21 декабря</b>\n<code>15:00</code>  📅 Зубной · <i>выйти в 14:20</i>");
});

test("HTML экранируется, длинное обрезается", () => {
  assert.equal(esc("<b>x</b> & y"), "&lt;b&gt;x&lt;/b&gt; &amp; y");
  assert.equal(itemCard(item({ type: "idea", title: "<script>" }), TZ, NOW), "💡 <b>&lt;script&gt;</b> · <i>в идеи</i>");
  assert.equal(truncate("абвгд", 3), "абв…");
});

test("сообщение напоминания и кнопки", () => {
  const d: DueReminder = {
    id: 42, itemId: 1, chatId: 9, occAt: 0, fireAt: 0, kind: "leave", attempt: 0, tz: TZ,
    item: item({ type: "event", title: "Зубной", start: at("2026-12-21 15:00"), travelMin: 40 }),
  };
  const m = reminderMessage(d);
  assert.ok(m.text.startsWith("🚶 <b>Пора выходить!</b>"));
  assert.ok(m.text.includes("в 15:00"));
  assert.deepEqual(m.keyboard?.inline_keyboard.flat().map((b) => b.callback_data), ["d:42", "s10:42", "s60:42", "se:42"]);
  const last = reminderMessage({ ...d, kind: "nag", attempt: NAG_DELAYS_MIN.length });
  assert.ok(last.keyboard?.inline_keyboard.flat().some((b) => b.callback_data === "x:1"));
  assert.equal(reminderMessage({ ...d, kind: "prep" }).keyboard, undefined);
});

test("повтор «1-я, 2-я и 3-я среда месяца»", () => {
  const rec = "nth:3:1,2,3";
  // 23 декабря — 4-я среда, дальше 6, 13, 20 января, потом 3 февраля
  let t = at("2026-12-23 14:00");
  const got: string[] = [];
  for (let i = 0; i < 4; i++) {
    t = nextOccurrence(t, rec, TZ, t)!;
    got.push(new Date(t + TZ * 60_000).toISOString().slice(0, 10));
  }
  assert.deepEqual(got, ["2027-01-06", "2027-01-13", "2027-01-20", "2027-02-03"]);
  assert.equal(recurrenceText(rec), "по 1-м, 2-м и 3-м средам месяца");
  assert.equal(recurrenceText("nth:5:1"), "по 1-м пятницам месяца");
  // модель поставила неподходящую дату (4-я среда) — сдвигаем на ближайшую подходящую
  const built = buildItem({ op: "create", type: "event", title: "ФСИН", start: "2026-12-23T14:00", duration_min: 60, recurrence: rec }, 9, "", TZ, NOW);
  assert.equal(built?.item.start, at("2027-01-06 14:00"));
  assert.equal(built?.item.recurrence, rec);
  assert.equal(buildItem({ op: "create", title: "X", start: "2026-12-23T14:00", recurrence: "nth:9:1" }, 9, "", TZ, NOW)?.item.recurrence, "");
  // после срабатывания напоминания — следующий повтор
  assert.equal(nextOccurrence(at("2027-01-20 14:00"), rec, TZ, at("2027-01-20 14:00")), at("2027-02-03 14:00"));
});

test("ник для /add", async () => {
  const { parseUsername } = await import("../src/bot.ts");
  assert.equal(parseUsername("@Vladenysh"), "vladenysh");
  assert.equal(parseUsername("vladenysh"), "vladenysh");
  assert.equal(parseUsername("https://t.me/vladenysh"), "vladenysh");
  assert.equal(parseUsername("@abc"), null, "короче 5 символов");
  assert.equal(parseUsername("403211842"), null, "id, а не ник");
  assert.equal(parseUsername("@влад"), null);
  assert.equal(parseUsername(""), null);
});

test("личное и рабочее", () => {
  const work = buildItem({ op: "create", type: "event", title: "Созвон с командой", start: "2026-12-21T11:00", cal: "work" }, 9, "", TZ, NOW);
  assert.equal(work?.item.cal, "work");
  assert.equal(buildItem({ op: "create", title: "Купить хлеб", cal: "что-то" }, 9, "", TZ, NOW)?.item.cal, "personal");
  assert.equal(applyUpdate(item({ cal: "personal" }), { op: "update", id: 1, cal: "work" }, TZ, NOW).cal, "work");
  assert.equal(applyUpdate(item({ cal: "personal", source: "google" }), { op: "update", id: 1, cal: "work" }, TZ, NOW).cal, "personal");
  assert.equal(itemCard(item({ type: "event", title: "Созвон", cal: "work" }), TZ, NOW).split("\n")[0], "📅 <b>Созвон</b> · 💼 <i>работа</i>");
  assert.ok(agendaLines([item({ type: "event", title: "Созвон", start: at("2026-12-21 11:00"), cal: "work" })], TZ, false).endsWith("Созвон 💼"));
  assert.ok(buildPrompt(NOW, TZ, [item({ id: 3, title: "Созвон", cal: "work" })]).includes("3 | task | Созвон | без даты | - | work"));
});
