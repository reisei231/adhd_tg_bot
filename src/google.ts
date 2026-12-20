// Синхронизация с Google Календарём: подключение, отправка изменений из бота и загрузка событий из Google.

import { GoogleApi, GoogleError, Vault, emailFromIdToken, hasCalendarScope, isGone, type GEvent } from "./gapi.ts";
import { fromGoogleEvent, differs, applyRemote, itemFromRemote, pullWindow, reconcile, toGoogleEvent } from "./gsync.ts";
import { planReminders } from "./remind.ts";
import type { Store } from "./store.ts";
import { MINUTE } from "./time.ts";
import { isCalKind, type CalKind, type GoogleAccount, type Item, type NewReminder } from "./types.ts";

/** Сколько отсутствующих в выдаче событий проверять по одному за раз (бережём лимит запросов). */
const MAX_CHECKS = 3;

export interface PullResult {
  created: number;
  updated: number;
  removed: number;
  calTz: string;
}

export type ConnectResult =
  | { ok: true; chatId: number; kind: CalKind; email: string; pulled: PullResult; pushed: number }
  | { ok: false; chatId: number | null; reason: "state" | "denied" | "scope" | "token" };

/** Доступ к Google пропал (пользователь отозвал его) — аккаунт удалён. */
export class GoogleRevoked extends Error {
  chatId: number;
  kind: CalKind;

  constructor(chatId: number, kind: CalKind) {
    super(`google access revoked for ${chatId} (${kind})`);
    this.chatId = chatId;
    this.kind = kind;
  }
}

/** Пишет ли бот в календарь этого вида: рабочий он только читает. */
export const writable = (kind: CalKind) => kind === "personal";

/** Вид календаря, в котором должна лежать запись: импортированные остаются там, откуда пришли. */
export function targetKind(it: Item, linked: CalKind | null | undefined): CalKind {
  if (it.source !== "bot" && linked) return linked;
  return it.cal ?? "personal";
}

export class GoogleSync {
  api: GoogleApi;
  vault: Vault;
  store: Store;
  now: () => number;

  constructor(api: GoogleApi, vault: Vault, store: Store, now: () => number) {
    this.api = api;
    this.vault = vault;
    this.store = store;
    this.now = now;
  }

  // ---------- подключение ----------

  async authUrl(chatId: number, kind: CalKind, redirect: string): Promise<string> {
    const state = await this.vault.signState(chatId, this.now() + 30 * MINUTE, kind);
    return this.api.authUrl(redirect, state, kind === "work");
  }

  /** Обработка возврата с экрана согласия Google. */
  async connect(params: URLSearchParams, redirect: string, allowed: (chatId: number) => Promise<boolean>): Promise<ConnectResult> {
    const st = await this.vault.readState(params.get("state") ?? "", this.now());
    const chatId = st?.chatId ?? null;
    const kind: CalKind = isCalKind(st?.extra) ? st.extra : "personal";
    if (chatId === null || !(await allowed(chatId)) || !(await this.store.user(chatId))) return { ok: false, chatId: null, reason: "state" };
    const code = params.get("code");
    if (!code) return { ok: false, chatId, reason: "denied" };

    let tok;
    try {
      tok = await this.api.exchange(code, redirect);
    } catch (e) {
      console.error("google exchange:", e);
      return { ok: false, chatId, reason: "token" };
    }
    if (!hasCalendarScope(tok.scope, kind === "work")) {
      if (tok.refresh_token) await this.api.revoke(tok.refresh_token);
      return { ok: false, chatId, reason: "scope" };
    }
    if (!tok.refresh_token) return { ok: false, chatId, reason: "token" };

    const now = this.now();
    const acc: GoogleAccount = {
      chatId,
      kind,
      email: emailFromIdToken(tok.id_token),
      refreshToken: await this.vault.encrypt(tok.refresh_token),
      accessToken: await this.vault.encrypt(tok.access_token),
      accessExp: now + tok.expires_in * 1000,
      calTz: "",
      lastSync: now,
    };
    await this.store.saveAccount(acc, now);

    const pulled = await this.pull(acc);
    if (writable(kind)) await this.store.markFuturePush(chatId, now, "g", kind);
    const pushed = await this.pushPending(chatId, 15);
    return { ok: true, chatId, kind, email: acc.email, pulled, pushed };
  }

  async disconnect(chatId: number, kind: CalKind): Promise<void> {
    const acc = await this.store.googleAccount(chatId, kind);
    if (acc) {
      const refresh = await this.vault.decrypt(acc.refreshToken).catch(() => "");
      // Тот же Google-аккаунт может быть подключён и вторым видом — тогда токен не отзываем.
      const other = await this.store.googleAccount(chatId, kind === "work" ? "personal" : "work");
      if (refresh && other?.email !== acc.email) await this.api.revoke(refresh);
    }
    await this.store.removeAccount(chatId, kind);
  }

  /** Действующий access token; при необходимости обновляет его. */
  private async access(acc: GoogleAccount): Promise<string> {
    const now = this.now();
    if (acc.accessToken && acc.accessExp > now + MINUTE) return this.vault.decrypt(acc.accessToken);
    let tok;
    try {
      tok = await this.api.refresh(await this.vault.decrypt(acc.refreshToken));
    } catch (e) {
      if (e instanceof GoogleError && e.code === "invalid_grant") {
        await this.store.removeAccount(acc.chatId, acc.kind);
        throw new GoogleRevoked(acc.chatId, acc.kind);
      }
      throw e;
    }
    acc.accessToken = await this.vault.encrypt(tok.access_token);
    acc.accessExp = now + tok.expires_in * 1000;
    await this.store.saveAccessToken(acc);
    return tok.access_token;
  }

  // ---------- бот → Google ----------

  /** Отправляет в Google изменения, помеченные g_state = push. Возвращает, сколько отправлено. */
  async pushPending(chatId: number | null, limit: number): Promise<number> {
    const items = await this.store.pendingPush(chatId, limit, "g");
    const cache = new Map<string, GoogleAccount | null>();
    const account = async (chat: number, kind: CalKind) => {
      const key = `${chat}:${kind}`;
      if (!cache.has(key)) cache.set(key, await this.store.googleAccount(chat, kind));
      return cache.get(key) ?? null;
    };
    let done = 0;
    for (const it of items) {
      const linked = it.gId ? (it.gCal ?? "personal") : null;
      const kind = targetKind(it, linked);
      try {
        // Запись перенесли между личным и рабочим: убираем событие из старого календаря.
        if (linked && linked !== kind) {
          const old = writable(linked) ? await account(it.chatId, linked) : null;
          if (old) await this.api.deleteEvent(await this.access(old), it.gId!);
          it.gId = null;
          await this.store.setGoogleLink(it.id, null, "push", null);
        }
        const acc = writable(kind) ? await account(it.chatId, kind) : null;
        if (!acc) {
          await this.store.setGoogleLink(it.id, it.gId ?? null, null, linked);
          continue;
        }
        await this.pushItem(it, acc, await this.access(acc));
        done++;
      } catch (e) {
        if (e instanceof GoogleRevoked) {
          cache.set(`${e.chatId}:${e.kind}`, null);
          continue;
        }
        console.error(`google push item ${it.id}:`, e);
        // Ошибка в самом запросе (4xx) не исправится повтором — снимаем пометку. Сеть и 5xx — повторим позже.
        if (e instanceof GoogleError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429) {
          await this.store.setGoogleLink(it.id, it.gId ?? null, null, it.gCal ?? null);
        }
      }
    }
    return done;
  }

  private async pushItem(it: Item & { tz: number }, acc: GoogleAccount, token: string): Promise<void> {
    const wanted = it.status === "active" && it.start !== null && (it.type === "event" || it.type === "task");
    if (!wanted) {
      // Сделанное оставляем в календаре как было; удалённое или ставшее «без даты» — убираем.
      if (it.gId && it.status !== "done") await this.api.deleteEvent(token, it.gId);
      // У удалённых и сделанных id события оставляем, чтобы при загрузке из Google не создать их заново.
      const keepId = it.status === "active" ? null : (it.gId ?? null);
      await this.store.setGoogleLink(it.id, keepId, null, acc.kind);
      return;
    }
    const body = toGoogleEvent(it, it.tz, acc.calTz, it.source !== "google");
    if (it.gId) {
      try {
        await this.api.patchEvent(token, it.gId, body);
        await this.store.setGoogleLink(it.id, it.gId, null, acc.kind);
        return;
      } catch (e) {
        if (!isGone(e) || it.source === "google") {
          if (isGone(e)) await this.store.setGoogleLink(it.id, it.gId, null, acc.kind);
          throw e;
        }
        // Событие удалили в Google, а в боте запись изменили — создадим заново.
      }
    }
    // Свои события бот не напоминает через Google: напоминания с кнопками приходят в Telegram.
    const created = await this.api.insertEvent(token, {
      ...body,
      reminders: { useDefault: false, overrides: [] },
      extendedProperties: { private: { adhdItem: String(it.id) } },
    });
    await this.store.setGoogleLink(it.id, created.id, null, acc.kind);
  }

  // ---------- Google → бот ----------

  /** Забирает события из Google на 2 недели вперёд и сверяет с записями бота. */
  async pull(acc: GoogleAccount): Promise<PullResult> {
    const now = this.now();
    const user = await this.store.user(acc.chatId);
    const tz = user?.tz ?? 180;
    const token = await this.access(acc);
    const [winStart, winEnd] = pullWindow(now, tz);
    const res = await this.api.listEvents(token, winStart, winEnd);
    const calTz = res.timeZone ?? acc.calTz;
    if (res.nextPageToken) console.warn(`google pull ${acc.chatId}: больше 250 событий, часть пропущена`);

    const local = await this.store.linkedItems(acc.chatId, winStart - 86_400_000, "g", acc.kind);
    const plan = reconcile(local, res.items ?? [], tz, winStart, winEnd);

    for (const l of plan.link) await this.store.linkIfMissing(acc.chatId, l.itemId, l.gId, "g", acc.kind);

    const remove: Item[] = [...plan.remove];
    const update: Item[] = [...plan.update];
    for (const it of plan.check.slice(0, MAX_CHECKS)) {
      let ev: GEvent | null = null;
      try {
        ev = await this.api.getEvent(token, it.gId!);
      } catch (e) {
        if (!isGone(e)) throw e;
      }
      if (!ev || ev.status === "cancelled") {
        remove.push(it);
        continue;
      }
      if (it.recurrence) continue; // серия на месте; повтор ведёт бот
      const r = fromGoogleEvent(ev, tz);
      if (!r) remove.push(it);
      else if (differs(it, r)) update.push(applyRemote(it, r));
    }

    const created = await this.store.createItems(
      plan.create.map((c) => itemFromRemote(acc.chatId, c.gId, c.remote, "google", acc.kind)),
      now,
    );
    const removed = remove.map((it) => ({ ...it, status: "deleted" }));
    await this.store.updateItems([...update, ...removed]);
    await this.store.cancelMany([...update, ...removed].map((it) => it.id));
    const reminders: NewReminder[] = [];
    for (const it of [...created, ...update]) reminders.push(...planReminders(it, tz, now));
    await this.store.addReminders(reminders);
    await this.store.touchSync(acc, now, calTz);
    acc.calTz = calTz;
    return { created: created.length, updated: update.length, removed: removed.length, calTz };
  }
}
