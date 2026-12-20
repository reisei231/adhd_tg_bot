-- Календарь iPhone (iCloud) по CalDAV с паролем приложения Apple. Устроено как Яндекс.
CREATE TABLE IF NOT EXISTS icloud_accounts (
  chat_id      INTEGER NOT NULL,
  kind         TEXT    NOT NULL DEFAULT 'personal', -- personal | work
  login        TEXT    NOT NULL,                    -- Apple ID
  password     TEXT    NOT NULL,                    -- пароль приложения, зашифрован
  cal_url      TEXT    NOT NULL,
  cal_name     TEXT,
  last_sync    INTEGER NOT NULL DEFAULT 0,
  connected_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, kind)
);

ALTER TABLE items ADD COLUMN i_id    TEXT;  -- UID события (или "UID|время" для экземпляра серии)
ALTER TABLE items ADD COLUMN i_href  TEXT;  -- адрес файла события на сервере
ALTER TABLE items ADD COLUMN i_state TEXT;  -- 'push' — изменение ещё не отправлено
ALTER TABLE items ADD COLUMN i_cal   TEXT;  -- в каком (личном/рабочем) календаре лежит событие
CREATE UNIQUE INDEX IF NOT EXISTS items_by_iid ON items (chat_id, i_id) WHERE i_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS items_to_push_i ON items (i_state) WHERE i_state IS NOT NULL;
