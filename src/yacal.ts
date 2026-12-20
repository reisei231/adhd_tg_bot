// Синхронизация с Яндекс Календарём по CalDAV (логин + пароль приложения).

import { CalDav, CalDavError, type CalendarInfo } from "./caldav.ts";
import type { GEvent, Vault } from "./gapi.ts";
import { YANDEX_LINK, applyRemote, differs, fromGoogleEvent, itemFromRemote, pullWindow, reconcile } from "./gsync.ts";
import { buildICS, newUid, parseICS, patchICS, toInstances } from "./ical.ts";
import { planReminders } from "./remind.ts";
import type { Store } from "./store.ts";
import { DAY } from "./time.ts";
import { targetKind, writable } from "./google.ts";
import type { CalKind, Item, NewReminder, YandexAccount } from "./types.ts";

const MAX_CHECKS = 3;
const FAR = 400 * DAY;

/** Пароль больше не подходит (отозвали или сменили) — аккаунт удалён. */
export class YandexRevoked extends Error {
  chatId: number;
  kind: CalKind;

  constructor(chatId: number, kind: CalKind) {
    super(`yandex access revoked for ${chatId} (${kind})`);
    this.chatId = chatId;
    this.kind = kind;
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

/** Логин Яндекса: «name» → «name@yandex.ru». */
export function normalizeLogin(s: string): string {
  const t = s.trim().toLowerCase();
  return t.includes("@") ? t : `${t}@yandex.ru`;
}

/** Основной календарь: не «праздники» и не чужие подписки — первый, где можно хранить события. */
export function pickCalendar(cals: CalendarInfo[]): CalendarInfo | null {
  return cals.find((c) => /events-/.test(c.url)) ?? cals[0] ?? null;
}

export class YandexSync {
  base: string;
  vault: Vault;
  store: Store;
  now: () => number;

  constructor(base: string, vault: Vault, store: Store, now: () => number) {
    this.base = base;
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
        await this.store.removeYandex(acc.chatId, acc.kind);
        throw new YandexRevoked(acc.chatId, acc.kind);
      }
      throw e;
    }
  }

  async connect(chatId: number, kind: CalKind, rawLogin: string, password: string): Promise<YandexConnect> {
    const login = normalizeLogin(rawLogin);
    const pass = password.replace(/\s+/g, "");
    let cal: CalendarInfo | null;
    try {
      cal = pickCalendar(await new CalDav(this.base, login, pass).calendars());
    } catch (e) {
      if (!isAuth(e)) console.error("yandex connect:", e);
      return { ok: false, reason: isAuth(e) ? "auth" : "network" };
    }
    if (!cal) return { ok: false, reason: "nocal" };
    const now = this.now();
    const acc: YandexAccount = { chatId, kind, login, password: await this.vault.encrypt(pass), calUrl: cal.url, calName: cal.name, lastSync: now };
    await this.store.saveYandex(acc, now);
    const pulled = await this.pull(acc);
    if (writable(kind)) await this.store.markFuturePush(chatId, now, "y", kind);
    const pushed = await this.pushPending(chatId, 15);
    return { ok: true, calName: cal.name, pulled, pushed };
  }

  async disconnect(chatId: number, kind: CalKind): Promise<void> {
    await this.store.removeYandex(chatId, kind);
  }

  // ---------- бот → Яндекс ----------

  async pushPending(chatId: number | null, limit: number): Promise<number> {
    const items = await this.store.pendingPush(chatId, limit, "y");
    const cache = new Map<string, { acc: YandexAccount; dav: CalDav } | null>();
    const account = async (chat: number, kind: CalKind) => {
      const key = `${chat}:${kind}`;
      if (!cache.has(key)) {
        const acc = await this.store.yandexAccount(chat, kind);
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
          await this.store.setYandexLink(it.id, null, null, "push", null);
        }
        const a = writable(kind) ? await account(it.chatId, kind) : null;
        if (!a) {
          await this.store.setYandexLink(it.id, it.yId ?? null, it.yHref ?? null, null, linked);
          continue;
        }
        await this.guard(a.acc, () => this.pushItem(it, a.acc, a.dav));
        done++;
      } catch (e) {
        if (e instanceof YandexRevoked) {
          cache.set(`${e.chatId}:${e.kind}`, null);
          continue;
        }
        console.error(`yandex push item ${it.id}:`, e);
        if (isClientError(e)) await this.store.setYandexLink(it.id, it.yId ?? null, it.yHref ?? null, null, it.yCal ?? null);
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
      await this.store.setYandexLink(it.id, keep ? (it.yId ?? null) : null, keep ? (it.yHref ?? null) : null, null, acc.kind);
      return;
    }
    if (instance) {
      await this.store.setYandexLink(it.id, it.yId ?? null, it.yHref ?? null, null, acc.kind);
      return;
    }
    if (it.yHref && it.source === "yandex") {
      // Чужое событие: меняем только название и время, остальное (место, участники) оставляем.
      const cur = await dav.get(it.yHref);
      if (cur) await dav.put(it.yHref, patchICS(cur.data, it, it.tz, now), { etag: cur.etag || undefined });
      await this.store.setYandexLink(it.id, it.yId ?? null, it.yHref, null, acc.kind);
      return;
    }
    if (it.yHref && it.yId) {
      await dav.put(it.yHref, buildICS(it, it.yId, it.tz, now));
      await this.store.setYandexLink(it.id, it.yId, it.yHref, null, acc.kind);
      return;
    }
    const uid = newUid(it.id);
    const href = `${acc.calUrl.replace(/\/?$/, "/")}${encodeURIComponent(uid)}.ics`;
    await dav.put(href, buildICS(it, uid, it.tz, now), { create: true });
    await this.store.setYandexLink(it.id, uid, href, null, acc.kind);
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

    const local = await this.store.linkedItems(acc.chatId, winStart - DAY, "y", acc.kind);
    const plan = reconcile(local, events, tz, winStart, winEnd, YANDEX_LINK);
    for (const l of plan.link) await this.store.linkIfMissing(acc.chatId, l.itemId, l.gId, "y", acc.kind);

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
      plan.create.map((c) => ({ ...itemFromRemote(acc.chatId, c.gId, c.remote, "yandex", acc.kind), yHref: hrefOf.get(c.gId) ?? null })),
      now,
    );
    const removed = remove.map((it) => ({ ...it, status: "deleted" }));
    await this.store.updateItems([...update, ...removed]);
    await this.store.cancelMany([...update, ...removed].map((it) => it.id));
    const reminders: NewReminder[] = [];
    for (const it of [...created, ...update]) reminders.push(...planReminders(it, tz, now));
    await this.store.addReminders(reminders);
    await this.store.touchYandex(acc.chatId, acc.kind, now);
    return { created: created.length, updated: update.length, removed: removed.length };
  }
}
