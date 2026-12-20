// Минимальный CalDAV-клиент (RFC 4791) для Яндекса и iCloud: вход по логину и паролю приложения.

export class CalDavError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface CalendarInfo {
  url: string;
  name: string;
}

export interface Resource {
  href: string; // полный URL
  etag: string;
  data: string; // iCalendar
}

// ---------- XML: без парсера, по локальным именам тегов (префиксы у серверов разные) ----------

const decode = (s: string) =>
  s
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, "&");

/** Содержимое всех элементов с таким локальным именем. */
export function tags(xml: string, name: string): string[] {
  const re = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}\\s*>)`, "g");
  return [...xml.matchAll(re)].map((m) => m[1] ?? "");
}

const first = (xml: string, name: string) => decode((tags(xml, name)[0] ?? "").trim());

export interface DavResponse {
  href: string;
  props: string; // XML свойств из успешного propstat
}

export function parseMultistatus(xml: string): DavResponse[] {
  return tags(xml, "response").map((r) => {
    const ok = tags(r, "propstat").filter((ps) => /\s200\s/.test(first(ps, "status")) || !first(ps, "status"));
    return { href: decode(first(r, "href")), props: ok.join("") };
  });
}

// ---------- клиент ----------

export class CalDav {
  base: string;
  auth: string;

  constructor(base: string, login: string, password: string) {
    this.base = base.replace(/\/$/, "");
    const bytes = new TextEncoder().encode(`${login}:${password}`);
    this.auth = `Basic ${btoa(String.fromCharCode(...bytes))}`;
  }

  /** Абсолютный URL из href ответа сервера. */
  abs(href: string): string {
    return href.startsWith("http") ? href : `${this.base}${href.startsWith("/") ? "" : "/"}${href}`;
  }

  /** href из ответа — относительно адреса запроса (у iCloud календари живут на другом сервере, pNN-caldav.icloud.com). */
  private resolve(href: string, from: string): string {
    return href ? new URL(href, this.abs(from)).href : "";
  }

  /** Запрос с переходами по редиректам вручную: fetch не передаёт пароль на другой сервер. */
  private async send(method: string, url: string, headers: Record<string, string>, body?: string): Promise<Response> {
    let target = this.abs(url);
    for (let hop = 0; ; hop++) {
      const res = await fetch(target, { method, headers: { Authorization: this.auth, "User-Agent": "adhd-bot/1.0 (CalDAV)", ...headers }, body, redirect: "manual" });
      const loc = res.headers.get("Location");
      if (res.status < 300 || res.status >= 400 || !loc || hop >= 3) return res;
      const next = new URL(loc, target);
      if (next.protocol !== "https:" && new URL(target).protocol === "https:") return res; // не уходим с https
      target = next.href;
    }
  }

  private async req(method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
    const res = await this.send(method, url, { ...(body ? { "Content-Type": "application/xml; charset=utf-8" } : {}), ...headers }, body);
    if (res.status >= 400) {
      const text = await res.text().catch(() => "");
      throw new CalDavError(res.status, `caldav ${method} ${url}: ${res.status} ${text.slice(0, 200)}`);
    }
    return res;
  }

  private async propfind(url: string, depth: "0" | "1", props: string): Promise<DavResponse[]> {
    const body = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${props}</d:prop></d:propfind>`;
    const res = await this.req("PROPFIND", url, body, { Depth: depth });
    return parseMultistatus(await res.text()).map((r) => ({ ...r, href: this.resolve(r.href, url) }));
  }

  /** Находит календари пользователя, где можно хранить события. */
  async calendars(): Promise<CalendarInfo[]> {
    const [root] = await this.propfind("/", "0", "<d:current-user-principal/>");
    const principal = this.resolve(first(root?.props ?? "", "href"), "/");
    if (!principal) throw new CalDavError(500, "caldav: не нашёл current-user-principal");
    const [p] = await this.propfind(principal, "0", "<c:calendar-home-set/>");
    const home = this.resolve(first(p?.props ?? "", "href"), principal);
    if (!home) throw new CalDavError(500, "caldav: не нашёл calendar-home-set");
    const list = await this.propfind(home, "1", "<d:displayname/><d:resourcetype/><c:supported-calendar-component-set/>");
    return list
      .filter((r) => tags(r.props, "calendar").length > 0)
      .filter((r) => {
        const comps = tags(r.props, "supported-calendar-component-set")[0];
        return comps === undefined || /name="VEVENT"/i.test(comps);
      })
      .map((r) => ({ url: r.href, name: first(r.props, "displayname") }));
  }

  /** События в окне. Просим сервер развернуть повторы (expand); если не развернёт — развернём сами. */
  async events(calUrl: string, from: number, to: number): Promise<Resource[]> {
    const t = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data><c:expand start="${t(from)}" end="${t(to)}"/></c:calendar-data></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${t(from)}" end="${t(to)}"/></c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;
    const res = await this.req("REPORT", calUrl, body, { Depth: "1" });
    return parseMultistatus(await res.text())
      .map((r) => ({ href: this.resolve(r.href, calUrl), etag: first(r.props, "getetag"), data: first(r.props, "calendar-data") }))
      .filter((r) => r.data.includes("BEGIN:VCALENDAR"));
  }

  async get(href: string): Promise<{ data: string; etag: string } | null> {
    try {
      const res = await this.req("GET", href);
      return { data: await res.text(), etag: res.headers.get("ETag") ?? "" };
    } catch (e) {
      if (e instanceof CalDavError && (e.status === 404 || e.status === 410)) return null;
      throw e;
    }
  }

  /** Создаёт или заменяет событие. etag — защита от затирания чужой правки. */
  async put(href: string, ics: string, opts: { etag?: string; create?: boolean } = {}): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "text/calendar; charset=utf-8" };
    if (opts.etag) headers["If-Match"] = opts.etag;
    if (opts.create) headers["If-None-Match"] = "*";
    await this.send("PUT", href, headers, ics).then(async (res) => {
      if (res.status >= 400) throw new CalDavError(res.status, `caldav PUT ${href}: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    });
  }

  async delete(href: string): Promise<void> {
    try {
      await this.req("DELETE", href);
    } catch (e) {
      if (!(e instanceof CalDavError && (e.status === 404 || e.status === 410))) throw e;
    }
  }
}
