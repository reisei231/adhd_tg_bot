-- Пользователи бота. Часовой пояс хранится смещением в минутах от UTC (Москва = 180).
CREATE TABLE IF NOT EXISTS users (
  chat_id       INTEGER PRIMARY KEY,
  first_name    TEXT,
  tz_offset_min INTEGER NOT NULL DEFAULT 180,
  digest_min    INTEGER NOT NULL DEFAULT 540, -- утренняя сводка, минут от полуночи (09:00); -1 = выключена
  created_at    INTEGER NOT NULL
);

-- Записи: события, дела, идеи, покупки.
CREATE TABLE IF NOT EXISTS items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id      INTEGER NOT NULL,
  type         TEXT    NOT NULL,              -- event | task | idea | shopping
  title        TEXT    NOT NULL,
  start_at     INTEGER,                       -- unix-время (UTC); NULL = без времени
  all_day      INTEGER NOT NULL DEFAULT 0,
  duration_min INTEGER,
  travel_min   INTEGER,
  recurrence   TEXT,                          -- daily | weekdays | weekly | NULL
  status       TEXT    NOT NULL DEFAULT 'active', -- active | done | deleted
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS items_by_chat ON items (chat_id, status, start_at);

-- Запланированные напоминания. occ_at — к какому повтору записи относится напоминание.
CREATE TABLE IF NOT EXISTS reminders (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  occ_at  INTEGER NOT NULL,
  fire_at INTEGER NOT NULL,
  kind    TEXT    NOT NULL,                   -- prep | leave | start | nag
  attempt INTEGER NOT NULL DEFAULT 0,
  sent    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders (sent, fire_at);
CREATE INDEX IF NOT EXISTS reminders_by_item ON reminders (item_id, occ_at, sent);

-- Уже обработанные апдейты Telegram (защита от повторной доставки вебхука).
CREATE TABLE IF NOT EXISTS updates (
  update_id INTEGER PRIMARY KEY,
  at        INTEGER NOT NULL
);
