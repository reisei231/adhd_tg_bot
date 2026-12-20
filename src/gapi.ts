// Google: OAuth, Calendar API и шифрование токенов.

export const GOOGLE_SCOPE = "openid email https://www.googleapis.com/auth/calendar.events";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";
/** Рабочий календарь бот только читает — и просит у Google только чтение. */
export const GOOGLE_SCOPE_READONLY = "openid email https://www.googleapis.com/auth/calendar.events.readonly";

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  authBase: string; // https://accounts.google.com
  tokenBase: string; // https://oauth2.googleapis.com
  apiBase: string; // https://www.googleapis.com
}

export interface GEventTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

export interface GEvent {
  id: string;
  status?: string;
  summary?: string;
  start?: GEventTime;
  end?: GEventTime;
  recurringEventId?: string;
  eventType?: string;
  extendedProperties?: { private?: Record<string, string> };
  attendees?: { self?: boolean; responseStatus?: string }[];
}

export interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
}

export class GoogleError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Событие удалено или не существует. */
export const isGone = (e: unknown) => e instanceof GoogleError && (e.status === 404 || e.status === 410);

export class GoogleApi {
  cfg: GoogleConfig;

  constructor(cfg: GoogleConfig) {
    this.cfg = cfg;
  }

  authUrl(redirect: string, state: string, readOnly = false): string {
    const q = new URLSearchParams({
      client_id: this.cfg.clientId,
      redirect_uri: redirect,
      response_type: "code",
      scope: readOnly ? GOOGLE_SCOPE_READONLY : GOOGLE_SCOPE,
      access_type: "offline",
      prompt: "consent", // иначе при повторном подключении Google не выдаст refresh_token
      state,
    });
    if (!readOnly) q.set("include_granted_scopes", "true");
    return `${this.cfg.authBase}/o/oauth2/v2/auth?${q}`;
  }

  private async token(params: Record<string, string>): Promise<TokenResponse> {
    const res = await fetch(`${this.cfg.tokenBase}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, ...params }),
    });
    const data = (await res.json().catch(() => ({}))) as TokenResponse & { error?: string; error_description?: string };
    if (!res.ok || !data.access_token) {
      throw new GoogleError(res.status, data.error ?? "", `google token: ${data.error ?? res.status} ${data.error_description ?? ""}`);
    }
    return data;
  }

  exchange(code: string, redirect: string): Promise<TokenResponse> {
    return this.token({ grant_type: "authorization_code", code, redirect_uri: redirect });
  }

  refresh(refreshToken: string): Promise<TokenResponse> {
    return this.token({ grant_type: "refresh_token", refresh_token: refreshToken });
  }

  async revoke(token: string): Promise<void> {
    await fetch(`${this.cfg.tokenBase}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    }).catch(() => {});
  }

  private async api<T>(access: string, method: string, path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const q = query ? `?${new URLSearchParams(query)}` : "";
    const res = await fetch(`${this.cfg.apiBase}/calendar/v3${path}${q}`, {
      method,
      headers: { Authorization: `Bearer ${access}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null as T;
    const data = (await res.json().catch(() => null)) as (T & { error?: { message?: string; status?: string } }) | null;
    if (!res.ok) throw new GoogleError(res.status, data?.error?.status ?? "", `google ${method} ${path}: ${res.status} ${data?.error?.message ?? ""}`);
    return data as T;
  }

  /** События в окне, повторы развёрнуты в отдельные экземпляры. */
  listEvents(access: string, timeMin: number, timeMax: number): Promise<{ timeZone?: string; items?: GEvent[]; nextPageToken?: string }> {
    return this.api(access, "GET", "/calendars/primary/events", undefined, {
      timeMin: new Date(timeMin).toISOString(),
      timeMax: new Date(timeMax).toISOString(),
      singleEvents: "true",
      maxResults: "250",
      fields: "timeZone,nextPageToken,items(id,status,summary,start,end,recurringEventId,eventType,extendedProperties,attendees(self,responseStatus))",
    });
  }

  getEvent(access: string, id: string): Promise<GEvent> {
    return this.api(access, "GET", `/calendars/primary/events/${encodeURIComponent(id)}`, undefined, {
      fields: "id,status,summary,start,end,recurringEventId,eventType,extendedProperties,attendees(self,responseStatus)",
    });
  }

  insertEvent(access: string, ev: object): Promise<GEvent> {
    return this.api(access, "POST", "/calendars/primary/events", ev, { fields: "id" });
  }

  patchEvent(access: string, id: string, ev: object): Promise<GEvent> {
    return this.api(access, "PATCH", `/calendars/primary/events/${encodeURIComponent(id)}`, ev, { fields: "id" });
  }

  async deleteEvent(access: string, id: string): Promise<void> {
    try {
      await this.api(access, "DELETE", `/calendars/primary/events/${encodeURIComponent(id)}`);
    } catch (e) {
      if (!isGone(e)) throw e;
    }
  }
}

export const hasCalendarScope = (scope: string | undefined, readOnly = false) => {
  const s = (scope ?? "").split(" ");
  return s.includes(CALENDAR_SCOPE) || (readOnly && s.includes(`${CALENDAR_SCOPE}.readonly`));
};

/** email из id_token. Подпись не проверяем: токен получен напрямую от Google по HTTPS. */
export function emailFromIdToken(idToken: string | undefined): string {
  try {
    const part = (idToken ?? "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part), (c) => c.charCodeAt(0))));
    return typeof json.email === "string" ? json.email : "";
  } catch {
    return "";
  }
}

// ---------- шифрование токенов и подпись state ----------

const enc = new TextEncoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (b: Uint8Array) => b64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Ключи выводятся из секрета TOKEN_KEY: один для шифрования токенов, другой для подписи state. */
export class Vault {
  aes: CryptoKey;
  hmac: CryptoKey;

  constructor(aes: CryptoKey, hmac: CryptoKey) {
    this.aes = aes;
    this.hmac = hmac;
  }

  static async create(secret: string): Promise<Vault> {
    const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
    const derive = (info: string, alg: SubtleCryptoImportKeyAlgorithm, usage: string[]) =>
      crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: enc.encode(info) }, base, alg, false, usage);
    const [aes, hmac] = await Promise.all([
      derive("adhd-bot tokens", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
      derive("adhd-bot oauth state", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign", "verify"]),
    ]);
    return new Vault(aes, hmac);
  }

  async encrypt(text: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.aes, enc.encode(text)));
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv);
    out.set(ct, iv.length);
    return b64(out);
  }

  async decrypt(data: string): Promise<string> {
    const raw = unb64(data);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, this.aes, raw.slice(12));
    return new TextDecoder().decode(pt);
  }

  /** state для OAuth: chat id + срок годности, подписанные HMAC. */
  async signState(chatId: number, exp: number, extra = ""): Promise<string> {
    const body = `${chatId}.${Math.floor(exp / 1000)}${extra ? `.${extra}` : ""}`;
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", this.hmac, enc.encode(body)));
    return `${body}.${b64url(sig)}`;
  }

  /** chat id и доп. данные (например, вид календаря) из state; null — подпись неверна или срок вышел. */
  async readState(state: string, now: number): Promise<{ chatId: number; extra: string } | null> {
    const m = /^(-?\d+)\.(\d+)(?:\.([a-z]+))?\.([A-Za-z0-9_-]+)$/.exec(state);
    if (!m) return null;
    let sig: Uint8Array;
    try {
      sig = unb64(m[4].replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (m[4].length % 4)) % 4));
    } catch {
      return null;
    }
    const body = `${m[1]}.${m[2]}${m[3] ? `.${m[3]}` : ""}`;
    const ok = await crypto.subtle.verify("HMAC", this.hmac, sig, enc.encode(body));
    if (!ok || Number(m[2]) * 1000 < now) return null;
    return { chatId: Number(m[1]), extra: m[3] ?? "" };
  }

  async verifyState(state: string, now: number): Promise<number | null> {
    return (await this.readState(state, now))?.chatId ?? null;
  }
}
