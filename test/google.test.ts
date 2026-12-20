import assert from "node:assert/strict";
import { test } from "node:test";
import { Vault, emailFromIdToken, hasCalendarScope, type GEvent } from "../src/gapi.ts";
import { fromGoogleEvent, reconcile, rrule, shouldImport, toGoogleEvent, zoneOffset } from "../src/gsync.ts";
import { fromLocal } from "../src/time.ts";
import type { Item } from "../src/types.ts";

const TZ = 180;
const at = (s: string) => {
  const [d, t = "00:00"] = s.split(" ");
  const [y, mo, day] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  return fromLocal(y, mo, day, h, mi, TZ);
};
const NOW = at("2026-12-20 14:00");
const WIN: [number, number] = [at("2026-12-20 00:00"), at("2027-01-03 14:00")];

const item = (over: Partial<Item>): Item => ({
  id: 1, chatId: 9, type: "event", title: "Дело", start: null, allDay: false, durationMin: null, travelMin: null,
  recurrence: "", status: "active", source: "bot", gId: null, gState: null, ...over,
});
const ev = (over: Partial<GEvent>): GEvent => ({
  id: "g1", status: "confirmed", summary: "Встреча", start: { dateTime: "2026-12-22T11:00:00+03:00" }, end: { dateTime: "2026-12-22T12:00:00+03:00" }, ...over,
});

test("повторы бота → RRULE", () => {
  assert.equal(rrule("daily"), "RRULE:FREQ=DAILY");
  assert.equal(rrule("weekdays"), "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
  assert.equal(rrule("nth:3:1,2,3"), "RRULE:FREQ=MONTHLY;BYDAY=1WE,2WE,3WE");
  assert.equal(rrule(""), null);
});

test("запись бота → событие Google", () => {
  const timed = toGoogleEvent(item({ title: "Зубной", start: at("2026-12-21 15:00"), durationMin: 60, recurrence: "weekly" }), TZ, "Europe/Moscow", true);
  assert.deepEqual(timed, {
    summary: "Зубной",
    start: { dateTime: "2026-12-21T12:00:00.000Z", timeZone: "Europe/Moscow" },
    end: { dateTime: "2026-12-21T13:00:00.000Z", timeZone: "Europe/Moscow" },
    recurrence: ["RRULE:FREQ=WEEKLY"],
  });
  const allDay = toGoogleEvent(item({ start: at("2026-12-23"), allDay: true }), TZ, "", true);
  assert.deepEqual(allDay.start, { date: "2026-12-23" });
  assert.deepEqual(allDay.end, { date: "2026-12-24" });
  assert.deepEqual(allDay.recurrence, [], "пустой список — чтобы снять повтор при правке");
  const fromGoogle = toGoogleEvent(item({ start: at("2026-12-21 15:00") }), TZ, "", false);
  assert.equal("recurrence" in fromGoogle, false, "экземпляр серии из Google — повтор не трогаем");
  assert.equal((fromGoogle.end as { dateTime: string }).dateTime, "2026-12-21T12:30:00.000Z", "по умолчанию 30 минут");
});

test("событие Google → запись", () => {
  assert.deepEqual(fromGoogleEvent(ev({}), TZ), { title: "Встреча", start: at("2026-12-22 11:00"), allDay: false, durationMin: 60 });
  assert.deepEqual(fromGoogleEvent(ev({ start: { date: "2026-12-25" }, end: { date: "2026-12-26" }, summary: undefined }), TZ), {
    title: "Без названия", start: at("2026-12-25"), allDay: true, durationMin: null,
  });
  assert.equal(shouldImport(ev({ eventType: "outOfOffice" })), false);
  assert.equal(shouldImport(ev({ eventType: "workingLocation" })), false);
  assert.equal(shouldImport(ev({ attendees: [{ self: true, responseStatus: "declined" }] })), false);
  assert.equal(shouldImport(ev({ attendees: [{ self: true, responseStatus: "accepted" }] })), true);
  assert.equal(fromGoogleEvent(ev({ status: "cancelled" }), TZ), null);
});

test("сверка: новые, изменённые, связанные и пропавшие события", () => {
  const local = [
    item({ id: 1, gId: "same", start: at("2026-12-22 11:00"), durationMin: 60, title: "Встреча" }),
    item({ id: 2, gId: "moved", start: at("2026-12-23 10:00"), title: "Созвон" }),
    item({ id: 3, gId: "gone", start: at("2026-12-24 10:00") }),
    item({ id: 4, gId: "series", start: at("2026-12-21 09:00"), recurrence: "daily", title: "Таблетки" }),
    item({ id: 5, gId: "edited", start: at("2026-12-26 10:00"), gState: "push" }),
    item({ id: 6, gId: "old", start: at("2026-12-26 10:00"), status: "deleted" }),
    item({ id: 7, gId: "nodur", start: at("2026-12-27 10:00"), title: "Встреча" }),
  ];
  const events = [
    ev({ id: "same" }),
    ev({ id: "moved", summary: "Созвон", start: { dateTime: "2026-12-23T12:00:00+03:00" }, end: { dateTime: "2026-12-23T12:30:00+03:00" } }),
    ev({ id: "series_20261222T060000Z", recurringEventId: "series", summary: "Таблетки" }),
    ev({ id: "edited", summary: "Изменено в Google" }),
    ev({ id: "old" }),
    ev({ id: "nodur", start: { dateTime: "2026-12-27T10:00:00+03:00" }, end: { dateTime: "2026-12-27T10:30:00+03:00" } }),
    ev({ id: "fresh", summary: "Новая встреча" }),
    ev({ id: "mine", extendedProperties: { private: { adhdItem: "42" } } }),
    ev({ id: "ooo", eventType: "outOfOffice" }),
  ];
  const plan = reconcile(local, events, TZ, ...WIN);
  assert.deepEqual(plan.create.map((c) => c.gId), ["fresh"]);
  assert.deepEqual(plan.update.map((u) => [u.id, u.start]), [[2, at("2026-12-23 12:00")]]);
  assert.deepEqual(plan.link, [{ itemId: 42, gId: "mine" }]);
  assert.deepEqual(plan.check.map((c) => c.id), [3], "серия с экземпляром в окне и правка из бота не проверяются");
  assert.deepEqual(plan.remove, []);
});

test("сверка: отказ от встречи убирает её из бота", () => {
  const local = [item({ id: 1, gId: "m", start: at("2026-12-22 11:00"), durationMin: 60, title: "Встреча" })];
  const plan = reconcile(local, [ev({ id: "m", attendees: [{ self: true, responseStatus: "declined" }] })], TZ, ...WIN);
  assert.deepEqual(plan.remove.map((r) => r.id), [1]);
});

test("токены шифруются, state подписан и с ограниченным сроком", async () => {
  const v = await Vault.create("test-secret-0123456789");
  const sealed = await v.encrypt("1//refresh-token");
  assert.notEqual(sealed, "1//refresh-token");
  assert.equal(await v.decrypt(sealed), "1//refresh-token");
  const other = await Vault.create("another-secret");
  await assert.rejects(other.decrypt(sealed));

  const state = await v.signState(403211842, NOW + 60_000);
  assert.equal(await v.verifyState(state, NOW), 403211842);
  assert.equal(await v.verifyState(state, NOW + 120_000), null, "просрочен");
  assert.equal(await v.verifyState(state.replace("403211842", "403211843"), NOW), null, "подделан chat id");
  assert.equal(await other.verifyState(state, NOW), null);
  assert.equal(await v.verifyState("мусор", NOW), null);
});

test("разное: scope, email, часовой пояс календаря", () => {
  assert.equal(hasCalendarScope("openid https://www.googleapis.com/auth/calendar.events email"), true);
  assert.equal(hasCalendarScope("openid email"), false);
  const payload = Buffer.from(JSON.stringify({ email: "me@example.com" })).toString("base64url");
  assert.equal(emailFromIdToken(`x.${payload}.y`), "me@example.com");
  assert.equal(emailFromIdToken(undefined), "");
  assert.equal(zoneOffset("Europe/Moscow", NOW), 180);
  assert.equal(zoneOffset("Asia/Kolkata", NOW), 330);
  assert.equal(zoneOffset("UTC", NOW), 0);
  assert.equal(zoneOffset("Нет/Такого", NOW), null);
});

test("личный и рабочий: state несёт вид календаря, куда класть запись", async () => {
  const { targetKind } = await import("../src/google.ts");
  const v = await Vault.create("test-secret-0123456789");
  const st = await v.signState(42, NOW + 60_000, "work");
  assert.deepEqual(await v.readState(st, NOW), { chatId: 42, extra: "work" });
  assert.equal(await v.readState(st.replace(".work.", ".personal."), NOW), null, "вид подделать нельзя");
  assert.deepEqual(await v.readState(await v.signState(42, NOW + 60_000), NOW), { chatId: 42, extra: "" });
  assert.equal(targetKind(item({ cal: "work" }), null), "work");
  assert.equal(targetKind(item({ cal: "work" }), "personal"), "work", "запись бота переезжает");
  assert.equal(targetKind(item({ cal: "work", source: "google" }), "personal"), "personal", "импортированная остаётся на месте");
  assert.equal(targetKind(item({}), null), "personal");
});
