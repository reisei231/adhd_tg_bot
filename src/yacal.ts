// Синхронизация с календарями по CalDAV (логин + пароль приложения): Яндекс и iCloud (календарь iPhone).

import { CalDav, CalDavError, type CalendarInfo } from "./caldav.ts";
import type { GEvent, Vault } from "./gapi.ts";
import { YANDEX_LINK, applyRemote, differs, fromGoogleEvent, itemFromRemote, pullWindow, reconcile } from "./gsync.ts";
import { buildICS, newUid, parseICS, patchICS, toInstances } from "./ical.ts";
import { planReminders } from "./remind.ts";
import type { DavP, Store } from "./store.ts";
import { DAY } from "./time.ts";
import { targetKind, writable } from "./google.ts";
import type { CalKind, Item, NewReminder, YandexAccount } from "./types.ts";

const MAX_CHECKS = 3;
const FAR = 400 * DAY;

/** Чем различаются CalDAV-календари. */
export interface DavProvider {
  p: DavP; // префикс колонок в items
  source: "yandex" | "icloud";
  name: string; // «Яндекс Календарь»
  short: string; // «Яндекс»
  cmd: string; // команда в боте
  base: string; // CalDAV-сервер по умолчанию
  passwordsUrl: string; // где создают пароль приложения
  normalizeLogin: (s: string) => string;
}

/** Логин Яндекса: «name» → «name@yandex.ru». */
export function normalizeLogin(s: string): string {
  const t = s.trim().toLowerCase();
  return t.includes("@") ? t : `${t}@yandex.ru`;
}

export const YANDEX: DavProvider = {
  p: "y",
  source: "yandex",
  name: "Яндекс Календарь",
  short: "Яндекс",
  cmd: "/yandex",
  base: "https://caldav.yandex.ru",
  passwordsUrl: "https://id.yandex.ru/security/app-passwords",
  normalizeLogin,
};

export const ICLOUD: DavProvider = {
  p: "i",
  source: "icloud",
  name: "Календарь iPhone (iCloud)",
  short: "iCloud",
  cmd: "/icloud",
  base: "https://caldav.icloud.com",
  passwordsUrl: "https://account.apple.com/account/manage",
  normalizeLogin: (s) => {
    const t = s.trim().toLowerCase();
    return t.includes("@") ? t : `${t}@icloud.com`;
  },
};

/** Пароль больше не подходит (отозвали или сменили) — аккаунт удалён. */
export class YandexRevoked extends Error {
  chatId: number;
  kind: CalKind;
  provider: DavProvider;

  constructor(chatId: number, kind: CalKind, provider: DavProvider = YANDEX) {
    super(`${provider.source} access revoked for ${chatId} (${kind})`);
    this.chatId = chatId;
    this.kind = kind;
    this.provider = provider;
  }
}

export interface YandexPull {
  created: number;
  updated: number;
  removed: number;
}

export type YandexConnect =
  | { ok: true; calName: string; pulled: YandexPull; pushed: number }
  | { ok: false; reason: "auth" | "nocal" | "network" };

const isAuth = (e: unknown) => e instanceof CalDavError && (e.status === 401 || e.status === 403);
const isClientError = (e: unknown) => e instanceof CalDavError && e.status >= 400 && e.status < 500 && e.status !== 429;

/** Основной календарь: не «праздники» и не чужие подписки — первый, где можно хранить события.
 *  Для рабочего сначала ищем календарь с «работа» / «work» в названии. */
export function pickCalendar(cals: CalendarInfo[], kind: CalKind = "personal"): CalendarInfo | null {
  if (kind === "work") {
    const w = cals.find((c) => /работ|work/i.test(c.name));
    if (w) return w;
  }
  return cals.find((c) => /events-|\/home\/?$/.test(c.url)) ?? cals[0] ?? null;
}

/** Поля y* записи — общие для кода ниже: для iCloud в них подставляются поля i*. */
function view(it: Item, pv: DavProvider): Item {
  if (pv.p === "y") return it;
  return {
    ...it,
    source: it.source === pv.source ? "yandex" : it.source === "yandex" ? "other" : it.source,
    yId: it.iId,
    yHref: it.iHref,
    yState: it.iState,
    yCal: it.iCal,
  };
}

/** Обратно: новая запись из календаря с полями i* для iCloud. */
function unview(it: Item, pv: DavProvider): Item {
  if (pv.p === "y") return it;
  return { ...it, source: pv.source, iId: it.yId, iHref: it.yHref, iState: it.yState, iCal: it.yCal, yId: null, yHref: null, yState: null, yCal: null };
}

export class YandexSync {
  base: string;
  vault: Vault;
  store: Store;
  now: () => number;
  pv: DavProvider;

  constructor(base: string, vault: Vault, store: Store, now: () => number, pv: DavProvider = YANDEX) {
    this.pv = pv;
    this.base = base || pv.base;
    this.vault = vault;
    this.store = store;
    this.now = now;
  }

  private async dav(acc: YandexAccount): Promise<CalDav> {
    return new CalDav(this.base, acc.login, await this.vault.decrypt(acc.password));
  }

  /** Ошибка входа во время синхронизации — пароль отозвали: отключаем аккаунт. */
  private async guard<T>(acc: YandexAccount, f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (isAuth(e)) {
        await this.store.removeDav(this.pv.p, acc.chatId, acc.kind);
        throw new YandexRevoked(acc.chatId, acc.kind, this.pv);
      }
      throw e;
    }
  }

  async connect(chatId: number, kind: CalKind, rawLogin: string, password: string): Promise<YandexConnect> {
    const login = this.pv.normalizeLogin(rawLogin);
    const pass = password.replace(/\s+/g, "");
    let cal: CalendarInfo | null;
    try {
      cal = pickCalendar(await new CalDav(this.base, login, pass).calendars(), kind);
    } catch (e) {
      if (!isAuth(e)) console.error(`${this.pv.source} connect:`, e);
      return { ok: false, reason: isAuth(e) ? "auth" : "network" };
    }
    if (!cal) return { ok: false, reason: "nocal" };
    const now = this.now();
    const acc: YandexAccount = { chatId, kind, login, password: await this.vault.encrypt(pass), calUrl: cal.url, calName: cal.name, lastSync: now };
    await this.store.saveDav(this.pv.p, acc, now);
    const pulled = await this.pull(acc);
    if (writable(kind)) await this.store.markFuturePush(chatId, now, this.pv.p, kind);
    const pushed = await this.pushPending(chatId, 15);
    return { ok: true, calName: cal.name, pulled, pushed };
  }

  async disconnect(chatId: number, kind: CalKind): Promise<void> {
    await this.store.removeDav(this.pv.p, chatId, kind);
  }

  // ---------- бот → Яндекс ----------

  async pushPending(chatId: number | null, limit: number): Promise<number> {
    const items = (await this.store.pendingPush(chatId, limit, this.pv.p)).map((it) => ({ ...view(it, this.pv), tz: it.tz }));
    const cache = new Map<string, { acc: YandexAccount; dav: CalDav } | null>();
    const account = async (chat: number, kind: CalKind) => {
      const key = `${chat}:${kind}`;
      if (!cache.has(key)) {
        const acc = await this.store.davAccount(this.pv.p, chat, kind);
        cache.set(key, acc ? { acc, dav: await this.dav(acc) } : null);
      }
      return cache.get(key) ?? null;
    };
    let done = 0;
    for (const it of items) {
      const linked = it.yId ? (it.yCal ?? "personal") : null;
      const kind = targetKind(it, linked);
      try {
        // Запись перенесли между личным и рабочим: убираем событие из старого календаря.
        if (linked && linked !== kind) {
          const old = writable(linked) ? await account(it.chatId, linked) : null;
          if (old && it.yHref) await this.guard(old.acc, () => old.dav.delete(it.yHref!));
          it.yId = null;
          it.yHref = null;
          await this.store.setDavLink(this.pv.p, it.id, null, null, "push", null);
        }
        const a = writable(kind) ? await account(it.chatId, kind) : null;
        if (!a) {
          await this.store.setDavLink(this.pv.p, it.id, it.yId ?? null, it.yHref ?? null, null, linked);
          continue;
        }
        await this.guard(a.acc, () => this.pushItem(it, a.acc, a.dav));
        done++;
      } catch (e) {
        if (e instanceof YandexRevoked) {
          cache.set(`${e.chatId}:${e.kind}`, null);
          continue;
        }
        console.error(`${this.pv.source} push item ${it.id}:`, e);
        if (isClientError(e)) await this.store.setDavLink(this.pv.p, it.id, it.yId ?? null, it.yHref ?? null, null, it.yCal ?? null);
      }
    }
    return done;
  }

  private async pushItem(it: Item & { tz: number }, acc: YandexAccount, dav: CalDav): Promise<void> {
    const now = this.now();
    const instance = (it.yId ?? "").includes("|"); // экземпляр серии из Яндекса — правим только в боте
    const wanted = it.status === "active" && it.start !== null && (it.type === "event" || it.type === "task");
    if (!wanted) {
      if (it.yHref && !instance && it.status !== "done") await dav.delete(it.yHref);
      const keep = it.status !== "active";
      await this.store.setDavLink(this.pv.p, it.id, keep ? (it.yId ?? null) : null, keep ? (it.yHref ?? null) : null, null, acc.kind);
      return;
    }
    if (instance) {
      await this.store.setDavLink(this.pv.p, it.id, it.yId ?? null, it.yHref ?? null, null, acc.kind);
      return;
    }
    if (it.yHref && it.source === "yandex") {
      // Чужое событие: меняем только название и время, остальное (место, участники) оставляем.
      const cur = await dav.get(it.yHref);
      if (cur) await dav.put(it.yHref, patchICS(cur.data, it, it.tz, now), { etag: cur.etag || undefined });
      await this.store.setDavLink(this.pv.p, it.id, it.yId ?? null, it.yHref, null, acc.kind);
      return;
    }
    if (it.yHref && it.yId) {
      await dav.put(it.yHref, buildICS(it, it.yId, it.tz, now));
      await this.store.setDavLink(this.pv.p, it.id, it.yId, it.yHref, null, acc.kind);
      return;
    }
    const uid = newUid(it.id);
    const href = `${acc.calUrl.replace(/\/?$/, "/")}${encodeURIComponent(uid)}.ics`;
    await dav.put(href, buildICS(it, uid, it.tz, now), { create: true });
    await this.store.setDavLink(this.pv.p, it.id, uid, href, null, acc.kind);
  }

  // ---------- Яндекс → бот ----------

  async pull(acc: YandexAccount): Promise<YandexPull> {
    return this.guard(acc, () => this.pullInner(acc));
  }

  private async pullInner(acc: YandexAccount): Promise<YandexPull> {
    const now = this.now();
    const tz = (await this.store.user(acc.chatId))?.tz ?? 180;
    const [winStart, winEnd] = pullWindow(now, tz);
    const dav = await this.dav(acc);
    const resources = await dav.events(acc.calUrl, winStart, winEnd);

    const events: GEvent[] = [];
    const hrefOf = new Map<string, string>();
    for (const r of resources) {
      for (const ev of toInstances(parseICS(r.data, tz), tz, winStart, winEnd)) {
        events.push(ev);
        hrefOf.set(ev.id, r.href);
      }
    }

    const local = (await this.store.linkedItems(acc.chatId, winStart - DAY, this.pv.p, acc.kind)).map((it) => view(it, this.pv));
    const plan = reconcile(local, events, tz, winStart, winEnd, YANDEX_LINK);
    for (const l of plan.link) await this.store.linkIfMissing(acc.chatId, l.itemId, l.gId, this.pv.p, acc.kind);

    const remove: Item[] = [...plan.remove];
    const update: Item[] = [...plan.update];
    for (const it of plan.check.slice(0, MAX_CHECKS)) {
      if (!it.yHref || (it.yId ?? "").includes("|")) {
        if ((it.yId ?? "").includes("|")) remove.push(it); // экземпляр серии пропал из окна — его удалили
        continue;
      }
      const cur = await dav.get(it.yHref);
      if (!cur) {
        remove.push(it);
        continue;
      }
      if (it.recurrence) continue;
      const ev = toInstances(parseICS(cur.data, tz), tz, now - FAR, now + FAR).find((e) => e.id === it.yId);
      const r = ev ? fromGoogleEvent(ev, tz) : null;
      if (!r) remove.push(it);
      else if (differs(it, r)) update.push(applyRemote(it, r));
    }

    const created = await this.store.createItems(
      plan.create.map((c) => unview({ ...itemFromRemote(acc.chatId, c.gId, c.remote, "yandex", acc.kind), yHref: hrefOf.get(c.gId) ?? null }, this.pv)),
      now,
    );
    const removed = remove.map((it) => ({ ...it, status: "deleted" }));
    await this.store.updateItems([...update, ...removed]);
    await this.store.cancelMany([...update, ...removed].map((it) => it.id));
    const reminders: NewReminder[] = [];
    for (const it of [...created, ...update]) reminders.push(...planReminders(it, tz, now));
    await this.store.addReminders(reminders);
    await this.store.touchDav(this.pv.p, acc.chatId, acc.kind, now);
    return { created: created.length, updated: update.length, removed: removed.length };
  }
}
