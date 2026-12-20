-- Подключённые Яндекс Календари (CalDAV). Пароль приложения хранится зашифрованным.
CREATE TABLE IF NOT EXISTS yandex_accounts (
  chat_id      INTEGER PRIMARY KEY,
  login        TEXT    NOT NULL,
  password     TEXT    NOT NULL,
  cal_url      TEXT    NOT NULL,              -- адрес календаря на caldav.yandex.ru
  cal_name     TEXT,
  last_sync    INTEGER NOT NULL DEFAULT 0,
  connected_at INTEGER NOT NULL
);

ALTER TABLE items ADD COLUMN y_id    TEXT;  -- UID события (или "UID|время" для экземпляра серии)
ALTER TABLE items ADD COLUMN y_href  TEXT;  -- адрес файла события на сервере
ALTER TABLE items ADD COLUMN y_state TEXT;  -- 'push' — изменение ещё не отправлено в Яндекс
CREATE UNIQUE INDEX IF NOT EXISTS items_by_yid ON items (chat_id, y_id) WHERE y_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS items_to_push_y ON items (y_state) WHERE y_state IS NOT NULL;
