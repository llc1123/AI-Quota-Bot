import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const env = {
  ZENMUX_API_BASE: "https://zenmux.dev",
  KRILL_API_BASE: "https://www.krill-code.com",
  ZENMUX_MANAGEMENT_KEY: " management-key ",
  KRILL_JWT: " krill-jwt ",
  TELEGRAM_BOT_TOKEN: " bot-token ",
  TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
  TELEGRAM_ALLOWED_CHAT_IDS: "-100123",
  TELEGRAM_BOT_USERNAME: "llc_ai_usage_bot",
} satisfies Env;

function executionContext() {
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(task: Promise<unknown>) {
      tasks.push(task);
    },
    passThroughOnException() {},
    props: {},
    get exports(): never {
      throw new Error("Loopback exports are unused by these HTTP routes");
    },
    get tracing(): never {
      throw new Error("Tracing is unused by these HTTP routes");
    },
    mapVirtualHost(): never {
      throw new Error("Virtual hosts are unused by these HTTP routes");
    },
    abort(): never {
      throw new Error("Unexpected execution context abort");
    },
  } satisfies ExecutionContext;
  return { ctx, tasks };
}

function webhook(secret = "webhook-secret"): Request {
  return new Request("https://worker.test/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
    },
    body: JSON.stringify({
      update_id: 1,
      message: {
        message_id: 42,
        message_thread_id: 7,
        chat: { id: -100123, type: "supergroup" },
        text: "/quota@llc_ai_usage_bot",
      },
    }),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Worker HTTP boundary", () => {
  it("serves health independently of secret configuration", async () => {
    const { ctx } = executionContext();
    const response = await worker.fetch(
      new Request("https://worker.test/health"),
      {
        ...env,
        ZENMUX_MANAGEMENT_KEY: "",
        KRILL_JWT: "",
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_WEBHOOK_SECRET: "",
        TELEGRAM_ALLOWED_CHAT_IDS: "",
      },
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("is ready with only provider and Telegram secrets", async () => {
    const { ctx } = executionContext();
    const response = await worker.fetch(new Request("https://worker.test/ready"), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ready: true, missing: [], invalid: [] });
  });

  it.each([
    "ZENMUX_MANAGEMENT_KEY",
    "KRILL_JWT",
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_WEBHOOK_SECRET",
    "TELEGRAM_ALLOWED_CHAT_IDS",
  ])("is not ready when %s is blank", async (key) => {
    const { ctx } = executionContext();
    const response = await worker.fetch(
      new Request("https://worker.test/ready"),
      { ...env, [key]: " " },
      ctx,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ready: false, missing: [key], invalid: [] });
  });

  it.each([
    { TELEGRAM_WEBHOOK_SECRET: "invalid secret", field: "TELEGRAM_WEBHOOK_SECRET" },
    { TELEGRAM_ALLOWED_CHAT_IDS: "123", field: "TELEGRAM_ALLOWED_CHAT_IDS" },
  ])("is not ready with invalid $field", async ({ field, ...configuration }) => {
    const { ctx } = executionContext();
    const response = await worker.fetch(
      new Request("https://worker.test/ready"),
      { ...env, ...configuration },
      ctx,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ready: false, missing: [], invalid: [field] });
  });

  it.each([
    ["GET", "/preview"],
    ["POST", "/run"],
  ])("returns 404 for retired %s %s without upstream requests", async (method, path) => {
    const upstream = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", upstream);
    const { ctx, tasks } = executionContext();
    const response = await worker.fetch(
      new Request(`https://worker.test${path}`, { method }),
      env,
      ctx,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(tasks).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    { status: 200, expectedKrill: "• Krill AI：$100.00 (余额 $75.00, 赠金 $25.00)" },
    { status: 503, expectedKrill: "Krill AI\n• 获取失败：" },
  ])(
    "delivers quota to the requesting Telegram topic when Krill returns HTTP $status",
    async ({ status, expectedKrill }) => {
      vi.useFakeTimers();
      const deliveries: unknown[] = [];
      const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        switch (request.url) {
          case "https://zenmux.dev/api/v1/management/subscription/detail":
            expect(request.headers.get("authorization")).toBe("Bearer management-key");
            return Response.json({
              data: {
                quota_5_hour: { usage_percentage: 0.125, resets_at: null },
              },
            });
          case "https://zenmux.dev/api/v1/management/payg/balance":
            expect(request.headers.get("authorization")).toBe("Bearer management-key");
            return Response.json({ data: { total_credits: 33.654 } });
          case "https://www.krill-code.com/api/subscription":
            expect(request.headers.get("authorization")).toBe("Bearer krill-jwt");
            if (status === 503) return new Response("unavailable", { status: 503 });
            return Response.json({ data: { credit_balance_usd: 100, welfare_balance_usd: 25 } });
          case "https://api.telegram.org/botbot-token/sendMessage":
            expect(request.method).toBe("POST");
            deliveries.push(await request.json());
            return Response.json({ ok: true, result: { message_id: 43 } });
          default:
            throw new Error(`Unexpected upstream URL: ${request.url}`);
        }
      });
      vi.stubGlobal("fetch", upstream);
      const { ctx, tasks } = executionContext();

      const response = await worker.fetch(webhook(), env, ctx);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(tasks).toHaveLength(1);
      await vi.runAllTimersAsync();
      await Promise.all(tasks);

      expect(deliveries).toEqual([
        {
          chat_id: -100123,
          message_thread_id: 7,
          reply_parameters: { message_id: 42 },
          text: expect.stringContaining("ZenMux\n• 5小时窗口：已用 12.5%"),
        },
      ]);
      expect(deliveries[0]).toMatchObject({
        text: expect.stringContaining("• ZenMux：$33.65"),
      });
      expect(deliveries[0]).toMatchObject({
        text: expect.stringContaining(expectedKrill),
      });
    },
  );

  it("rejects an unauthorized webhook before collection or delivery", async () => {
    const upstream = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", upstream);
    const { ctx, tasks } = executionContext();
    const response = await worker.fetch(webhook("wrong-secret"), env, ctx);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(tasks).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });
});
