-- Кому админ разрешил пользоваться ботом (команда /add @ник).
-- Telegram не выдаёт ботам id по нику, поэтому храним ник, а id дописываем при первом сообщении.
CREATE TABLE IF NOT EXISTS allowed_users (
  username TEXT PRIMARY KEY,                -- ник без @, в нижнем регистре
  chat_id  INTEGER,                         -- появляется, когда человек впервые написал боту
  added_by INTEGER NOT NULL,
  added_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS allowed_by_chat ON allowed_users (chat_id);
