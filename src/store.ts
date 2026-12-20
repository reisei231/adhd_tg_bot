// Работа с D1. В базе время хранится в секундах (unix), в коде — в миллисекундах.
// На бесплатном тарифе за один вызов не больше 50 запросов к базе; db.batch() считается одним.

import type { DueReminder, Item, NewReminder, Reminder, UserRow } from "./types.ts";

type Row = Record<string, unknown>;

const toSec = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));
const toMs = (s: unknown) => (s === null || s === undefined ? null : Number(s) * 1000);
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const ITEM_COLS = "id, chat_id, type, title, start_at, all_day, duration_min, travel_min, recurrence, status";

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
      this.db.prepare("SELECT chat_id, first_name, tz_offset_min, digest_min FROM users WHERE chat_id = ?").bind(chatId),
    ]);
    return userFromRow((sel.results as Row[])[0]);
  }

  async user(chatId: number): Promise<UserRow | null> {
    const r = await this.db.prepare("SELECT chat_id, first_name, tz_offset_min, digest_min FROM users WHERE chat_id = ?").bind(chatId).first<Row>();
    return r ? userFromRow(r) : null;
  }

  async setTZ(chatId: number, tz: number): Promise<void> {
    await this.db.prepare("UPDATE users SET tz_offset_min = ? WHERE chat_id = ?").bind(tz, chatId).run();
  }

  /** Пользователи, у которых сейчас (по их времени) минута утренней сводки. */
  async usersForDigest(utcMinuteOfDay: number): Promise<UserRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT chat_id, first_name, tz_offset_min, digest_min FROM users
         WHERE digest_min >= 0 AND ((? + tz_offset_min) % 1440 + 1440) % 1440 = digest_min`,
      )
      .bind(utcMinuteOfDay)
      .all<Row>();
    return results.map(userFromRow);
  }

  async createItem(it: Item, now: number): Promise<Item> {
    const r = await this.db
      .prepare(
        `INSERT INTO items (chat_id, type, title, start_at, all_day, duration_min, travel_min, recurrence, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      )
      .bind(it.chatId, it.type, it.title, toSec(it.start), it.allDay ? 1 : 0, it.durationMin, it.travelMin, it.recurrence || null, toSec(now))
      .run();
    return { ...it, id: Number(r.meta.last_row_id), status: "active" };
  }

  async updateItem(it: Item): Promise<void> {
    await this.db
      .prepare(
        `UPDATE items SET type = ?, title = ?, start_at = ?, all_day = ?, duration_min = ?, travel_min = ?, recurrence = ?, status = ?
         WHERE id = ? AND chat_id = ?`,
      )
      .bind(it.type, it.title, toSec(it.start), it.allDay ? 1 : 0, it.durationMin, it.travelMin, it.recurrence || null, it.status, it.id, it.chatId)
      .run();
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
    await this.db.prepare("DELETE FROM reminders WHERE item_id = ? AND sent = 0").bind(itemId).run();
  }

  /** Наступившие напоминания вместе с записью и часовым поясом владельца. */
  async due(now: number, limit: number): Promise<DueReminder[]> {
    const { results } = await this.db
      .prepare(
        `SELECT i.id, i.chat_id, i.type, i.title, i.start_at, i.all_day, i.duration_min, i.travel_min, i.recurrence, i.status,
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
  };
}
