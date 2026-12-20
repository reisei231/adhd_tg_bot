import { HELP_TEXT, OFFTOPIC_TEXT, agendaLines, esc, fmtDate, fmtWhen, inboxText, itemCard, reminderMessage, stripMarkdown, truncate } from "./format.ts";
import { VALID_TYPES, applyUpdate, buildItem } from "./items.ts";
import { BREAKDOWN_PROMPT, buildPrompt, parseActions, parseDate, type Action } from "./parse.ts";
import { nextNag, nextOccurrence, planReminders, snoozeEvening } from "./remind.ts";
import { Store } from "./store.ts";
import { DAY, HOUR, MINUTE, fmtTime, parseTZ, startOfDay, tzString } from "./time.ts";
import { Telegram, type TgCallbackQuery, type TgMessage, type TgUpdate, type TgVoice } from "./tg.ts";
import type { Item, Keyboard, NewReminder, UserRow } from "./types.ts";
import { LLM, STT } from "./yandex.ts";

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
  ALLOWED_CHATS?: string; // chat id через запятую; пусто — пускать всех
  DEBUG_LLM?: string; // непусто — писать сырые ответы нейросети в лог (там будут тексты дел)
}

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
  now: () => number = Date.now;

  constructor(env: BotEnv) {
    this.env = env;
    this.tg = new Telegram(env.TG_API_BASE || "https://api.telegram.org", env.TG_TOKEN);
    const models = splitList(env.LLM_MODELS);
    this.llm = new LLM(env.LLM_BASE || "https://llm.api.cloud.yandex.net/v1", env.YC_API_KEY, env.YC_FOLDER, models.length ? models : ["qwen4-35b-a3b", "deepseek-v4.1-flash"]);
    this.stt = new STT(env.STT_BASE || "https://stt.api.cloud.yandex.net", env.YC_API_KEY, env.YC_FOLDER);
    this.store = new Store(env.DB);
    this.allowed = new Set(splitList(env.ALLOWED_CHATS).map(Number).filter(Number.isFinite));
  }

  // ---------- HTTP ----------

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/tg") return this.webhook(req);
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
      await this.tg.setCommands();
    } catch (e) {
      return new Response(String(e), { status: 502 });
    }
    return new Response(`webhook set: ${hook}`);
  }

  // ---------- апдейты ----------

  private isAllowed(chatId: number): boolean {
    return this.allowed.size === 0 || this.allowed.has(chatId);
  }

  async handleUpdate(u: TgUpdate): Promise<void> {
    if (await this.store.seenUpdate(u.update_id, this.now())) return;
    if (u.callback_query) return this.handleCallback(u.callback_query);
    if (u.message) return this.handleMessage(u.message);
  }

  private async handleMessage(m: TgMessage): Promise<void> {
    if (m.chat.type !== "private") return;
    const chatId = m.chat.id;
    if (!this.isAllowed(chatId)) {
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
    let offtopic = false;

    for (const a of actions) {
      switch (a.op) {
        case "create": {
          const built = buildItem(a, chatId, text, tz, now);
          if (!built) break;
          const item = await this.store.createItem(built.item, now);
          reminders.push(...planReminders(item, tz, now));
          made.push({ item, shifted: built.shifted });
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
          sections.push(`✏️ <b>Изменил</b>\n\n${itemCard(next, tz, now)}`);
          break;
        }
        case "delete":
        case "done":
          sections.push(await this.applyStatus(a, chatId));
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
  }

  private async activeItem(chatId: number, id: unknown): Promise<Item | null> {
    const n = Number(id);
    if (!Number.isInteger(n)) return null;
    const it = await this.store.getItem(chatId, n);
    return it && it.status === "active" ? it : null;
  }

  private async applyStatus(a: Action, chatId: number): Promise<string> {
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
    return a.op === "done" ? `✅ <b>Сделано:</b> <s>${title}</s> 🎉` : `🗑 <b>Удалил:</b> <s>${title}</s>`;
  }

  // ---------- кнопки ----------

  private async handleCallback(q: TgCallbackQuery): Promise<void> {
    const msg = q.message;
    if (!msg || !this.isAllowed(msg.chat.id)) return this.tg.answerCallback(q.id);
    const chatId = msg.chat.id;
    const user = await this.store.user(chatId);
    if (!user) return this.tg.answerCallback(q.id);
    const now = this.now();
    const [op, arg = ""] = (q.data ?? "").split(":");

    switch (op) {
      case "x":
      case "xa": {
        const titles: string[] = [];
        for (const s of arg.split(",")) {
          const it = await this.store.getItem(chatId, Number(s));
          if (!it) continue;
          await this.store.setStatus(chatId, it.id, "deleted");
          await this.store.cancelAll(it.id);
          titles.push(`<s>${esc(it.title)}</s>`);
        }
        await this.tg.answerCallback(q.id, "Удалено");
        await this.tg.edit(chatId, msg.message_id, `🗑 <b>Отменено</b>\n\n${titles.join("\n")}`);
        return;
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
