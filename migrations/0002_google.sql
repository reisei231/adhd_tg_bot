-- Подключённые Google Календари. Токены хранятся зашифрованными (AES-GCM, ключ — секрет TOKEN_KEY).
CREATE TABLE IF NOT EXISTS google_accounts (
  chat_id       INTEGER PRIMARY KEY,
  email         TEXT,
  refresh_token TEXT    NOT NULL,
  access_token  TEXT,
  access_exp    INTEGER,                      -- unix-время, когда access_token истекает
  cal_tz        TEXT,                         -- часовой пояс календаря (IANA), например Europe/Moscow
  last_sync     INTEGER NOT NULL DEFAULT 0,   -- когда последний раз забирали события из Google
  connected_at  INTEGER NOT NULL
);

-- Связь записи с событием Google.
ALTER TABLE items ADD COLUMN source  TEXT NOT NULL DEFAULT 'bot'; -- bot | google: где запись появилась
ALTER TABLE items ADD COLUMN g_id    TEXT;                        -- id события в Google
ALTER TABLE items ADD COLUMN g_state TEXT;                        -- 'push' — изменение ещё не отправлено в Google
CREATE UNIQUE INDEX IF NOT EXISTS items_by_gid ON items (chat_id, g_id) WHERE g_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS items_to_push ON items (g_state) WHERE g_state IS NOT NULL;
