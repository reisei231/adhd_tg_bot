// Yandex AI Studio: OpenAI-совместимый чат и SpeechKit.

/**
 * Нейросеть. Модели перебираются по порядку: если основная не ответила
 * или ответ не прошёл проверку, пробуем запасную.
 */
export class LLM {
  base: string;
  apiKey: string;
  folder: string;
  models: string[];

  constructor(base: string, apiKey: string, folder: string, models: string[]) {
    this.base = base;
    this.apiKey = apiKey;
    this.folder = folder;
    this.models = models;
  }

  async chat(system: string, user: string, opts: { json?: boolean; validate?: (s: string) => void } = {}): Promise<string> {
    const errors: string[] = [];
    for (const model of this.models) {
      try {
        const out = await this.once(model, system, user, opts.json ?? false);
        opts.validate?.(out);
        return out;
      } catch (e) {
        errors.push(`${model}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    throw new Error(errors.join("; "));
  }

  private async once(model: string, system: string, user: string, json: boolean): Promise<string> {
    const res = await fetch(`${this.base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Api-Key ${this.apiKey}` },
      body: JSON.stringify({
        model: `gpt://${this.folder}/${model}/latest`,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: 0,
        max_tokens: 2000,
        reasoning_effort: "low",
        ...(json ? { response_format: { type: "json_object" } } : {}),
      }),
    });
    const data = (await res.json().catch(() => null)) as {
      choices?: { message?: { content?: string } }[];
      error?: { message?: string };
    } | null;
    if (data?.error) throw new Error(`HTTP ${res.status}: ${data.error.message}`);
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error(`HTTP ${res.status}: no content`);
    return content.trim();
  }
}

/** Синхронное распознавание речи: до 30 секунд и 1 МБ, OGG/Opus как у Telegram. */
export class STT {
  base: string;
  apiKey: string;
  folder: string;

  constructor(base: string, apiKey: string, folder: string) {
    this.base = base;
    this.apiKey = apiKey;
    this.folder = folder;
  }

  async recognize(ogg: ArrayBuffer): Promise<string> {
    const q = new URLSearchParams({ lang: "ru-RU", format: "oggopus" });
    if (this.folder) q.set("folderId", this.folder);
    const res = await fetch(`${this.base}/speech/v1/stt:recognize?${q}`, {
      method: "POST",
      headers: { Authorization: `Api-Key ${this.apiKey}` },
      body: ogg,
    });
    const data = (await res.json().catch(() => null)) as { result?: string; error_message?: string } | null;
    if (!res.ok) throw new Error(`speechkit HTTP ${res.status}: ${data?.error_message ?? ""}`);
    return (data?.result ?? "").trim();
  }
}
