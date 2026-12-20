// Минимальный клиент Telegram Bot API: только то, что нужно боту.

import type { Keyboard } from "./types.ts";

export interface TgUser {
  id: number;
  first_name?: string;
  username?: string;
}

export interface TgVoice {
  file_id: string;
  duration: number;
  file_size?: number;
  mime_type?: string;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: TgUser;
  text?: string;
  voice?: TgVoice;
  audio?: TgVoice;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export class Telegram {
  base: string;
  token: string;

  constructor(base: string, token: string) {
    this.base = base;
    this.token = token;
  }

  async call<T = unknown>(method: string, payload: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.base}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (!data?.ok) throw new Error(`telegram ${method}: ${data?.description ?? `HTTP ${res.status}`}`);
    return data.result as T;
  }

  /** Отправляет сообщение (HTML-разметка), возвращает его id. */
  async send(chatId: number, text: string, keyboard?: Keyboard): Promise<number> {
    const m = await this.call<TgMessage>("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: keyboard,
    });
    return m.message_id;
  }

  /** Заменяет текст и кнопки отправленного сообщения. Без keyboard кнопки убираются. */
  async edit(chatId: number, messageId: number, text: string, keyboard?: Keyboard): Promise<void> {
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: keyboard ?? { inline_keyboard: [] },
      });
    } catch (e) {
      if (!String(e).includes("message is not modified")) throw e;
    }
  }

  async answerCallback(id: string, text = ""): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: id, text }).catch(() => {});
  }

  async typing(chatId: number): Promise<void> {
    await this.call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  }

  /** Скачивает файл (голосовое) по file_id. */
  async download(fileId: string): Promise<ArrayBuffer> {
    const f = await this.call<{ file_path: string }>("getFile", { file_id: fileId });
    const res = await fetch(`${this.base}/file/bot${this.token}/${f.file_path}`);
    if (!res.ok) throw new Error(`telegram file download: HTTP ${res.status}`);
    return res.arrayBuffer();
  }

  async setWebhook(url: string, secret: string): Promise<void> {
    await this.call("setWebhook", {
      url,
      secret_token: secret,
      allowed_updates: ["message", "callback_query"],
      max_connections: 5,
    });
  }

  /** Команды в меню. Админам дополнительно — управление доступом. */
  async setCommands(adminChats: number[] = []): Promise<void> {
    const commands = [
        { command: "today", description: "Что у меня сегодня" },
        { command: "tomorrow", description: "Что у меня завтра" },
        { command: "week", description: "Неделя вперёд" },
        { command: "inbox", description: "Дела без даты" },
        { command: "ideas", description: "Идеи" },
        { command: "shop", description: "Список покупок" },
        { command: "tz", description: "Часовой пояс, например /tz +3" },
        { command: "google", description: "Google Календарь" },
        { command: "yandex", description: "Яндекс Календарь" },
        { command: "icloud", description: "Календарь iPhone (iCloud)" },
        { command: "help", description: "Как пользоваться" },
    ];
    await this.call("setMyCommands", { commands });
    const admin = [
      ...commands,
      { command: "add", description: "Пустить человека: /add @ник" },
      { command: "remove", description: "Убрать доступ: /remove @ник" },
      { command: "users", description: "Кто пользуется ботом" },
    ];
    for (const chatId of adminChats) {
      await this.call("setMyCommands", { commands: admin, scope: { type: "chat", chat_id: chatId } }).catch((e) => console.error("admin commands:", e));
    }
  }
}
