import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMultistatus, tags } from "../src/caldav.ts";
import { YANDEX_LINK, reconcile } from "../src/gsync.ts";
import { buildICS, fold, occurrences, parseICS, patchICS, toInstances, unfold } from "../src/ical.ts";
import { fromLocal } from "../src/time.ts";
import type { Item } from "../src/types.ts";
import { normalizeLogin, pickCalendar } from "../src/yacal.ts";

const TZ = 180;
const at = (s: string) => {
  const [d, t = "00:00"] = s.split(" ");
  const [y, mo, day] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  return fromLocal(y, mo, day, h, mi, TZ);
};
const NOW = at("2026-12-20 14:00");
const WIN: [number, number] = [at("2026-12-20 00:00"), at("2027-01-03 14:00")];
const cal = (...events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR"].join("\r\n");
const item = (over: Partial<Item>): Item => ({
  id: 7, chatId: 9, type: "event", title: "Дело", start: null, allDay: false, durationMin: null, travelMin: null,
  recurrence: "", status: "active", source: "bot", ...over,
});

test("разбор VEVENT: часовой пояс, перенос строк, напоминания внутри", () => {
  const ics = cal(
    "BEGIN:VEVENT",
    "UID:abc@yandex.ru",
    "DTSTART;TZID=Europe/Moscow:20261222T110000",
    "DTEND;TZID=Europe/Moscow:20261222T123000",
    "SUMMARY:Встреча с очень длинным названием\\, которое",
    "  переносится",
    "BEGIN:VALARM",
    "TRIGGER:-PT15M",
    "SUMMARY:не это",
    "END:VALARM",
    "END:VEVENT",
  );
  const [e] = parseICS(ics, TZ);
  assert.equal(e.uid, "abc@yandex.ru");
  assert.equal(e.summary, "Встреча с очень длинным названием, которое переносится");
  assert.equal(e.start?.ms, at("2026-12-22 11:00"));
  assert.equal(e.end?.ms, at("2026-12-22 12:30"));
  const [utc] = parseICS(cal("BEGIN:VEVENT", "UID:u", "DTSTART:20261222T080000Z", "DURATION:PT45M", "END:VEVENT"), TZ);
  assert.equal(utc.start?.ms, at("2026-12-22 11:00"));
  assert.equal(utc.durationMin, 45);
  const [nyc] = parseICS(cal("BEGIN:VEVENT", "UID:n", "DTSTART;TZID=America/New_York:20260701T090000", "END:VEVENT"), TZ);
  assert.equal(nyc.start?.ms, Date.UTC(2026, 6, 1, 13, 0), "летнее время в Нью-Йорке: UTC−4");
  const [day] = parseICS(cal("BEGIN:VEVENT", "UID:d", "DTSTART;VALUE=DATE:20261225", "DTEND;VALUE=DATE:20261226", "END:VEVENT"), TZ);
  assert.deepEqual(day.start, { date: "2026-12-25" });
});

test("повторы: по будням, N-й день месяца, COUNT, UNTIL, интервал", () => {
  const start = at("2026-12-01 09:00"); // вторник
  const days = (xs: number[]) => xs.map((t) => new Date(t + TZ * 60_000).toISOString().slice(0, 10));
  assert.deepEqual(days(occurrences(start, "FREQ=WEEKLY;BYDAY=MO,WE,FR", TZ, WIN[0], at("2026-12-28 00:00"))), ["2026-12-21", "2026-12-23", "2026-12-25"]);
  assert.deepEqual(days(occurrences(start, "FREQ=MONTHLY;BYDAY=1WE,3WE", TZ, at("2026-12-01"), at("2027-02-01"))), ["2026-12-02", "2026-12-16", "2027-01-06", "2027-01-20"]);
  assert.deepEqual(days(occurrences(start, "FREQ=MONTHLY;BYDAY=-1FR", TZ, at("2026-12-01"), at("2027-02-01"))), ["2026-12-25", "2027-01-29"]);
  assert.deepEqual(days(occurrences(start, "FREQ=DAILY;COUNT=3", TZ, at("2026-12-01"), at("2027-02-01"))), ["2026-12-01", "2026-12-02", "2026-12-03"]);
  assert.deepEqual(days(occurrences(start, "FREQ=DAILY;UNTIL=20261203T235959Z", TZ, at("2026-12-01"), at("2027-02-01"))), ["2026-12-01", "2026-12-02", "2026-12-03"]);
  assert.deepEqual(days(occurrences(start, "FREQ=WEEKLY;INTERVAL=2", TZ, at("2026-12-01"), at("2027-01-01"))), ["2026-12-01", "2026-12-15", "2026-12-29"]);
  assert.deepEqual(days(occurrences(at("2020-03-15 10:00"), "FREQ=YEARLY", TZ, at("2026-01-01"), at("2027-12-31"))), ["2026-03-15", "2027-03-15"]);
  // старая серия без конца — считается быстро и правильно
  assert.deepEqual(days(occurrences(at("2015-01-05 09:00"), "FREQ=WEEKLY", TZ, WIN[0], WIN[1])), ["2026-12-21", "2026-12-28"]);
});

test("экземпляры серии: исключения и изменённый экземпляр", () => {
  const ics = cal(
    "BEGIN:VEVENT", "UID:s", "DTSTART:20261221T060000Z", "DTEND:20261221T063000Z", "RRULE:FREQ=DAILY;COUNT=4",
    "EXDATE:20261222T060000Z", "SUMMARY:Зарядка", "END:VEVENT",
    "BEGIN:VEVENT", "UID:s", "RECURRENCE-ID:20261223T060000Z", "DTSTART:20261223T070000Z", "DTEND:20261223T073000Z", "SUMMARY:Зарядка позже", "END:VEVENT",
  );
  const inst = toInstances(parseICS(ics, TZ), TZ, ...WIN);
  assert.deepEqual(inst.map((e) => [e.id, e.summary, e.start?.dateTime]), [
    [`s|${Date.UTC(2026, 11, 21, 6)}`, "Зарядка", "2026-12-21T06:00:00.000Z"],
    [`s|${Date.UTC(2026, 11, 24, 6)}`, "Зарядка", "2026-12-24T06:00:00.000Z"],
    [`s|${Date.UTC(2026, 11, 23, 6)}`, "Зарядка позже", "2026-12-23T07:00:00.000Z"],
  ]);
  assert.ok(inst.every((e) => e.recurringEventId === "s"));
  // сервер сам развернул повторы (expand): приходят только экземпляры с RECURRENCE-ID
  const expanded = cal("BEGIN:VEVENT", "UID:x", "RECURRENCE-ID:20261221T060000Z", "DTSTART:20261221T060000Z", "SUMMARY:Йога", "END:VEVENT");
  assert.deepEqual(toInstances(parseICS(expanded, TZ), TZ, ...WIN).map((e) => [e.id, e.recurringEventId]), [[`x|${Date.UTC(2026, 11, 21, 6)}`, "x"]]);
});

test("сборка события и правка чужого, не теряя место и участников", () => {
  const ics = buildICS(item({ title: "Зубной; к 15", start: at("2026-12-21 15:00"), durationMin: 60, recurrence: "weekly" }), "adhd-7-x", TZ, NOW);
  assert.match(ics, /\r\nDTSTART:20261221T120000Z\r\nDTEND:20261221T130000Z\r\n/);
  assert.match(ics, /SUMMARY:Зубной\\; к 15/);
  assert.match(ics, /RRULE:FREQ=WEEKLY/);
  assert.match(ics, /X-ADHD-ITEM:7/);
  const [back] = parseICS(ics, TZ);
  assert.equal(back.summary, "Зубной; к 15");
  assert.equal(back.adhdItem, "7");

  const foreign = cal(
    "BEGIN:VEVENT", "UID:f", "DTSTART;TZID=Europe/Moscow:20261222T110000", "DURATION:PT1H", "SUMMARY:Старое", "LOCATION:Офис",
    "ATTENDEE;CN=Аня:mailto:anya@example.com", "BEGIN:VALARM", "TRIGGER:-PT15M", "DURATION:PT5M", "END:VALARM", "END:VEVENT",
  );
  const patched = patchICS(foreign, item({ title: "Новое", start: at("2026-12-23 12:00"), durationMin: 30 }), TZ, NOW);
  const [p] = parseICS(patched, TZ);
  assert.equal(p.summary, "Новое");
  assert.equal(p.start?.ms, at("2026-12-23 12:00"));
  assert.equal(p.end?.ms, at("2026-12-23 12:30"));
  assert.match(patched, /LOCATION:Офис/);
  assert.match(patched, /ATTENDEE;CN=Аня/);
  assert.match(patched, /BEGIN:VALARM\r\nTRIGGER:-PT15M\r\nDURATION:PT5M\r\nEND:VALARM/, "напоминание внутри не тронуто");
  assert.equal((patched.match(/^DURATION/gm) ?? []).length, 1, "DURATION самого события убран");
});

test("длинные строки переносятся по 75 байт", () => {
  const long = "SUMMARY:" + "очень ".repeat(30);
  const folded = fold(long);
  assert.ok(folded.split("\r\n").every((l) => new TextEncoder().encode(l).length <= 75));
  assert.equal(unfold(folded).join(""), long);
});

test("ответ CalDAV-сервера (multistatus) с разными префиксами", () => {
  const xml = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
<D:response><D:href>/calendars/me%40yandex.ru/events-123/a.ics</D:href><D:propstat><D:prop><D:getetag>"e1"</D:getetag>
<C:calendar-data>BEGIN:VCALENDAR&#13;
BEGIN:VEVENT&#13;
UID:a&#13;
SUMMARY:Tom &amp; Jerry&#13;
END:VEVENT&#13;
END:VCALENDAR</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
<D:propstat><D:prop><D:displayname/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>
<response xmlns="DAV:"><href>/calendars/me%40yandex.ru/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
</D:multistatus>`;
  const rs = parseMultistatus(xml);
  assert.equal(rs.length, 2);
  assert.equal(rs[0].href, "/calendars/me%40yandex.ru/events-123/a.ics");
  assert.equal(tags(rs[0].props, "getetag")[0], '"e1"');
  assert.equal(tags(rs[0].props, "displayname").length, 0, "свойство с 404 отброшено");
  assert.equal(parseICS(tags(rs[0].props, "calendar-data")[0].replace(/&#13;/g, "\r").replace(/&amp;/g, "&"), TZ)[0].summary, "Tom & Jerry");
  assert.equal(tags(rs[1].props, "collection").length, 1, "пустой тег без префикса");
});

test("сверка с Яндексом использует свои поля связи", () => {
  const local = [item({ id: 1, yId: "a", start: at("2026-12-22 11:00"), durationMin: 60, title: "Встреча", gId: "other" })];
  const ev = { id: "a", summary: "Встреча", start: { dateTime: "2026-12-22T09:00:00.000Z" }, end: { dateTime: "2026-12-22T10:00:00.000Z" } };
  const plan = reconcile(local, [ev], TZ, ...WIN, YANDEX_LINK);
  assert.deepEqual([plan.create.length, plan.update.length, plan.check.length], [0, 1, 0]);
  assert.equal(plan.update[0].start, at("2026-12-22 12:00"));
});

test("логин и выбор календаря", () => {
  assert.equal(normalizeLogin(" Vlad.Ivanov "), "vlad.ivanov@yandex.ru");
  assert.equal(normalizeLogin("me@ya.ru"), "me@ya.ru");
  assert.equal(pickCalendar([{ url: "https://x/todos-1/", name: "Дела" }, { url: "https://x/events-5/", name: "Мои события" }])?.name, "Мои события");
  assert.equal(pickCalendar([]), null);
});

test("iCloud: календари на другом сервере, логин Apple ID, рабочий календарь по названию", async () => {
  const { ICLOUD, pickCalendar } = await import("../src/yacal.ts");
  const { CalDav } = await import("../src/caldav.ts");
  assert.equal(ICLOUD.normalizeLogin(" Me@iCloud.com "), "me@icloud.com");
  assert.equal(ICLOUD.normalizeLogin("me"), "me@icloud.com");
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push(`${init.method} ${url} ${(init.headers as Record<string, string>).Authorization ? "auth" : "noauth"}`);
    const ms = (body: string) => new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`, { status: 207 });
    const prop = (href: string, p: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${p}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
    if (url === "https://caldav.icloud.com/") return new Response("", { status: 301, headers: { Location: "https://caldav.icloud.com/root/" } });
    if (url === "https://caldav.icloud.com/root/") return ms(prop("/", "<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>"));
    if (url === "https://caldav.icloud.com/123/principal/") return ms(prop("/123/principal/", "<c:calendar-home-set><d:href>https://p42-caldav.icloud.com:443/123/calendars/</d:href></c:calendar-home-set>"));
    if (url === "https://p42-caldav.icloud.com/123/calendars/")
      return ms(
        prop("/123/calendars/home/", "<d:displayname>Дом</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype>") +
          prop("/123/calendars/work/", "<d:displayname>Работа</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype>") +
          prop("/123/calendars/tasks/", `<d:displayname>Напоминания</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>`),
      );
    return new Response("", { status: 404 });
  }) as typeof fetch;
  try {
    const cals = await new CalDav("https://caldav.icloud.com", "me@icloud.com", "abcd-efgh-ijkl-mnop").calendars();
    assert.deepEqual(cals.map((c) => c.url), ["https://p42-caldav.icloud.com/123/calendars/home/", "https://p42-caldav.icloud.com/123/calendars/work/"]);
    assert.ok(seen.every((l) => l.endsWith(" auth")), "пароль идёт и после редиректа, и на другой сервер");
    assert.equal(pickCalendar(cals, "personal")?.name, "Дом");
    assert.equal(pickCalendar(cals, "work")?.name, "Работа");
  } finally {
    globalThis.fetch = realFetch;
  }
});
