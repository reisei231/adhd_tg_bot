import { HELP_TEXT, OFFTOPIC_TEXT, agendaLines, esc, fmtDate, fmtWhen, inboxText, itemCard, reminderMessage, stripMarkdown, truncate } from "./format.ts";
import { VALID_TYPES, applyUpdate, buildItem } from "./items.ts";
import { BREAKDOWN_PROMPT, buildPrompt, parseActions, parseDate, type Action } from "./parse.ts";
import { nextNag, nextOccurrence, planReminders, snoozeEvening } from "./remind.ts";
import { Store } from "./store.ts";
import { DAY, HOUR, MINUTE, fmtTime, parseTZ, startOfDay, tzString } from "./time.ts";
import { Telegram, type TgCallbackQuery, type TgMessage, type TgUpdate, type TgVoice } from "./tg.ts";
import { CAL_KINDS, isCalKind, type CalKind, type Item, type Keyboard, type NewReminder, type UserRow } from "./types.ts";
import { LLM, STT } from "./yandex.ts";
import { GoogleApi, Vault } from "./gapi.ts";
import { GoogleRevoked, GoogleSync, type ConnectResult } from "./google.ts";
import { zoneOffset } from "./gsync.ts";
import { davDone, davForm, homePage, privacyPage } from "./pages.ts";
import { ICLOUD, YANDEX, YandexRevoked, YandexSync, type DavProvider, type YandexConnect } from "./yacal.ts";

export interface BotEnv {
  DB: D1Database;
  TG_TOKEN: string;
  TG_SECRET: string;
  YC_API_KEY: string;
  YC_FOLDER: string;
  TG_API_BASE?: string;
  LLM_BASE?: string;
  STT_BASE?: string;
  LLM_MODELS?: string;
  ALLOWED_CHATS?: string; // chat id через запятую; пусто (и нет админов) — пускать всех
  ADMIN_CHATS?: string; // chat id админов через запятую: им доступны /add, /remove, /users
  DEBUG_LLM?: string; // непусто — писать сырые ответы нейросети в лог (там будут тексты дел)
  // Google Календарь (необязательно): без этих секретов команда /google просто скажет, что не настроено.
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  TOKEN_KEY?: string; // секрет для шифрования токенов Google в базе
  GOOGLE_AUTH_BASE?: string;
  GOOGLE_TOKEN_BASE?: string;
  GOOGLE_API_BASE?: string;
  PUBLIC_URL?: string; // адрес воркера, если он не совпадает с адресом запроса
  YANDEX_CALDAV_BASE?: string; // для локальной проверки; по умолчанию https://caldav.yandex.ru
  ICLOUD_CALDAV_BASE?: string; // для локальной проверки; по умолчанию https://caldav.icloud.com
}

const GOOGLE_SYNC_EVERY = 5 * MINUTE;

const MAX_INPUT = 1500; // символов в сообщении: бережёт бюджет и промпт
const MAX_REPLY = 300; // длина свободного ответа модели
const MAX_ACTIONS = 15;
const MAX_VOICE_SEC = 30;

const splitList = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** Сравнение секретов за постоянное время. */
function secretOK(got: string | null, want: string): boolean {
  if (!want || got === null || got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

interface Created {
  item: Item;
  shifted: boolean;
}

export class Bot {
  env: BotEnv;
  tg: Telegram;
  llm: LLM;
  stt: STT;
  store: Store;
  allowed: Set<number>;
  admins: Set<number>;
  now: () => number = Date.now;
  origin = "";
  private gsync: Promise<GoogleSync | null> | null = null;
  private vaultP: Promise<Vault> | null = null;

  constructor(env: BotEnv) {
    this.env = env;
    this.tg = new Telegram(env.TG_API_BASE || "https://api.telegram.org", env.TG_TOKEN);
    const models = splitList(env.LLM_MODELS);
    this.llm = new LLM(env.LLM_BASE || "https://llm.api.cloud.yandex.net/v1", env.YC_API_KEY, env.YC_FOLDER, models.length ? models : ["qwen4-35b-a3b", "deepseek-v4.1-flash"]);
    this.stt = new STT(env.STT_BASE || "https://stt.api.cloud.yandex.net", env.YC_API_KEY, env.YC_FOLDER);
    this.store = new Store(env.DB);
    this.allowed = new Set(splitList(env.ALLOWED_CHATS).map(Number).filter(Number.isFinite));
    this.admins = new Set(splitList(env.ADMIN_CHATS).map(Number).filter(Number.isFinite));
  }

  // ---------- HTTP ----------

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.origin = (this.env.PUBLIC_URL || url.origin).replace(/\/$/, "");
    if (url.pathname === "/tg") return this.webhook(req);
    if (url.pathname === "/oauth/google") return this.oauthCallback(url);
    if (url.pathname === "/privacy") return privacyPage();
    if (url.pathname === "/yandex/connect") return this.davConnectPage(YANDEX, req, url);
    if (url.pathname === "/icloud/connect") return this.davConnectPage(ICLOUD, req, url);
    if (url.pathname === "/") return homePage();
    if (url.pathname === "/setup") return this.setup(url);
    return new Response("ok");
  }

  private async webhook(req: Request): Promise<Response> {
    if (req.method !== "POST" || !secretOK(req.headers.get("X-Telegram-Bot-Api-Secret-Token"), this.env.TG_SECRET)) {
      return new Response("forbidden", { status: 403 });
    }
    let update: TgUpdate;
    try {
      update = await req.json();
    } catch {
      return new Response("bad update", { status: 400 });
    }
    try {
      await this.handleUpdate(update);
    } catch (e) {
      console.error(`update ${update.update_id}:`, e);
    }
    // Всегда 200: иначе Telegram будет бесконечно повторять тот же апдейт.
    return new Response("ok");
  }

  /** /setup?secret=... — регистрирует вебхук и команды. Можно передать &url=..., иначе текущий хост. */
  private async setup(url: URL): Promise<Response> {
    if (!secretOK(url.searchParams.get("secret"), this.env.TG_SECRET)) return new Response("forbidden", { status: 403 });
    const hook = url.searchParams.get("url") || `https://${url.host}/tg`;
    try {
      await this.tg.setWebhook(hook, this.env.TG_SECRET);
      await this.tg.setCommands([...this.admins]);
    } catch (e) {
      return new Response(String(e), { status: 502 });
    }
    return new Response(`webhook set: ${hook}`);
  }

  // ---------- апдейты ----------

  /** Без списков доступа бот открыт всем; иначе — админы, ALLOWED_CHATS и те, кого добавили через /add. */
  private async isAllowed(chatId: number, username = ""): Promise<boolean> {
    if (this.allowed.size === 0 && this.admins.size === 0) return true;
    if (this.admins.has(chatId) || this.allowed.has(chatId)) return true;
    return this.store.isAllowedUser(chatId, username);
  }

  async handleUpdate(u: TgUpdate): Promise<void> {
    if (await this.store.seenUpdate(u.update_id, this.now())) return;
    if (u.callback_query) return this.handleCallback(u.callback_query);
    if (u.message) return this.handleMessage(u.message);
  }

  private async handleMessage(m: TgMessage): Promise<void> {
    if (m.chat.type !== "private") return;
    const chatId = m.chat.id;
    if (!(await this.isAllowed(chatId, m.from?.username))) {
      await this.tg.send(chatId, "Это личный бот 🙂");
      return;
    }
    const user = await this.store.ensureUser(chatId, m.from?.first_name ?? "", this.now());

    let text = (m.text ?? "").trim();
    let heard = "";
    const voice = firstVoice(m);
    if (voice) {
      if (voice.duration > MAX_VOICE_SEC || (voice.file_size ?? 0) > 1 << 20) {
        await this.tg.send(chatId, `🎙 Пока понимаю голосовые до ${MAX_VOICE_SEC} секунд.\nРазбей, пожалуйста, на несколько коротких 🙏`);
        return;
      }
      await this.tg.typing(chatId);
      try {
        text = await this.stt.recognize(await this.tg.download(voice.file_id));
      } catch (e) {
        console.error("voice:", e);
        await this.tg.send(chatId, "😕 Не получилось распознать голосовое.\nПопробуй ещё раз или напиши текстом.");
        return;
      }
      if (!text) {
        await this.tg.send(chatId, "🎙 Ничего не расслышал. Попробуешь ещё раз?");
        return;
      }
      heard = text;
    }
    if (!text) return;
    if (text.startsWith("/")) return this.handleCommand(user, text);
    return this.handleNatural(user, text, heard);
  }

  private async handleCommand(user: UserRow, text: string): Promise<void> {
    const [rawCmd, ...rest] = text.split(/\s+/);
    const cmd = rawCmd.split("@")[0];
    const arg = rest.join(" ");
    const now = this.now();
    const day = startOfDay(now, user.tz);
    let out: string;
    switch (cmd) {
      case "/start":
      case "/help":
        out = HELP_TEXT;
        break;
      case "/today":
        out = await this.agenda(user, day, day + DAY, `Сегодня · ${fmtDate(day, user.tz)}`);
        break;
      case "/tomorrow":
        out = await this.agenda(user, day + DAY, day + 2 * DAY, `Завтра · ${fmtDate(day + DAY, user.tz)}`);
        break;
      case "/week":
        out = await this.agenda(user, day, day + 7 * DAY, "Неделя");
        break;
      case "/inbox":
        out = inboxText("task", await this.store.inbox(user.chatId, "task"));
        break;
      case "/ideas":
        out = inboxText("idea", await this.store.inbox(user.chatId, "idea"));
        break;
      case "/shop":
        out = inboxText("shopping", await this.store.inbox(user.chatId, "shopping"));
        break;
      case "/tz": {
        const off = parseTZ(arg);
        if (off === null) {
          out = "🕐 Напиши смещение от UTC, например <code>/tz +3</code> (Москва) или <code>/tz +5</code> (Екатеринбург).";
          break;
        }
        await this.store.setTZ(user.chatId, off);
        out = `🕐 Часовой пояс: <b>${tzString(off)}</b>\nСейчас у тебя <b>${fmtTime(now, off)}</b>.`;
        break;
      }
      case "/google":
        return this.googleStatus(user);
      case "/yandex":
        return this.davStatus(YANDEX, user);
      case "/icloud":
      case "/iphone":
        return this.davStatus(ICLOUD, user);
      case "/add":
      case "/remove":
      case "/users":
        if (!this.admins.has(user.chatId)) return this.handleNatural(user, text.slice(1), "");
        out = await this.adminCommand(user.chatId, cmd, arg);
        break;
      default:
        return this.handleNatural(user, text.slice(1), "");
    }
    await this.tg.send(user.chatId, out);
  }

  // ---------- свободный текст → действия ----------

  private async handleNatural(user: UserRow, text: string, heard: string): Promise<void> {
    const { chatId, tz } = user;
    const now = this.now();
    const quote = heard ? `<blockquote>🎙 ${esc(heard)}</blockquote>\n` : "";

    if ([...text].length > MAX_INPUT) {
      await this.tg.send(chatId, "📜 Слишком длинное сообщение.\nРазбей, пожалуйста, на несколько покороче 🙏");
      return;
    }
    await this.tg.typing(chatId);

    const upcoming = await this.store.upcoming(chatId, now, 40);
    let actions: Action[];
    try {
      const raw = await this.llm.chat(buildPrompt(now, tz, upcoming), text, { json: true, validate: (s) => void parseActions(s) });
      if (this.env.DEBUG_LLM) console.log("llm raw:", raw.slice(0, 1000));
      actions = parseActions(raw).slice(0, MAX_ACTIONS);
    } catch (e) {
      console.error("llm:", e);
      await this.tg.send(chatId, `${quote}😕 Нейросеть сейчас не отвечает, ничего не сохранил.\nПопробуй ещё раз через минуту.`);
      return;
    }

    const made: Created[] = [];
    const sections: string[] = [];
    const notes: string[] = [];
    const reminders: NewReminder[] = [];
    const touched: number[] = []; // что отправить в Google
    let offtopic = false;

    for (const a of actions) {
      switch (a.op) {
        case "create": {
          const built = buildItem(a, chatId, text, tz, now);
          if (!built) break;
          const item = await this.store.createItem(built.item, now);
          reminders.push(...planReminders(item, tz, now));
          made.push({ item, shifted: built.shifted });
          touched.push(item.id);
          break;
        }
        case "update": {
          const it = await this.activeItem(chatId, a.id);
          if (!it) {
            sections.push("🤔 Не нашёл такую запись.");
            break;
          }
          const next = applyUpdate(it, a, tz, now);
          await this.store.updateItem(next);
          await this.store.cancelAll(next.id);
          reminders.push(...planReminders(next, tz, now));
          touched.push(next.id);
          sections.push(`✏️ <b>Изменил</b>\n\n${itemCard(next, tz, now)}`);
          break;
        }
        case "delete":
        case "done":
          sections.push(await this.applyStatus(a, chatId, touched));
          break;
        case "list": {
          const from = parseDate(a.from, tz) ?? startOfDay(now, tz);
          let to = parseDate(a.to, tz) ?? from;
          if (to < from) to = from;
          const title = to === from ? `${cap(fmtDayTitle(from, tz, now))}` : "Расписание";
          sections.push(await this.agenda(user, from, to + DAY, title));
          break;
        }
        case "inbox": {
          const kind = a.kind && VALID_TYPES.has(a.kind) && a.kind !== "event" ? a.kind : "task";
          sections.push(inboxText(kind, await this.store.inbox(chatId, kind)));
          break;
        }
        case "reply":
          if (typeof a.text === "string" && a.text.trim()) notes.push(truncate(a.text, MAX_REPLY));
          break;
        case "offtopic":
          offtopic = true;
          break;
      }
    }
    await this.store.addReminders(reminders);

    const out: string[] = [];
    if (made.length > 0) {
      const cards = made.map((c) => itemCard(c.item, tz, now) + (c.shifted ? "\n↪️ <i>это время уже прошло — поставил на следующий раз</i>" : ""));
      out.push(`✅ <b>Записал</b>\n\n${cards.join("\n\n")}`);
    }
    out.push(...sections);
    const busy = out.length > 0;
    if (notes.length > 0) out.push(notes.map((n) => (busy ? `💬 <i>${esc(n)}</i>` : esc(n))).join("\n"));
    if (offtopic) out.push(busy ? "🙂 <i>На остальное не отвечаю — я только про дела и напоминания.</i>" : OFFTOPIC_TEXT);
    if (out.length === 0) out.push("🤔 Не понял, что сделать.\nПопробуй сказать иначе — например, <i>«завтра в 10 позвонить в банк»</i>.");

    await this.tg.send(chatId, quote + out.join("\n\n"), createdKeyboard(made));
    await this.syncOut(user, touched);
  }

  /** После правок в боте — отправить их в подключённые календари. Ошибки не мешают ответу: cron повторит. */
  private async syncOut(user: UserRow, ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    if (user.google) {
      try {
        await this.store.markPush(user.chatId, ids, "g");
        const g = await this.google();
        if (g) await g.pushPending(user.chatId, 10);
      } catch (e) {
        console.error("google push:", e);
      }
    }
    for (const pv of [YANDEX, ICLOUD]) {
      if (!(pv === YANDEX ? user.yandex : user.icloud)) continue;
      try {
        await this.store.markPush(user.chatId, ids, pv.p);
        const d = await this.dav(pv);
        if (d) await d.pushPending(user.chatId, 10);
      } catch (e) {
        await this.calendarFailed(user.chatId, e);
      }
    }
  }

  private async activeItem(chatId: number, id: unknown): Promise<Item | null> {
    const n = Number(id);
    if (!Number.isInteger(n)) return null;
    const it = await this.store.getItem(chatId, n);
    return it && it.status === "active" ? it : null;
  }

  private async applyStatus(a: Action, chatId: number, touched: number[]): Promise<string> {
    const it = await this.activeItem(chatId, a.id);
    if (!it) return "🤔 Не нашёл такую запись.";
    const title = esc(it.title);
    if (a.op === "done" && it.recurrence && it.start !== null) {
      // У повторяющегося дела закрываем только текущий повтор.
      await this.store.cancelOccurrence(it.id, it.start);
      return `✅ <b>Отметил:</b> ${title}\n<i>В следующий раз напомню по расписанию.</i>`;
    }
    await this.store.setStatus(chatId, it.id, a.op === "done" ? "done" : "deleted");
    await this.store.cancelAll(it.id);
    if (a.op === "delete") touched.push(it.id);
    return a.op === "done" ? `✅ <b>Сделано:</b> <s>${title}</s> 🎉` : `🗑 <b>Удалил:</b> <s>${title}</s>`;
  }

  // ---------- кнопки ----------

  private async handleCallback(q: TgCallbackQuery): Promise<void> {
    const msg = q.message;
    if (!msg || !(await this.isAllowed(msg.chat.id, q.from.username))) return this.tg.answerCallback(q.id);
    const chatId = msg.chat.id;
    const user = await this.store.user(chatId);
    if (!user) return this.tg.answerCallback(q.id);
    const now = this.now();
    const [op, arg = "", arg2 = ""] = (q.data ?? "").split(":");

    switch (op) {
      case "x":
      case "xa": {
        const titles: string[] = [];
        const ids: number[] = [];
        for (const s of arg.split(",")) {
          const it = await this.store.getItem(chatId, Number(s));
          if (!it) continue;
          await this.store.setStatus(chatId, it.id, "deleted");
          await this.store.cancelAll(it.id);
          titles.push(`<s>${esc(it.title)}</s>`);
          ids.push(it.id);
        }
        await this.tg.answerCallback(q.id, "Удалено");
        await this.tg.edit(chatId, msg.message_id, `🗑 <b>Отменено</b>\n\n${titles.join("\n")}`);
        await this.syncOut(user, ids);
        return;
      }

      case "g": {
        const g = await this.google();
        if (!g) return this.tg.answerCallback(q.id);
        if (arg === "off" && isCalKind(arg2)) {
          await g.disconnect(chatId, arg2);
          await this.tg.answerCallback(q.id, "Отключено");
          const panel = await this.googlePanel(user, `🔌 <b>Отключил ${KIND_LABEL[arg2]} Google Календарь</b>\nСобытия из него убрал из бота, доступ отозвал.`);
          await this.tg.edit(chatId, msg.message_id, panel.text, panel.keyboard);
          return;
        }
        if (arg === "sync") {
          await this.tg.answerCallback(q.id, "Синхронизирую…");
          const total = { created: 0, updated: 0, removed: 0 };
          try {
            await g.pushPending(chatId, 20);
            for (const acc of await this.store.googleAccounts(chatId)) addStats(total, await g.pull(acc));
          } catch (e) {
            await this.calendarFailed(chatId, e);
          }
          const panel = await this.googlePanel(user, syncHead(total));
          await this.tg.edit(chatId, msg.message_id, panel.text, panel.keyboard);
          return;
        }
        return this.tg.answerCallback(q.id);
      }

      case "y":
      case "i": {
        const pv = op === "y" ? YANDEX : ICLOUD;
        const d = await this.dav(pv);
        if (!d) return this.tg.answerCallback(q.id);
        if (arg === "off" && isCalKind(arg2)) {
          await d.disconnect(chatId, arg2);
          await this.tg.answerCallback(q.id, "Отключено");
          const head =
            `🔌 <b>Отключил ${KIND_LABEL[arg2]} ${pv.name}</b>\nСобытия из него убрал из бота, пароль удалил из базы. ` +
            `Сам пароль приложения можно удалить <a href="${pv.passwordsUrl}">в настройках аккаунта</a>.`;
          const panel = await this.davPanel(pv, user, head);
          await this.tg.edit(chatId, msg.message_id, panel.text, panel.keyboard);
          return;
        }
        if (arg === "sync") {
          await this.tg.answerCallback(q.id, "Синхронизирую…");
          const total = { created: 0, updated: 0, removed: 0 };
          try {
            await d.pushPending(chatId, 20);
            for (const acc of await this.store.davAccounts(pv.p, chatId)) addStats(total, await d.pull(acc));
          } catch (e) {
            await this.calendarFailed(chatId, e);
          }
          const panel = await this.davPanel(pv, user, syncHead(total));
          await this.tg.edit(chatId, msg.message_id, panel.text, panel.keyboard);
          return;
        }
        return this.tg.answerCallback(q.id);
      }

      case "b": {
        const it = await this.store.getItem(chatId, Number(arg));
        if (!it) return this.tg.answerCallback(q.id, "Не нашёл задачу");
        await this.tg.answerCallback(q.id, "Разбиваю на шаги…");
        await this.tg.typing(chatId);
        let steps: string;
        try {
          steps = await this.llm.chat(BREAKDOWN_PROMPT, it.title);
        } catch (e) {
          console.error("breakdown:", e);
          await this.tg.send(chatId, "😕 Нейросеть не ответила, попробуй ещё раз.");
          return;
        }
        if (/^нет\b/i.test(steps.trim())) {
          await this.tg.send(chatId, "🙂 Это не похоже на дело, которое можно разбить на шаги.");
          return;
        }
        await this.tg.send(chatId, `🪜 <b>${esc(it.title)}</b>\n\n${esc(stripMarkdown(truncate(steps, 1500)))}\n\n<i>Начни только с первого шага</i> 💪`);
        return;
      }

      case "d":
      case "s10":
      case "s60":
      case "se": {
        const r = await this.store.getReminder(chatId, Number(arg));
        const it = r ? await this.store.getItem(chatId, r.itemId) : null;
        if (!r || !it) return this.tg.answerCallback(q.id, "Это напоминание уже неактуально");
        await this.store.cancelOccurrence(r.itemId, r.occAt);
        const title = esc(it.title);
        if (op === "d") {
          if (!it.recurrence && it.status === "active") await this.store.setStatus(chatId, it.id, "done");
          await this.tg.answerCallback(q.id, "Молодец! 🎉");
          await this.tg.edit(chatId, msg.message_id, `✅ <b>Сделано!</b> <s>${title}</s> 🎉`);
          return;
        }
        const at = op === "s10" ? now + 10 * MINUTE : op === "s60" ? now + HOUR : snoozeEvening(now, user.tz);
        await this.store.addReminders([{ itemId: r.itemId, chatId, occAt: r.occAt, fireAt: at, kind: "start", attempt: 0 }]);
        await this.tg.answerCallback(q.id, "Ок, напомню");
        await this.tg.edit(chatId, msg.message_id, `⏰ <b>Отложил:</b> ${title}\nНапомню ${fmtWhen(at, user.tz, now)}`);
        return;
      }
    }
    await this.tg.answerCallback(q.id);
  }

  // ---------- cron: напоминания и утренняя сводка ----------

  async runCron(): Promise<void> {
    const now = this.now();
    const due = await this.store.due(now, 25);
    const sent: number[] = [];
    const next: NewReminder[] = [];
    for (const d of due) {
      sent.push(d.id);
      if (d.item.status !== "active") continue;
      const { text, keyboard } = reminderMessage(d);
      try {
        await this.tg.send(d.chatId, text, keyboard);
      } catch (e) {
        console.error(`reminder ${d.id}:`, e);
      }
      const nag = nextNag(d, now);
      if (nag) next.push(nag);
      // Повторяющаяся запись: при первом основном напоминании планируем следующий раз.
      const it = d.item;
      if ((d.kind === "start" || d.kind === "leave") && d.attempt === 0 && it.recurrence && it.start === d.occAt) {
        const t = nextOccurrence(it.start, it.recurrence, d.tz, now);
        if (t !== null) {
          const moved = { ...it, start: t };
          await this.store.updateItem(moved);
          next.push(...planReminders(moved, d.tz, now));
        }
      }
    }
    await this.store.markSent(sent);
    await this.store.addReminders(next);

    const g = await this.google();
    if (g) {
      await g.pushPending(null, 6).catch((e) => console.error("google push:", e));
      for (const acc of await this.store.staleAccounts(now - GOOGLE_SYNC_EVERY + MINUTE / 2, 2)) {
        await g.pull(acc).catch((e) => this.googleFailed(acc.chatId, e));
      }
    }
    for (const pv of [YANDEX, ICLOUD]) {
      const d = await this.dav(pv);
      if (!d) continue;
      await d.pushPending(null, 3).catch((e) => console.error(`${pv.source} push:`, e));
      for (const acc of await this.store.staleDav(pv.p, now - GOOGLE_SYNC_EVERY + MINUTE / 2, 1)) {
        await d.pull(acc).catch((e) => this.calendarFailed(acc.chatId, e));
      }
    }

    const utc = new Date(now);
    const users = await this.store.usersForDigest(utc.getUTCHours() * 60 + utc.getUTCMinutes());
    for (const user of users.slice(0, 15)) {
      const day = startOfDay(now, user.tz);
      const items = await this.store.itemsBetween(user.chatId, day, day + DAY);
      if (items.length === 0) continue;
      const text = `☀️ <b>Доброе утро!</b>\n\nСегодня, ${fmtDate(now, user.tz)}:\n\n${agendaLines(items, user.tz, false)}\n\n<i>Начни с одного дела — этого достаточно</i> 💪`;
      await this.tg.send(user.chatId, text).catch((e) => console.error(`digest ${user.chatId}:`, e));
    }
    if (utc.getUTCMinutes() === 0) await this.store.cleanup(now);
  }

  // ---------- доступ ----------

  private async adminCommand(chatId: number, cmd: string, arg: string): Promise<string> {
    if (cmd === "/users") {
      const list = await this.store.allowedUsers();
      if (list.length === 0) return "👥 <b>Доступ</b>\n\n<i>Пока никого не добавил.</i> Добавить: <code>/add @ник</code>";
      const lines = list.map((u) => `• @${esc(u.username)}${u.chatId ? "" : " — <i>ещё не писал боту</i>"}`);
      return `👥 <b>Доступ</b> · ${list.length}\n\n${lines.join("\n")}\n\nУбрать: <code>/remove @ник</code>`;
    }
    const name = parseUsername(arg);
    if (!name) return `Напиши ник после команды, например <code>${cmd} @username</code>`;
    if (cmd === "/add") {
      const added = await this.store.allowUser(name, chatId, this.now());
      return added
        ? `✅ <b>@${esc(name)}</b> теперь может пользоваться ботом.\n\n<i>Пусть найдёт бота и нажмёт «Старт» — первым бот написать не может.</i>`
        : `@${esc(name)} уже есть в списке.`;
    }
    const removed = await this.store.disallowUser(name);
    return removed ? `🚫 <b>@${esc(name)}</b> больше не может пользоваться ботом.` : `@${esc(name)} нет в списке.`;
  }

  // ---------- Google Календарь ----------

  private vault(): Promise<Vault> | null {
    if (!this.env.TOKEN_KEY) return null;
    this.vaultP ??= Vault.create(this.env.TOKEN_KEY);
    return this.vaultP;
  }

  private async google(): Promise<GoogleSync | null> {
    const e = this.env;
    const vault = this.vault();
    if (!e.GOOGLE_CLIENT_ID || !e.GOOGLE_CLIENT_SECRET || !vault) return null;
    this.gsync ??= vault.then((vault) => {
      const api = new GoogleApi({
        clientId: e.GOOGLE_CLIENT_ID!,
        clientSecret: e.GOOGLE_CLIENT_SECRET!,
        authBase: e.GOOGLE_AUTH_BASE || "https://accounts.google.com",
        tokenBase: e.GOOGLE_TOKEN_BASE || "https://oauth2.googleapis.com",
        apiBase: e.GOOGLE_API_BASE || "https://www.googleapis.com",
      });
      return new GoogleSync(api, vault, this.store, () => this.now());
    });
    return this.gsync;
  }

  private get redirectUri(): string {
    return `${this.origin}/oauth/google`;
  }

  private async googleStatus(user: UserRow): Promise<void> {
    if (!(await this.google())) {
      await this.tg.send(user.chatId, "📆 Google Календарь пока не настроен на этом боте.");
      return;
    }
    const panel = await this.googlePanel(user);
    await this.tg.send(user.chatId, panel.text, panel.keyboard);
  }

  /** Состояние личного и рабочего календаря с кнопками подключить/отключить. */
  private async googlePanel(user: UserRow, head = "📆 <b>Google Календарь</b>"): Promise<{ text: string; keyboard: Keyboard }> {
    const g = (await this.google())!;
    const accs = await this.store.googleAccounts(user.chatId);
    const lines: string[] = [];
    const buttons = [];
    for (const k of CAL_KINDS) {
      const a = accs.find((x) => x.kind === k);
      lines.push(accountLine(k, a ? a.email || "подключён" : null, a?.lastSync ?? 0, user.tz));
      buttons.push(
        a
          ? { text: `🔌 Отключить ${KIND_LABEL[k]}`, callback_data: `g:off:${k}` }
          : { text: `🔗 Подключить ${KIND_LABEL[k]}`, url: await g.authUrl(user.chatId, k, this.redirectUri) },
      );
    }
    let text = `${head}\n\n${lines.join("\n")}\n\n${CALENDAR_HINT}`;
    if (accs.length < CAL_KINDS.length) {
      text +=
        "\n\n<i>Google может предупредить, что приложение не проверено, — это личный бот, так и должно быть. " +
        "Нажми «Дополнительно» → «Перейти», затем отметь доступ к календарю. Ссылки действуют 30 минут.</i>";
    }
    const rows = [buttons];
    if (accs.length) rows.push([{ text: "🔄 Синхронизировать", callback_data: "g:sync" }]);
    return { text, keyboard: { inline_keyboard: rows } };
  }

  private async oauthCallback(url: URL): Promise<Response> {
    const g = await this.google();
    if (!g) return htmlPage("Не настроено", "Google Календарь на этом боте не настроен.");
    let r: ConnectResult;
    try {
      r = await g.connect(url.searchParams, this.redirectUri, (id) => this.isAllowed(id));
    } catch (e) {
      console.error("google connect:", e);
      return htmlPage("Ошибка", "Не получилось связаться с Google. Попробуй ещё раз: команда /google в боте.");
    }
    if (!r.ok) {
      const why = {
        state: "Ссылка устарела. Получи новую командой /google в боте.",
        denied: "Доступ не выдан. Если передумаешь — команда /google в боте.",
        scope: "Нужно отметить галочку доступа к календарю. Попробуй ещё раз: /google в боте.",
        token: "Google не выдал доступ. Попробуй ещё раз: /google в боте.",
      }[r.reason];
      if (r.chatId !== null && r.reason !== "denied") await this.tg.send(r.chatId, `😕 ${why}`).catch(() => {});
      return htmlPage("Не подключено", why);
    }
    const user = await this.store.user(r.chatId);
    const facts = [
      r.email ? `Аккаунт: ${esc(r.email)}` : "",
      r.kind === "work" ? WORK_NOTE : "Сюда пойдут личные дела и встречи",
      `Из Google на 2 недели вперёд: <b>${r.pulled.created}</b> ${plural(r.pulled.created, "событие", "события", "событий")}`,
      r.pushed ? `В Google отправил: <b>${r.pushed}</b> ${plural(r.pushed, "дело", "дела", "дел")}` : "",
    ].filter(Boolean);
    let text = `✅ <b>${cap(KIND_LABEL[r.kind])} Google Календарь подключён</b>\n\n${facts.join("\n")}\n\n<i>Дальше всё синхронизируется само каждые 5 минут.</i>`;
    const off = r.pulled.calTz ? zoneOffset(r.pulled.calTz, this.now()) : null;
    if (user && off !== null && off !== user.tz) {
      text += `\n\n🕐 В Google часовой пояс ${tzString(off)}, а в боте ${tzString(user.tz)}. Если нужно, поправь: <code>/tz ${tzString(off).replace("UTC", "")}</code>`;
    }
    await this.tg.send(r.chatId, text);
    return htmlPage("Готово!", `${cap(KIND_LABEL[r.kind])} Google Календарь подключён. Можно вернуться в Telegram.`);
  }

  // ---------- Яндекс Календарь и iCloud (CalDAV) ----------

  private async dav(pv: DavProvider): Promise<YandexSync | null> {
    const vault = this.vault();
    if (!vault) return null;
    const base = pv === YANDEX ? this.env.YANDEX_CALDAV_BASE : this.env.ICLOUD_CALDAV_BASE;
    return new YandexSync(base || pv.base, await vault, this.store, () => this.now(), pv);
  }

  private async davStatus(pv: DavProvider, user: UserRow): Promise<void> {
    if (!this.vault()) {
      await this.tg.send(user.chatId, `📆 ${pv.name} пока не настроен на этом боте.`);
      return;
    }
    const panel = await this.davPanel(pv, user);
    await this.tg.send(user.chatId, panel.text, panel.keyboard);
  }

  private async davPanel(pv: DavProvider, user: UserRow, head = `📆 <b>${pv.name}</b>`): Promise<{ text: string; keyboard: Keyboard }> {
    const vault = (await this.vault())!;
    const accs = await this.store.davAccounts(pv.p, user.chatId);
    const lines: string[] = [];
    const buttons = [];
    for (const k of CAL_KINDS) {
      const a = accs.find((x) => x.kind === k);
      lines.push(accountLine(k, a ? a.login : null, a?.lastSync ?? 0, user.tz));
      if (a) {
        buttons.push({ text: `🔌 Отключить ${KIND_LABEL[k]}`, callback_data: `${pv.p}:off:${k}` });
      } else {
        const state = await vault.signState(user.chatId, this.now() + 30 * MINUTE, k);
        buttons.push({ text: `🔗 Подключить ${KIND_LABEL[k]}`, url: `${this.origin}/${pv.source}/connect?s=${encodeURIComponent(state)}` });
      }
    }
    let text = `${head}\n\n${lines.join("\n")}\n\n${CALENDAR_HINT}`;
    if (accs.length < CAL_KINDS.length) {
      text +=
        pv === ICLOUD
          ? "\n\n<i>Подойдёт календарь, который на iPhone синхронизируется с iCloud. Нужен пароль приложения Apple — не основной пароль от Apple ID. "
          : "\n\n<i>Нужен пароль приложения «Календарь (CalDAV)» — не основной пароль от Яндекса. ";
      text += "Его вводят на странице по кнопке, а не в чат. Ссылки действуют 30 минут.</i>";
    }
    const rows = [buttons];
    if (accs.length) rows.push([{ text: "🔄 Синхронизировать", callback_data: `${pv.p}:sync` }]);
    return { text, keyboard: { inline_keyboard: rows } };
  }

  /** Форма ввода логина и пароля приложения (GET) и подключение (POST). */
  private async davConnectPage(pv: DavProvider, req: Request, url: URL): Promise<Response> {
    const vault = this.vault();
    if (!vault) return htmlPage("Не настроено", `${pv.name} на этом боте не настроен.`);
    const v = await vault;
    const stale = () => htmlPage("Ссылка устарела", `Получи новую командой ${pv.cmd} в боте.`);
    if (req.method !== "POST") {
      const state = url.searchParams.get("s") ?? "";
      const st = await v.readState(state, this.now());
      if (!st) return stale();
      return davForm(pv.source, state, kindOf(st.extra));
    }
    const form = await req.formData().catch(() => null);
    const state = String(form?.get("s") ?? "");
    const login = String(form?.get("login") ?? "").trim();
    const password = String(form?.get("password") ?? "");
    const st = await v.readState(state, this.now());
    const chatId = st?.chatId ?? null;
    const kind = kindOf(st?.extra);
    if (chatId === null || !(await this.isAllowed(chatId)) || !(await this.store.user(chatId))) return stale();
    if (!login || !password) return davForm(pv.source, state, kind, "Заполни логин и пароль приложения.", login);
    const d = (await this.dav(pv))!;
    let r: YandexConnect;
    try {
      r = await d.connect(chatId, kind, login, password);
    } catch (e) {
      console.error(`${pv.source} connect:`, e);
      r = { ok: false, reason: "network" };
    }
    if (!r.ok) {
      const why = {
        auth:
          pv === ICLOUD
            ? "Apple не принял логин или пароль. Логин — это почта Apple ID, а пароль — пароль приложения (вида xxxx-xxxx-xxxx-xxxx), а не основной."
            : "Яндекс не принял логин или пароль. Проверь логин и что это пароль приложения для календаря (CalDAV), а не основной.",
        nocal: "Не нашёл в аккаунте календарь для событий.",
        network: `Не получилось связаться с ${pv === ICLOUD ? "iCloud" : "Яндексом"}. Попробуй ещё раз через минуту.`,
      }[r.reason];
      return davForm(pv.source, state, kind, why, login);
    }
    const facts = [
      r.calName ? `Календарь: ${esc(r.calName)}` : "",
      kind === "work" ? WORK_NOTE : "Сюда пойдут личные дела и встречи",
      `Из ${pv === ICLOUD ? "iCloud" : "Яндекса"} на 2 недели вперёд: <b>${r.pulled.created}</b> ${plural(r.pulled.created, "событие", "события", "событий")}`,
      r.pushed ? `В ${pv.short} отправил: <b>${r.pushed}</b> ${plural(r.pushed, "дело", "дела", "дел")}` : "",
    ].filter(Boolean);
    await this.tg
      .send(chatId, `✅ <b>${cap(KIND_LABEL[kind])} ${pv.name} подключён</b>\n\n${facts.join("\n")}\n\n<i>Дальше всё синхронизируется само каждые 5 минут.</i>`)
      .catch((e) => console.error("tg:", e));
    return davDone(pv.source, kind);
  }

  private async calendarFailed(chatId: number, e: unknown): Promise<void> {
    if (e instanceof YandexRevoked) {
      await this.tg
        .send(chatId, `🔌 ${cap(KIND_LABEL[e.kind])} ${e.provider.name} не принимает пароль — похоже, его удалили или сменили.\nПодключить заново — ${e.provider.cmd}`)
        .catch(() => {});
      return;
    }
    return this.googleFailed(chatId, e);
  }

  private async googleFailed(chatId: number, e: unknown): Promise<void> {
    if (e instanceof GoogleRevoked) {
      await this.tg.send(chatId, `🔌 Доступ к ${KIND_GEN[e.kind]} Google Календарю пропал — похоже, его отозвали.\nПодключить заново — /google`).catch(() => {});
      return;
    }
    console.error(`google ${chatId}:`, e);
  }

  private async agenda(user: UserRow, from: number, to: number, title: string): Promise<string> {
    const items = await this.store.itemsBetween(user.chatId, from, to);
    const head = `📆 <b>${title}</b>`;
    if (items.length === 0) return `${head}\n\n<i>Ничего не запланировано</i> 🌿`;
    return `${head}\n\n${agendaLines(items, user.tz, to - from > DAY)}`;
  }
}

function firstVoice(m: TgMessage): TgVoice | undefined {
  if (m.voice) return m.voice;
  if (m.audio && (m.audio.mime_type ?? "").includes("ogg")) return m.audio;
  return undefined;
}

/** «@Vladenysh», «vladenysh», «t.me/vladenysh» → «vladenysh». Ник в Telegram: 5–32 символа, латиница, цифры, _. */
export function parseUsername(s: string): string | null {
  const m = /^(?:https?:\/\/)?(?:t\.me\/)?@?([A-Za-z][A-Za-z0-9_]{4,31})$/.exec(s.trim());
  return m ? m[1].toLowerCase() : null;
}

const KIND_LABEL: Record<CalKind, string> = { personal: "личный", work: "рабочий" };
const KIND_GEN: Record<CalKind, string> = { personal: "личному", work: "рабочему" };
const KIND_ICON: Record<CalKind, string> = { personal: "👤", work: "💼" };
const kindOf = (v: unknown): CalKind => (isCalKind(v) ? v : "personal");

const CALENDAR_HINT =
  "Личный календарь синхронизируется в обе стороны. Рабочий бот только читает: события оттуда приходят с напоминаниями, " +
  "но бот туда ничего не пишет и не меняет. Рабочие дела из бота остаются в боте с пометкой 💼. Синхронизация каждые 5 минут.";
const WORK_NOTE = "💼 Только чтение: бот берёт отсюда события с напоминаниями, но ничего здесь не создаёт, не меняет и не удаляет";

function accountLine(kind: CalKind, who: string | null, lastSync: number, tz: number): string {
  const label = `${KIND_ICON[kind]} <b>${cap(KIND_LABEL[kind])}:</b>`;
  if (who === null) return `${label} <i>не подключён</i>`;
  return `${label} ${esc(who)}${lastSync ? ` · <i>синхр. в ${fmtTime(lastSync, tz)}</i>` : ""}`;
}

const syncHead = (t: { created: number; updated: number; removed: number }) =>
  `🔄 <b>Синхронизировал</b>\nНовых событий: ${t.created} · изменилось: ${t.updated} · удалено: ${t.removed}`;

function addStats(total: { created: number; updated: number; removed: number }, r: { created: number; updated: number; removed: number }): void {
  total.created += r.created;
  total.updated += r.updated;
  total.removed += r.removed;
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function htmlPage(title: string, text: string): Response {
  const e = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)}</title><style>body{font:18px/1.5 system-ui,sans-serif;max-width:28rem;margin:18vh auto;padding:0 1.5rem;color:#222}
h1{font-size:1.6rem;margin:0 0 .5rem}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}</style></head>
<body><h1>${e(title)}</h1><p>${e(text)}</p></body></html>`;
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function fmtDayTitle(ms: number, tz: number, now: number): string {
  const diff = Math.round((startOfDay(ms, tz) - startOfDay(now, tz)) / DAY);
  if (diff === 0) return `сегодня · ${fmtDate(ms, tz)}`;
  if (diff === 1) return `завтра · ${fmtDate(ms, tz)}`;
  return fmtDate(ms, tz);
}

function createdKeyboard(made: Created[]): Keyboard | undefined {
  if (made.length === 1) {
    const it = made[0].item;
    const row = [{ text: "❌ Отменить", callback_data: `x:${it.id}` }];
    if (it.type === "task") row.push({ text: "🪜 Разбить на шаги", callback_data: `b:${it.id}` });
    return { inline_keyboard: [row] };
  }
  if (made.length > 1) {
    const data = `xa:${made.map((c) => c.item.id).join(",")}`;
    if (data.length <= 64) return { inline_keyboard: [[{ text: "❌ Отменить всё", callback_data: data }]] };
  }
  return undefined;
}
