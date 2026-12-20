# СДВГ-бот: календарь с умными напоминаниями

Telegram-бот на Go (TinyGo → WebAssembly), работает на Cloudflare Workers (бесплатный тариф) с базой D1.
Пишешь или надиктовываешь как другу — нейросеть (Qwen4 в Yandex AI Studio) сама раскладывает
на события, дела, идеи и покупки и ставит напоминания.

## Что умеет

- Текст и голосовые до 30 секунд (Yandex SpeechKit) → события, дела, идеи, покупки.
- Правки обычной речью: «перенеси зубного на четверг», «отмени созвон», «что у меня на неделе?».
- Напоминания с учётом дороги: «через 15 минут выходить» → «пора выходить».
- Напоминание не пропадает: если не нажать кнопку, повторит через 5, 10, 15 и 30 минут.
- Кнопки «Сделал», «10 мин», «1 час», «Вечером».
- Повторы: каждый день, по будням, каждую неделю.
- Кнопка «Разбить на шаги» у дел: маленькие шаги, первый на 2 минуты.
- Утренняя сводка в 9:00, команды /today /tomorrow /week /inbox /ideas /shop /tz.

## Как устроено

```
Telegram ──вебхук──▶ Worker (/tg) ──▶ SpeechKit (голос → текст)
                         │        └──▶ Qwen4 (текст → JSON с действиями), запасная — DeepSeek
                         ▼
                       D1 (users, items, reminders)
                         ▲
Cron каждую минуту ──────┘ ──▶ отправка наступивших напоминаний
```

- `main.go` — точка входа Workers (вебхук + cron в одном воркере).
- `app/bot.go` — логика: сообщения, кнопки, cron, форматирование.
- `app/parse.go` — промпт с календарём на 2 недели и терпимый разбор ответа модели.
- `app/remind.go` — расписание напоминаний, повторы, отложить.
- `app/store.go` — запросы к D1.
- `app/yandex.go`, `app/tg.go` — клиенты Yandex AI Studio и Telegram.

## Деплой (всё бесплатно, кроме Yandex)

Нужны: аккаунт Cloudflare, Node.js 18+, [Go](https://go.dev/dl/) и [TinyGo](https://tinygo.org/getting-started/install/).

1. Создай бота у [@BotFather](https://t.me/BotFather), сохрани токен.
2. Установи зависимости и войди в Cloudflare:
   ```bash
   npm install
   npx wrangler login
   ```
3. Создай базу и вставь её `database_id` в `wrangler.jsonc`:
   ```bash
   npx wrangler d1 create adhd-bot
   ```
4. Создай таблицы:
   ```bash
   npm run db:init
   ```
5. Добавь секреты (каждая команда спросит значение):
   ```bash
   npx wrangler secret put TG_TOKEN
   npx wrangler secret put TG_SECRET
   npx wrangler secret put YC_API_KEY
   npx wrangler secret put YC_FOLDER
   ```
   - `TG_SECRET` — придумай длинную случайную строку (латиница, цифры, `_` и `-`).
   - `YC_API_KEY` — API-ключ сервисного аккаунта Yandex Cloud с ролями `ai.languageModels.user` и `ai.speechkit-stt.user`.
   - `YC_FOLDER` — id каталога Yandex Cloud (вида `b1g...`).
6. Задеплой:
   ```bash
   npm run deploy
   ```
7. Открой в браузере `https://adhd-bot.<твой-поддомен>.workers.dev/setup?secret=<TG_SECRET>` —
   бот зарегистрирует вебхук и команды.
8. Напиши боту `/start`. Чтобы бот отвечал только тебе, узнай свой chat id (например, у @userinfobot),
   впиши его в `ALLOWED_CHATS` в `wrangler.jsonc` и задеплой ещё раз.

Логи: `npx wrangler tail`.

## Локальная разработка

```bash
npm run db:init:local
npm run dev
```

Секреты для локального запуска лежат в `.dev.vars` (в git не попадает). Cron вручную:
`curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"`.

Тесты логики: `go test ./app/`.

## Лимиты бесплатного Cloudflare

- 100 000 запросов в день, 10 мс процессорного времени на вызов (ожидание сети не считается).
- Cron раз в минуту — это 1440 вызовов в день.
- D1: 5 млн чтений и 100 000 записей в день, 5 ГБ.
- Бот на каждый вызов запускает WASM заново, поэтому собран TinyGo (быстрый старт, ~760 КБ в сжатом виде).

## Сколько стоит Yandex

Около 0,09 ₽ за разбор сообщения на Qwen4 и 0,16 ₽ за каждые 15 секунд голосового.
Для одного человека — примерно 150–250 ₽ в месяц.
