-- Личные и рабочие календари. Всё, что было подключено раньше, становится личным.

-- К какому календарю относится запись: personal | work.
ALTER TABLE items ADD COLUMN cal   TEXT NOT NULL DEFAULT 'personal';
-- В каком календаре (личном или рабочем) лежит связанное событие Google / Яндекса.
ALTER TABLE items ADD COLUMN g_cal TEXT;
ALTER TABLE items ADD COLUMN y_cal TEXT;
UPDATE items SET g_cal = 'personal' WHERE g_id IS NOT NULL;
UPDATE items SET y_cal = 'personal' WHERE y_id IS NOT NULL;

-- У одного пользователя теперь до двух аккаунтов каждого календаря: личный и рабочий.
CREATE TABLE google_accounts_v2 (
  chat_id       INTEGER NOT NULL,
  kind          TEXT    NOT NULL DEFAULT 'personal', -- personal | work
  email         TEXT,
  refresh_token TEXT    NOT NULL,
  access_token  TEXT,
  access_exp    INTEGER,
  cal_tz        TEXT,
  last_sync     INTEGER NOT NULL DEFAULT 0,
  connected_at  INTEGER NOT NULL,
  PRIMARY KEY (chat_id, kind)
);
INSERT INTO google_accounts_v2 (chat_id, kind, email, refresh_token, access_token, access_exp, cal_tz, last_sync, connected_at)
  SELECT chat_id, 'personal', email, refresh_token, access_token, access_exp, cal_tz, last_sync, connected_at FROM google_accounts;
DROP TABLE google_accounts;
ALTER TABLE google_accounts_v2 RENAME TO google_accounts;

CREATE TABLE yandex_accounts_v2 (
  chat_id      INTEGER NOT NULL,
  kind         TEXT    NOT NULL DEFAULT 'personal',
  login        TEXT    NOT NULL,
  password     TEXT    NOT NULL,
  cal_url      TEXT    NOT NULL,
  cal_name     TEXT,
  last_sync    INTEGER NOT NULL DEFAULT 0,
  connected_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, kind)
);
INSERT INTO yandex_accounts_v2 (chat_id, kind, login, password, cal_url, cal_name, last_sync, connected_at)
  SELECT chat_id, 'personal', login, password, cal_url, cal_name, last_sync, connected_at FROM yandex_accounts;
DROP TABLE yandex_accounts;
ALTER TABLE yandex_accounts_v2 RENAME TO yandex_accounts;
