// Работа с D1. В базе время хранится в секундах (unix), в коде — в миллисекундах.
// На бесплатном тарифе за один вызов не больше 50 запросов к базе; db.batch() считается одним.

import { isCalKind, type CalKind, type DueReminder, type GoogleAccount, type Item, type NewReminder, type Reminder, type UserRow, type YandexAccount } from "./types.ts";

/** Какой внешний календарь: g — Google, y — Яндекс (префикс колонок g_* / y_*). */
export type Ext = "g" | "y" | "i";
/** Календари по CalDAV: y — Яндекс, i — iCloud. */
export type DavP = "y" | "i";
const DAV_TABLE: Record<DavP, string> = { y: "yandex_accounts", i: "icloud_accounts" };
const DAV_SOURCE: Record<DavP, string> = { y: "yandex", i: "icloud" };

type Row = Record<string, unknown>;

const toSec = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));
const toMs = (s: unknown) => (s === null || s === undefined ? null : Number(s) * 1000);
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const ITEM_COLS = "id, chat_id, type, title, start_at, all_day, duration_min, travel_min, recurrence, status, source, g_id, g_state, y_id, y_href, y_state, cal, g_cal, y_cal, i_id, i_href, i_state, i_cal";
const USER_COLS = "chat_id, first_name, tz_offset_min, digest_min, EXISTS (SELECT 1 FROM google_accounts g WHERE g.chat_id = users.chat_id) AS google, EXISTS (SELECT 1 FROM yandex_accounts y WHERE y.chat_id = users.chat_id) AS yandex, EXISTS (SELECT 1 FROM icloud_accounts a WHERE a.chat_id = users.chat_id) AS icloud";

function itemFromRow(r: Row): Item {
  return {
    id: Number(r.id),
    chatId: Number(r.chat_id),
    type: String(r.type),
    title: String(r.title),
    start: toMs(r.start_at),
    allDay: Number(r.all_day) !== 0,
    durationMin: numOrNull(r.duration_min),
    travelMin: numOrNull(r.travel_min),
    recurrence: (r.recurrence as string | null) ?? "",
    status: String(r.status),
    source: (r.source as string | null) ?? "bot",
    gId: (r.g_id as string | null) ?? null,
    gState: (r.g_state as string | null) ?? null,
    yId: (r.y_id as string | null) ?? null,
    yHref: (r.y_href as string | null) ?? null,
    yState: (r.y_state as string | null) ?? null,
    cal: isCalKind(r.cal) ? r.cal : "personal",
    gCal: isCalKind(r.g_cal) ? r.g_cal : null,
    yCal: isCalKind(r.y_cal) ? r.y_cal : null,
    iId: (r.i_id as string | null) ?? null,
    iHref: (r.i_href as string | null) ?? null,
    iState: (r.i_state as string | null) ?? null,
    iCal: isCalKind(r.i_cal) ? r.i_cal : null,
  };
}

function reminderFromRow(r: Row): Reminder {
  return {
    id: Number(r.r_id),
    itemId: Number(r.r_item_id),
    chatId: Number(r.r_chat_id),
    occAt: Number(r.r_occ_at) * 1000,
    fireAt: Number(r.r_fire_at) * 1000,
    kind: String(r.r_kind),
    attempt: Number(r.r_attempt),
  };
}

export class Store {
  db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  /** true, если апдейт уже обрабатывали (Telegram повторил доставку). */
  async seenUpdate(id: number, now: number): Promise<boolean> {
    const r = await this.db.prepare("INSERT OR IGNORE INTO updates (update_id, at) VALUES (?, ?)").bind(id, toSec(now)).run();
    return r.meta.changes === 0;
  }

  async ensureUser(chatId: number, name: string, now: number): Promise<UserRow> {
    const [, sel] = await this.db.batch([
      this.db.prepare("INSERT OR IGNORE INTO users (chat_id, first_name, created_at) VALUES (?, ?, ?)").bind(chatId, name, toSec(now)),
      this.db.prepare(`SELECT ${USER_COLS} FROM users WHERE chat_id = ?`).bind(chatId),
    ]);
    return userFromRow((sel.results as Row[])[0]);
  }

  async user(chatId: number): Promise<UserRow | null> {
    const r = await this.db.prepare(`SELECT ${USER_COLS} FROM users WHERE chat_id = ?`).bind(chatId).first<Row>();
    return r ? userFromRow(r) : null;
  }

  async setTZ(chatId: number, tz: number): Promise<void> {
    await this.db.prepare("UPDATE users SET tz_offset_min = ? WHERE chat_id = ?").bind(tz, chatId).run();
  }

  /** Пользователи, у которых сейчас (по их времени) минута утренней сводки. */
  async usersForDigest(utcMinuteOfDay: number): Promise<UserRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${USER_COLS} FROM users
         WHERE digest_min >= 0 AND ((? + tz_offset_min) % 1440 + 1440) % 1440 = digest_min`,
      )
      .bind(utcMinuteOfDay)
      .all<Row>();
    return results.map(userFromRow);
  }

  private insertItem(it: Item, now: number): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT OR IGNORE INTO items (chat_id, type, title, start_at, all_day, duration_min, travel_min, recurrence, status, created_at, source, g_id, g_state, y_id, y_href, y_state, cal, g_cal, y_cal, i_id, i_href, i_state, i_cal)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(it.chatId, it.type, it.title, toSec(it.start), it.allDay ? 1 : 0, it.durationMin, it.travelMin, it.recurrence || null, toSec(now), it.source ?? "bot", it.gId ?? null, it.gState ?? null, it.yId ?? null, it.yHref ?? null, it.yState ?? null, it.cal ?? "personal", it.gCal ?? null, it.yCal ?? null, it.iId ?? null, it.iHref ?? null, it.iState ?? null, it.iCal ?? null);
  }

  async createItem(it: Item, now: number): Promise<Item> {
    const r = await this.insertItem(it, now).run();
    return { ...it, id: Number(r.meta.last_row_id), status: "active" };
  }

  /** Несколько записей одним запросом к базе. Уже существующие (тот же g_id) пропускаются. */
  async createItems(items: Item[], now: number): Promise<Item[]> {
    if (items.length === 0) return [];
    const rs = await this.db.batch(items.map((it) => this.insertItem(it, now)));
    return items.flatMap((it, i) => (rs[i].meta.changes > 0 ? [{ ...it, id: Number(rs[i].meta.last_row_id), status: "active" }] : []));
  }

  private updateStmt(it: Item): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE items SET type = ?, title = ?, start_at = ?, all_day = ?, duration_min = ?, travel_min = ?, recurrence = ?, status = ?, cal = ?
         WHERE id = ? AND chat_id = ?`,
      )
      .bind(it.type, it.title, toSec(it.start), it.allDay ? 1 : 0, it.durationMin, it.travelMin, it.recurrence || null, it.status, it.cal ?? "personal", it.id, it.chatId);
  }

  async updateItem(it: Item): Promise<void> {
    await this.updateStmt(it).run();
  }

  async updateItems(items: Item[]): Promise<void> {
    if (items.length > 0) await this.db.batch(items.map((it) => this.updateStmt(it)));
  }

  async setStatus(chatId: number, id: number, status: string): Promise<void> {
    await this.db.prepare("UPDATE items SET status = ? WHERE id = ? AND chat_id = ?").bind(status, id, chatId).run();
  }

  async getItem(chatId: number, id: number): Promise<Item | null> {
    const r = await this.db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE id = ? AND chat_id = ?`).bind(id, chatId).first<Row>();
    return r ? itemFromRow(r) : null;
  }

  /** Активные записи с началом в [from, to). */
  async itemsBetween(chatId: number, from: number, to: number): Promise<Item[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${ITEM_COLS} FROM items
         WHERE chat_id = ? AND status = 'active' AND start_at >= ? AND start_at < ?
         ORDER BY start_at LIMIT 100`,
      )
      .bind(chatId, toSec(from), toSec(to))
      .all<Row>();
    return results.map(itemFromRow);
  }

  /** Записи, которые нейросеть видит как контекст для правок. */
  async upcoming(chatId: number, now: number, limit: number): Promise<Item[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${ITEM_COLS} FROM items
         WHERE chat_id = ? AND status = 'active' AND (start_at IS NULL OR start_at >= ?)
         ORDER BY start_at IS NULL, start_at, id DESC LIMIT ?`,
      )
      .bind(chatId, toSec(now - 86_400_000), limit)
      .all<Row>();
    return results.map(itemFromRow);
  }

  /** Записи без даты нужного типа. */
  async inbox(chatId: number, type: string): Promise<Item[]> {
    const { results } = await this.db
      .prepare(`SELECT ${ITEM_COLS} FROM items WHERE chat_id = ? AND status = 'active' AND type = ? AND start_at IS NULL ORDER BY id LIMIT 100`)
      .bind(chatId, type)
      .all<Row>();
    return results.map(itemFromRow);
  }

  async addReminders(rs: NewReminder[]): Promise<void> {
    if (rs.length === 0) return;
    const stmt = this.db.prepare("INSERT INTO reminders (item_id, chat_id, occ_at, fire_at, kind, attempt) VALUES (?, ?, ?, ?, ?, ?)");
    await this.db.batch(rs.map((r) => stmt.bind(r.itemId, r.chatId, toSec(r.occAt), toSec(r.fireAt), r.kind, r.attempt)));
  }

  async getReminder(chatId: number, id: number): Promise<Reminder | null> {
    const r = await this.db
      .prepare(
        `SELECT id AS r_id, item_id AS r_item_id, chat_id AS r_chat_id, occ_at AS r_occ_at, fire_at AS r_fire_at, kind AS r_kind, attempt AS r_attempt
         FROM reminders WHERE id = ? AND chat_id = ?`,
      )
      .bind(id, chatId)
      .first<Row>();
    return r ? reminderFromRow(r) : null;
  }

  /** Удаляет неотправленные напоминания одного повтора записи. */
  async cancelOccurrence(itemId: number, occAt: number): Promise<void> {
    await this.db.prepare("DELETE FROM reminders WHERE item_id = ? AND occ_at = ? AND sent = 0").bind(itemId, toSec(occAt)).run();
  }

  /** Удаляет все неотправленные напоминания записи. */
  async cancelAll(itemId: number): Promise<void> {
    await this.cancelMany([itemId]);
  }

  async cancelMany(itemIds: number[]): Promise<void> {
    for (let i = 0; i < itemIds.length; i += 90) {
      const ids = itemIds.slice(i, i + 90);
      await this.db.prepare(`DELETE FROM reminders WHERE sent = 0 AND item_id IN (${ids.map(() => "?").join(", ")})`).bind(...ids).run();
    }
  }

  // ---------- доступ ----------

  /** Разрешён ли пользователь. Если пустил по нику — запоминает его chat id (ник потом можно сменить). */
  async isAllowedUser(chatId: number, username: string): Promise<boolean> {
    const name = username.toLowerCase();
    const r = await this.db
      .prepare("SELECT username, chat_id FROM allowed_users WHERE chat_id = ? OR (? != '' AND username = ?) LIMIT 1")
      .bind(chatId, name, name)
      .first<Row>();
    if (!r) return false;
    if (r.chat_id === null) await this.db.prepare("UPDATE allowed_users SET chat_id = ? WHERE username = ?").bind(chatId, r.username).run();
    return true;
  }

  /** false — если такой ник уже был в списке. */
  async allowUser(username: string, by: number, now: number): Promise<boolean> {
    const r = await this.db
      .prepare("INSERT OR IGNORE INTO allowed_users (username, added_by, added_at) VALUES (?, ?, ?)")
      .bind(username.toLowerCase(), by, toSec(now))
      .run();
    return r.meta.changes > 0;
  }

  async disallowUser(username: string): Promise<boolean> {
    const r = await this.db.prepare("DELETE FROM allowed_users WHERE username = ?").bind(username.toLowerCase()).run();
    return r.meta.changes > 0;
  }

  async allowedUsers(): Promise<{ username: string; chatId: number | null }[]> {
    const { results } = await this.db.prepare("SELECT username, chat_id FROM allowed_users ORDER BY added_at LIMIT 200").all<Row>();
    return results.map((r) => ({ username: String(r.username), chatId: numOrNull(r.chat_id) }));
  }

  // ---------- Google Календарь ----------

  /** Помечает записи, изменения которых надо отправить во внешний календарь: что уже там есть или создано в боте
   *  (события из одного календаря в другой не копируем). */
  async markPush(chatId: number, allIds: number[], p: Ext = "g"): Promise<void> {
    const ids = allIds.slice(0, 90);
    if (ids.length === 0) return;
    await this.db
      .prepare(
        `UPDATE items SET ${p}_state = 'push'
         WHERE chat_id = ? AND id IN (${ids.map(() => "?").join(", ")})
           AND (${p}_id IS NOT NULL OR (source = 'bot' AND status = 'active' AND start_at IS NOT NULL AND type IN ('event', 'task')))`,
      )
      .bind(chatId, ...ids)
      .run();
  }

  /** При подключении календаря — будущие дела бота тоже отправить в Google. */
  async markFuturePush(chatId: number, now: number, p: Ext, kind: CalKind): Promise<void> {
    await this.db
      .prepare(
        `UPDATE items SET ${p}_state = 'push'
         WHERE chat_id = ? AND cal = ? AND status = 'active' AND ${p}_id IS NULL AND source = 'bot'
           AND type IN ('event', 'task') AND (start_at >= ? OR (recurrence IS NOT NULL AND start_at IS NOT NULL))`,
      )
      .bind(chatId, kind, toSec(now - 86_400_000))
      .run();
  }

  /** Записи, ждущие отправки в Google, с часовым поясом владельца. */
  async pendingPush(chatId: number | null, limit: number, p: Ext = "g"): Promise<(Item & { tz: number })[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${ITEM_COLS.split(", ").map((c) => "i." + c).join(", ")}, u.tz_offset_min AS tz
         FROM items i JOIN users u ON u.chat_id = i.chat_id
         WHERE i.${p}_state = 'push' AND (?1 IS NULL OR i.chat_id = ?1)
         ORDER BY i.id LIMIT ?2`,
      )
      .bind(chatId, limit)
      .all<Row>();
    return results.map((r) => ({ ...itemFromRow(r), tz: Number(r.tz) }));
  }

  /** Связь с событием Google. gCal — в каком (личном/рабочем) календаре оно лежит. */
  async setGoogleLink(id: number, gId: string | null, gState: string | null, gCal: CalKind | null): Promise<void> {
    await this.db.prepare("UPDATE items SET g_id = ?, g_state = ?, g_cal = ? WHERE id = ?").bind(gId, gState, gId ? gCal : null, id).run();
  }

  /** Связать запись бота с найденным событием Google (если связь ещё не записана). */
  async linkIfMissing(chatId: number, id: number, extId: string, p: Ext, kind: CalKind): Promise<void> {
    await this.db
      .prepare(`UPDATE items SET ${p}_id = ?, ${p}_cal = ? WHERE id = ? AND chat_id = ? AND ${p}_id IS NULL`)
      .bind(extId, kind, id, chatId)
      .run();
  }

  /** Связь с событием в календаре по CalDAV (p: y — Яндекс, i — iCloud). */
  async setDavLink(p: DavP, id: number, extId: string | null, href: string | null, state: string | null, cal: CalKind | null): Promise<void> {
    await this.db
      .prepare(`UPDATE items SET ${p}_id = ?, ${p}_href = ?, ${p}_state = ?, ${p}_cal = ? WHERE id = ?`)
      .bind(extId, href, state, extId ? cal : null, id)
      .run();
  }

  async davAccount(p: DavP, chatId: number, kind: CalKind): Promise<YandexAccount | null> {
    const r = await this.db.prepare(`SELECT * FROM ${DAV_TABLE[p]} WHERE chat_id = ? AND kind = ?`).bind(chatId, kind).first<Row>();
    return r ? yandexFromRow(r) : null;
  }

  async davAccounts(p: DavP, chatId: number): Promise<YandexAccount[]> {
    const { results } = await this.db.prepare(`SELECT * FROM ${DAV_TABLE[p]} WHERE chat_id = ? ORDER BY kind`).bind(chatId).all<Row>();
    return results.map(yandexFromRow);
  }

  async staleDav(p: DavP, before: number, limit: number): Promise<YandexAccount[]> {
    const { results } = await this.db
      .prepare(`SELECT * FROM ${DAV_TABLE[p]} WHERE last_sync < ? ORDER BY last_sync LIMIT ?`)
      .bind(toSec(before), limit)
      .all<Row>();
    return results.map(yandexFromRow);
  }

  async saveDav(p: DavP, a: YandexAccount, now: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO ${DAV_TABLE[p]} (chat_id, kind, login, password, cal_url, cal_name, last_sync, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_id, kind) DO UPDATE SET login = excluded.login, password = excluded.password, cal_url = excluded.cal_url,
           cal_name = excluded.cal_name, last_sync = excluded.last_sync, connected_at = excluded.connected_at`,
      )
      .bind(a.chatId, a.kind, a.login, a.password, a.calUrl, a.calName, toSec(a.lastSync), toSec(now))
      .run();
  }

  async touchDav(p: DavP, chatId: number, kind: CalKind, now: number): Promise<void> {
    await this.db.prepare(`UPDATE ${DAV_TABLE[p]} SET last_sync = ? WHERE chat_id = ? AND kind = ?`).bind(toSec(now), chatId, kind).run();
  }

  async removeDav(p: DavP, chatId: number, kind: CalKind): Promise<void> {
    await this.db.batch(this.unlinkStmts(DAV_SOURCE[p], DAV_TABLE[p], p, chatId, kind));
  }

  private unlinkStmts(source: string, table: string, p: Ext, chatId: number, kind: CalKind): D1PreparedStatement[] {
    const extra = p === "g" ? "" : `, ${p}_href = NULL`;
    return [
      this.db.prepare(`DELETE FROM ${table} WHERE chat_id = ? AND kind = ?`).bind(chatId, kind),
      this.db
        .prepare(`DELETE FROM reminders WHERE sent = 0 AND item_id IN (SELECT id FROM items WHERE chat_id = ? AND source = ? AND cal = ?)`)
        .bind(chatId, source, kind),
      this.db.prepare("UPDATE items SET status = 'deleted' WHERE chat_id = ? AND source = ? AND cal = ? AND status = 'active'").bind(chatId, source, kind),
      this.db
        .prepare(`UPDATE items SET ${p}_id = NULL, ${p}_state = NULL, ${p}_cal = NULL${extra} WHERE chat_id = ? AND (${p}_cal = ? OR (${p}_id IS NULL AND cal = ?))`)
        .bind(chatId, kind, kind),
    ];
  }

  /** Все записи, связанные с Google, начиная с момента since (и любые повторяющиеся). */
  async linkedItems(chatId: number, since: number, p: Ext, kind: CalKind): Promise<Item[]> {
    const { results } = await this.db
      .prepare(`SELECT ${ITEM_COLS} FROM items WHERE chat_id = ? AND ${p}_id IS NOT NULL AND ${p}_cal = ? AND (start_at >= ? OR recurrence IS NOT NULL) LIMIT 1000`)
      .bind(chatId, kind, toSec(since))
      .all<Row>();
    return results.map(itemFromRow);
  }

  async googleAccount(chatId: number, kind: CalKind): Promise<GoogleAccount | null> {
    const r = await this.db.prepare("SELECT * FROM google_accounts WHERE chat_id = ? AND kind = ?").bind(chatId, kind).first<Row>();
    return r ? accountFromRow(r) : null;
  }

  async googleAccounts(chatId: number): Promise<GoogleAccount[]> {
    const { results } = await this.db.prepare("SELECT * FROM google_accounts WHERE chat_id = ? ORDER BY kind").bind(chatId).all<Row>();
    return results.map(accountFromRow);
  }

  /** Аккаунты, которые давно не синхронизировались. */
  async staleAccounts(before: number, limit: number): Promise<GoogleAccount[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM google_accounts WHERE last_sync < ? ORDER BY last_sync LIMIT ?")
      .bind(toSec(before), limit)
      .all<Row>();
    return results.map(accountFromRow);
  }

  async saveAccount(a: GoogleAccount, now: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO google_accounts (chat_id, kind, email, refresh_token, access_token, access_exp, cal_tz, last_sync, connected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_id, kind) DO UPDATE SET email = excluded.email, refresh_token = excluded.refresh_token,
           access_token = excluded.access_token, access_exp = excluded.access_exp, last_sync = excluded.last_sync`,
      )
      .bind(a.chatId, a.kind, a.email, a.refreshToken, a.accessToken, toSec(a.accessExp), a.calTz, toSec(a.lastSync), toSec(now))
      .run();
  }

  async saveAccessToken(a: GoogleAccount): Promise<void> {
    await this.db
      .prepare("UPDATE google_accounts SET access_token = ?, access_exp = ? WHERE chat_id = ? AND kind = ?")
      .bind(a.accessToken, toSec(a.accessExp), a.chatId, a.kind)
      .run();
  }

  async touchSync(a: GoogleAccount, now: number, calTz: string): Promise<void> {
    await this.db.prepare("UPDATE google_accounts SET last_sync = ?, cal_tz = ? WHERE chat_id = ? AND kind = ?").bind(toSec(now), calTz, a.chatId, a.kind).run();
  }

  /** Отключение: удалить аккаунт, события из него и пометки синхронизации. */
  async removeAccount(chatId: number, kind: CalKind): Promise<void> {
    await this.db.batch(this.unlinkStmts("google", "google_accounts", "g", chatId, kind));
  }

  /** Наступившие напоминания вместе с записью и часовым поясом владельца. */
  async due(now: number, limit: number): Promise<DueReminder[]> {
    const { results } = await this.db
      .prepare(
        `SELECT i.id, i.chat_id, i.type, i.title, i.start_at, i.all_day, i.duration_min, i.travel_min, i.recurrence, i.status, i.source, i.g_id, i.g_state, i.y_id, i.y_href, i.y_state, i.cal, i.g_cal, i.y_cal, i.i_id, i.i_href, i.i_state, i.i_cal,
                r.id AS r_id, r.item_id AS r_item_id, r.chat_id AS r_chat_id, r.occ_at AS r_occ_at, r.fire_at AS r_fire_at,
                r.kind AS r_kind, r.attempt AS r_attempt, u.tz_offset_min AS tz
         FROM reminders r
         JOIN items i ON i.id = r.item_id
         JOIN users u ON u.chat_id = r.chat_id
         WHERE r.sent = 0 AND r.fire_at <= ?
         ORDER BY r.fire_at LIMIT ?`,
      )
      .bind(toSec(now), limit)
      .all<Row>();
    return results.map((r) => ({ ...reminderFromRow(r), item: itemFromRow(r), tz: Number(r.tz) }));
  }

  async markSent(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db.prepare(`UPDATE reminders SET sent = 1 WHERE id IN (${ids.map(() => "?").join(", ")})`).bind(...ids).run();
  }

  /** Удаляет старые служебные записи, чтобы база не росла. */
  async cleanup(now: number): Promise<void> {
    await this.db.batch([
      this.db.prepare("DELETE FROM updates WHERE at < ?").bind(toSec(now - 2 * 86_400_000)),
      this.db.prepare("DELETE FROM reminders WHERE sent = 1 AND fire_at < ?").bind(toSec(now - 7 * 86_400_000)),
    ]);
  }
}

function userFromRow(r: Row): UserRow {
  return {
    chatId: Number(r.chat_id),
    firstName: (r.first_name as string | null) ?? "",
    tz: Number(r.tz_offset_min),
    digestMin: Number(r.digest_min),
    google: Number(r.google) === 1,
    yandex: Number(r.yandex) === 1,
    icloud: Number(r.icloud) === 1,
  };
}

function yandexFromRow(r: Row): YandexAccount {
  return {
    chatId: Number(r.chat_id),
    kind: isCalKind(r.kind) ? r.kind : "personal",
    login: String(r.login),
    password: String(r.password),
    calUrl: String(r.cal_url),
    calName: (r.cal_name as string | null) ?? "",
    lastSync: Number(r.last_sync ?? 0) * 1000,
  };
}

function accountFromRow(r: Row): GoogleAccount {
  return {
    chatId: Number(r.chat_id),
    kind: isCalKind(r.kind) ? r.kind : "personal",
    email: (r.email as string | null) ?? "",
    refreshToken: String(r.refresh_token),
    accessToken: (r.access_token as string | null) ?? null,
    accessExp: Number(r.access_exp ?? 0) * 1000,
    calTz: (r.cal_tz as string | null) ?? "",
    lastSync: Number(r.last_sync ?? 0) * 1000,
  };
}
