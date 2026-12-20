// Работа с D1. В базе время хранится в секундах (unix), в коде — в миллисекундах.
// На бесплатном тарифе за один вызов не больше 50 запросов к базе; db.batch() считается одним.

import type { DueReminder, GoogleAccount, Item, NewReminder, Reminder, UserRow, YandexAccount } from "./types.ts";

/** Какой внешний календарь: g — Google, y — Яндекс (префикс колонок g_* / y_*). */
export type Ext = "g" | "y";

type Row = Record<string, unknown>;

const toSec = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));
const toMs = (s: unknown) => (s === null || s === undefined ? null : Number(s) * 1000);
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const ITEM_COLS = "id, chat_id, type, title, start_at, all_day, duration_min, travel_min, recurrence, status, source, g_id, g_state, y_id, y_href, y_state";
const USER_COLS = "chat_id, first_name, tz_offset_min, digest_min, EXISTS (SELECT 1 FROM google_accounts g WHERE g.chat_id = users.chat_id) AS google, EXISTS (SELECT 1 FROM yandex_accounts y WHERE y.chat_id = users.chat_id) AS yandex";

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
        `INSERT OR IGNORE INTO items (chat_id, type, title, start_at, all_day, duration_min, travel_min, recurrence, status, created_at, source, g_id, g_state, y_id, y_href, y_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(it.chatId, it.type, it.title, toSec(it.start), it.allDay ? 1 : 0, it.durationMin, it.travelMin, it.recurrence || null, toSec(now), it.source ?? "bot", it.gId ?? null, it.gState ?? null, it.yId ?? null, it.yHref ?? null, it.yState ?? null);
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
        `UPDATE items SET type = ?, title = ?, start_at = ?, all_day = ?, duration_min = ?, travel_min = ?, recurrence = ?, status = ?
         WHERE id = ? AND chat_id = ?`,
      )
      .bind(it.type, it.title, toSec(it.start), it.allDay ? 1 : 0, it.durationMin, it.travelMin, it.recurrence || null, it.status, it.id, it.chatId);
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
  async markFuturePush(chatId: number, now: number, p: Ext = "g"): Promise<void> {
    await this.db
      .prepare(
        `UPDATE items SET ${p}_state = 'push'
         WHERE chat_id = ? AND status = 'active' AND ${p}_id IS NULL AND source = 'bot'
           AND type IN ('event', 'task') AND (start_at >= ? OR (recurrence IS NOT NULL AND start_at IS NOT NULL))`,
      )
      .bind(chatId, toSec(now - 86_400_000))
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

  async setGoogleLink(id: number, gId: string | null, gState: string | null): Promise<void> {
    await this.db.prepare("UPDATE items SET g_id = ?, g_state = ? WHERE id = ?").bind(gId, gState, id).run();
  }

  /** Связать запись бота с найденным событием Google (если связь ещё не записана). */
  async linkIfMissing(chatId: number, id: number, extId: string, p: Ext = "g"): Promise<void> {
    await this.db.prepare(`UPDATE items SET ${p}_id = ? WHERE id = ? AND chat_id = ? AND ${p}_id IS NULL`).bind(extId, id, chatId).run();
  }

  async setYandexLink(id: number, yId: string | null, yHref: string | null, yState: string | null): Promise<void> {
    await this.db.prepare("UPDATE items SET y_id = ?, y_href = ?, y_state = ? WHERE id = ?").bind(yId, yHref, yState, id).run();
  }

  /** href событий из Яндекса (у новых записей они известны только после загрузки). */
  async setYandexHrefs(pairs: { id: number; href: string }[]): Promise<void> {
    if (pairs.length === 0) return;
    const stmt = this.db.prepare("UPDATE items SET y_href = ? WHERE id = ?");
    await this.db.batch(pairs.map((x) => stmt.bind(x.href, x.id)));
  }

  async yandexAccount(chatId: number): Promise<YandexAccount | null> {
    const r = await this.db.prepare("SELECT * FROM yandex_accounts WHERE chat_id = ?").bind(chatId).first<Row>();
    return r ? yandexFromRow(r) : null;
  }

  async staleYandex(before: number, limit: number): Promise<YandexAccount[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM yandex_accounts WHERE last_sync < ? ORDER BY last_sync LIMIT ?")
      .bind(toSec(before), limit)
      .all<Row>();
    return results.map(yandexFromRow);
  }

  async saveYandex(a: YandexAccount, now: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO yandex_accounts (chat_id, login, password, cal_url, cal_name, last_sync, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_id) DO UPDATE SET login = excluded.login, password = excluded.password, cal_url = excluded.cal_url,
           cal_name = excluded.cal_name, last_sync = excluded.last_sync`,
      )
      .bind(a.chatId, a.login, a.password, a.calUrl, a.calName, toSec(a.lastSync), toSec(now))
      .run();
  }

  async touchYandex(chatId: number, now: number): Promise<void> {
    await this.db.prepare("UPDATE yandex_accounts SET last_sync = ? WHERE chat_id = ?").bind(toSec(now), chatId).run();
  }

  async removeYandex(chatId: number): Promise<void> {
    await this.db.batch([
      this.db.prepare("DELETE FROM yandex_accounts WHERE chat_id = ?").bind(chatId),
      this.db.prepare("DELETE FROM reminders WHERE sent = 0 AND item_id IN (SELECT id FROM items WHERE chat_id = ? AND source = 'yandex')").bind(chatId),
      this.db.prepare("UPDATE items SET status = 'deleted' WHERE chat_id = ? AND source = 'yandex' AND status = 'active'").bind(chatId),
      this.db.prepare("UPDATE items SET y_id = NULL, y_href = NULL, y_state = NULL WHERE chat_id = ? AND (y_id IS NOT NULL OR y_state IS NOT NULL)").bind(chatId),
    ]);
  }

  /** Все записи, связанные с Google, начиная с момента since (и любые повторяющиеся). */
  async linkedItems(chatId: number, since: number, p: Ext = "g"): Promise<Item[]> {
    const { results } = await this.db
      .prepare(`SELECT ${ITEM_COLS} FROM items WHERE chat_id = ? AND ${p}_id IS NOT NULL AND (start_at >= ? OR recurrence IS NOT NULL) LIMIT 1000`)
      .bind(chatId, toSec(since))
      .all<Row>();
    return results.map(itemFromRow);
  }

  async googleAccount(chatId: number): Promise<GoogleAccount | null> {
    const r = await this.db.prepare("SELECT * FROM google_accounts WHERE chat_id = ?").bind(chatId).first<Row>();
    return r ? accountFromRow(r) : null;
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
        `INSERT INTO google_accounts (chat_id, email, refresh_token, access_token, access_exp, cal_tz, last_sync, connected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_id) DO UPDATE SET email = excluded.email, refresh_token = excluded.refresh_token,
           access_token = excluded.access_token, access_exp = excluded.access_exp, last_sync = excluded.last_sync`,
      )
      .bind(a.chatId, a.email, a.refreshToken, a.accessToken, toSec(a.accessExp), a.calTz, toSec(a.lastSync), toSec(now))
      .run();
  }

  async saveAccessToken(chatId: number, token: string, exp: number): Promise<void> {
    await this.db.prepare("UPDATE google_accounts SET access_token = ?, access_exp = ? WHERE chat_id = ?").bind(token, toSec(exp), chatId).run();
  }

  async touchSync(chatId: number, now: number, calTz: string): Promise<void> {
    await this.db.prepare("UPDATE google_accounts SET last_sync = ?, cal_tz = ? WHERE chat_id = ?").bind(toSec(now), calTz, chatId).run();
  }

  /** Отключение: удалить аккаунт, события из Google и пометки синхронизации. */
  async removeAccount(chatId: number): Promise<void> {
    await this.db.batch([
      this.db.prepare("DELETE FROM google_accounts WHERE chat_id = ?").bind(chatId),
      this.db.prepare("DELETE FROM reminders WHERE sent = 0 AND item_id IN (SELECT id FROM items WHERE chat_id = ? AND source = 'google')").bind(chatId),
      this.db.prepare("UPDATE items SET status = 'deleted' WHERE chat_id = ? AND source = 'google' AND status = 'active'").bind(chatId),
      this.db.prepare("UPDATE items SET g_id = NULL, g_state = NULL WHERE chat_id = ? AND (g_id IS NOT NULL OR g_state IS NOT NULL)").bind(chatId),
    ]);
  }

  /** Наступившие напоминания вместе с записью и часовым поясом владельца. */
  async due(now: number, limit: number): Promise<DueReminder[]> {
    const { results } = await this.db
      .prepare(
        `SELECT i.id, i.chat_id, i.type, i.title, i.start_at, i.all_day, i.duration_min, i.travel_min, i.recurrence, i.status, i.source, i.g_id, i.g_state, i.y_id, i.y_href, i.y_state,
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
  };
}

function yandexFromRow(r: Row): YandexAccount {
  return {
    chatId: Number(r.chat_id),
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
    email: (r.email as string | null) ?? "",
    refreshToken: String(r.refresh_token),
    accessToken: (r.access_token as string | null) ?? null,
    accessExp: Number(r.access_exp ?? 0) * 1000,
    calTz: (r.cal_tz as string | null) ?? "",
    lastSync: Number(r.last_sync ?? 0) * 1000,
  };
}
