import { Bot, type BotEnv } from "./bot.ts";

export default {
  async fetch(req, env) {
    return new Bot(env).fetch(req);
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(new Bot(env).runCron().catch((e) => console.error("cron:", e)));
  },
} satisfies ExportedHandler<BotEnv>;
