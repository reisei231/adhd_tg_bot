// Публичные страницы: главная и политика конфиденциальности (нужны Google для публикации OAuth-приложения).

const STYLE = `body{font:17px/1.6 system-ui,-apple-system,sans-serif;max-width:40rem;margin:0 auto;padding:3rem 1.5rem;color:#1f2328}
h1{font-size:1.9rem;line-height:1.2;margin:0 0 .4rem}h2{font-size:1.15rem;margin:2rem 0 .4rem}
.lead{color:#57606a;margin:0 0 2rem}
label{display:block;font-weight:600;margin:1.2rem 0 .3rem}input{width:100%;box-sizing:border-box;font:inherit;padding:.6rem .7rem;border:1px solid #d0d7de;border-radius:8px;background:transparent;color:inherit}
button{margin-top:1.5rem;font:inherit;font-weight:600;padding:.7rem 1.4rem;border:0;border-radius:8px;background:#1f883d;color:#fff;cursor:pointer}
.err{background:#ffebe9;color:#82071e;padding:.7rem 1rem;border-radius:8px}ol li{margin:.4rem 0}small{color:#57606a}ul{padding-left:1.2rem}li{margin:.25rem 0}a{color:#0969da}
footer{margin-top:3rem;font-size:.9rem;color:#57606a}hr{border:0;border-top:1px solid #d0d7de;margin:2.5rem 0}
@media(prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}input{border-color:#30363d}.err{background:#3c1618;color:#ffa198}.lead,footer{color:#8d96a0}a{color:#4493f8}hr{border-color:#30363d}}`;

const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function page(title: string, body: string, cache = true): Response {
  const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head><body>${body}
<footer><a href="/">Главная</a> · <a href="/privacy">Политика конфиденциальности</a></footer></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": cache ? "public, max-age=3600" : "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
    },
  });
}

export function homePage(): Response {
  return page(
    "СДВГ-бот — календарь с умными напоминаниями",
    `<h1>СДВГ-бот</h1>
<p class="lead">Личный Telegram-бот: календарь и напоминания для людей с СДВГ.</p>
<ul>
<li>Пишешь или надиктовываешь голосом как другу — бот сам раскладывает на встречи, дела, идеи и покупки.</li>
<li>Напоминает заранее: когда собираться и когда выходить. Не ответишь — напомнит ещё раз.</li>
<li>Разбивает большие дела на маленькие шаги.</li>
<li>По желанию синхронизируется с Google Календарём, Яндекс Календарём и календарём iPhone (iCloud).</li>
</ul>
<p>Бот закрытый: пользоваться им могут только люди, которых добавил владелец.</p>`,
  );
}

export function privacyPage(): Response {
  return page(
    "Политика конфиденциальности — СДВГ-бот",
    `<h1>Политика конфиденциальности</h1>
<p class="lead">СДВГ-бот · действует с 20 декабря 2026 года</p>

<h2>Какие данные бот хранит</h2>
<ul>
<li>Telegram: id чата, имя и ник — чтобы отвечать и пускать только добавленных людей.</li>
<li>Записи: названия и время встреч, дел, идей и покупок, а также запланированные напоминания.</li>
<li>Google Календарь (только если ты его подключил): события на 2 недели вперёд, их id в Google и токены доступа. Токены хранятся в зашифрованном виде.</li>
<li>Яндекс Календарь и календарь iPhone (iCloud) — только если ты их подключил: логин, пароль приложения (в зашифрованном виде) и события на 2 недели вперёд.</li>
</ul>
<p>Голосовые сообщения не сохраняются: они распознаются и сразу забываются. Тексты сообщений бот не хранит — только то, что из них получилось.</p>

<h2>Кому передаются данные</h2>
<ul>
<li><b>Yandex AI Studio</b> (Yandex Cloud) — чтобы понять сообщение. Туда уходит текст сообщения и список ближайших записей, включая названия и время событий из Google Календаря, чтобы бот мог их переносить и удалять по твоей просьбе. Голосовые уходят в Yandex SpeechKit для распознавания.</li>
<li><b>Google</b> — если ты подключил календарь: бот создаёт, меняет и удаляет события в твоём основном календаре.</li>
<li><b>Яндекс Календарь</b> и <b>iCloud (Apple)</b> — если ты их подключил: бот читает события, а в личном календаре ещё создаёт, меняет и удаляет их.</li>
<li><b>Cloudflare</b> — там работает бот и лежит его база данных.</li>
</ul>
<p>Данные не продаются, не используются для рекламы и не передаются никому, кроме перечисленных выше, и только для работы бота.</p>

<h2>Данные Google</h2>
<p>Бот запрашивает доступ к событиям календаря (<code>calendar.events</code>) и адрес почты, чтобы показать, какой аккаунт подключён. Данные из Google используются только для синхронизации календаря с ботом и напоминаний.</p>
<p>The use of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>

<h2>Как удалить данные</h2>
<ul>
<li>Отключить Google Календарь: команда <code>/google</code> → «Отключить». Бот отзовёт доступ и удалит события из Google у себя. Отозвать доступ можно и в <a href="https://myaccount.google.com/permissions">настройках аккаунта Google</a>.</li>
<li>Отключить Яндекс Календарь: команда <code>/yandex</code> → «Отключить» — пароль удаляется из базы. Сам пароль приложения можно удалить в <a href="https://id.yandex.ru/security/app-passwords">Яндекс ID</a>.</li>
<li>Отключить календарь iPhone (iCloud): команда <code>/icloud</code> → «Отключить». Пароль приложения Apple можно удалить на <a href="https://account.apple.com/account/manage">account.apple.com</a>.</li>
<li>Удалить все свои данные из бота — напиши владельцу бота в Telegram.</li>
</ul>

<hr>
<h2>Privacy Policy (English summary)</h2>
<p>This is a private Telegram bot for calendar reminders. It stores your Telegram chat id, name and username, your events and tasks, and — only if you connect Google Calendar — your upcoming calendar events and encrypted OAuth tokens (and, if you connect Yandex or iCloud Calendar, your login and an encrypted app password). Message text and a list of upcoming items (including Google event titles and times) are sent to Yandex AI Studio to understand requests; voice messages are sent to Yandex SpeechKit and are not stored. The bot runs on Cloudflare. Data is never sold or used for advertising. Disconnect Google Calendar any time with /google → «Отключить» or at myaccount.google.com/permissions; to delete all your data, contact the bot owner in Telegram.</p>
<p>The use of information received from Google APIs will adhere to the Google API Services User Data Policy, including the Limited Use requirements.</p>`,
  );
}

const FORMS = {
  yandex: {
    title: "Яндекс Календарь",
    steps: `<li>Открой <a href="https://id.yandex.ru/security/app-passwords" target="_blank" rel="noopener">Яндекс ID → Пароли приложений</a>.</li>
<li>Нажми «Создать пароль приложения», выбери <b>«Календарь (CalDAV)»</b>, придумай название, например «СДВГ-бот».</li>
<li>Скопируй пароль и вставь ниже вместе с логином.</li>`,
    loginLabel: "Логин Яндекса",
    loginHint: "name или name@yandex.ru",
    passHint: "16 букв",
    footer: "Удалить его можно в любой момент в Яндекс ID — тогда бот потеряет доступ.",
  },
  icloud: {
    title: "Календарь iPhone (iCloud)",
    steps: `<li>Проверь, что календарь на iPhone хранится в iCloud: <b>Настройки → [твоё имя] → iCloud → Календари</b> — включено.</li>
<li>Открой <a href="https://account.apple.com/account/manage" target="_blank" rel="noopener">account.apple.com</a> → <b>Вход и безопасность → Пароли приложений</b> (нужна двухфакторная защита — на iPhone она обычно уже включена).</li>
<li>Создай пароль, назови, например, «СДВГ-бот», скопируй и вставь ниже вместе с почтой Apple ID.</li>`,
    loginLabel: "Apple ID (почта)",
    loginHint: "name@icloud.com",
    passHint: "xxxx-xxxx-xxxx-xxxx",
    footer: "Удалить его можно в любой момент на account.apple.com — тогда бот потеряет доступ.",
  },
};

export function davForm(source: "yandex" | "icloud", state: string, kind: "personal" | "work", error = "", login = ""): Response {
  const f = FORMS[source];
  const what = kind === "work" ? "рабочий" : "личный";
  return page(
    `Подключить ${what} ${f.title}`,
    `<h1>${f.title}</h1>
<p class="lead">Подключение к СДВГ-боту — <b>${what}</b> календарь</p>
${error ? `<p class="err">${escHtml(error)}</p>` : ""}
<ol>
${f.steps}
</ol>
<form method="post" action="/${source}/connect" autocomplete="off">
<input type="hidden" name="s" value="${escHtml(state)}">
<label for="login">${f.loginLabel}</label>
<input id="login" name="login" value="${escHtml(login)}" placeholder="${f.loginHint}" autocapitalize="none" spellcheck="false" required>
<label for="password">Пароль приложения</label>
<input id="password" name="password" type="password" placeholder="${f.passHint}" autocomplete="new-password" required>
<button type="submit">Подключить</button>
</form>
<p><small>Пароль хранится в зашифрованном виде. ${f.footer}</small></p>`,
    false,
  );
}

export function davDone(source: "yandex" | "icloud", kind: "personal" | "work"): Response {
  const what = kind === "work" ? "Рабочий" : "Личный";
  return page("Готово!", `<h1>Готово!</h1><p class="lead">${what} ${FORMS[source].title} подключён. Можно вернуться в Telegram.</p>`, false);
}
