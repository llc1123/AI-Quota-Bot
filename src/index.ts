import { requiredEnv, type SecretName } from "./env";
import { json } from "./http";
import { collectSnapshots } from "./providers";
import { buildTelegramMessage } from "./report";
import {
  handleTelegramWebhook,
  parseTelegramWebhookConfig,
  sendTelegramMessage,
  TelegramConfigurationError,
} from "./telegram";

async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") return json({ ok: true });
  if (request.method === "GET" && url.pathname === "/ready") {
    const requiredNames = [
      "ZENMUX_MANAGEMENT_KEY",
      "KRILL_JWT",
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_WEBHOOK_SECRET",
      "TELEGRAM_ALLOWED_CHAT_IDS",
    ] satisfies readonly SecretName[];
    const missing = requiredNames.filter(
      (key) => typeof env[key] !== "string" || env[key].trim() === "",
    );
    const invalid: string[] = [];
    if (missing.length === 0) {
      try {
        parseTelegramWebhookConfig({
          webhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
          allowedChatIds: env.TELEGRAM_ALLOWED_CHAT_IDS,
          botUsername: env.TELEGRAM_BOT_USERNAME,
        });
      } catch (error) {
        if (error instanceof TelegramConfigurationError) invalid.push(error.field);
        else throw error;
      }
    }
    const ready = missing.length === 0 && invalid.length === 0;
    return json({ ready, missing, invalid }, ready ? 200 : 503);
  }
  if (request.method === "POST" && url.pathname === "/telegram/webhook") {
    const token = requiredEnv(env, "TELEGRAM_BOT_TOKEN");
    return handleTelegramWebhook(
      request,
      parseTelegramWebhookConfig({
        webhookSecret: requiredEnv(env, "TELEGRAM_WEBHOOK_SECRET"),
        allowedChatIds: requiredEnv(env, "TELEGRAM_ALLOWED_CHAT_IDS"),
        botUsername: env.TELEGRAM_BOT_USERNAME,
      }),
      {
        getQuotaMessage: async () => buildTelegramMessage(await collectSnapshots(env)),
        sendMessage: (reply) => sendTelegramMessage(token, reply),
        waitUntil: (task) => ctx.waitUntil(task),
      },
    );
  }
  return json({ error: "not_found" }, 404);
}

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>;
