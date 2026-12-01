# Architecture

## Overview

One Cloudflare Worker collects ZenMux and Krill AI quotas into normalized `ProviderSnapshot` values and replies to Telegram `/quota` commands with plain text. Provider requests go directly to their configured upstream APIs. There are no scheduled tasks or persistent application state.

The project uses ESM TypeScript with strict compiler options, Vite with `@cloudflare/vite-plugin`, Vitest, and Biome.

## Modules

| Module                | Responsibility                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`        | Worker `fetch` handler, routes, readiness and Telegram quota collection                                        |
| `src/providers.ts`    | Provider collection, failure isolation, ZenMux parsing, request pacing, shared snapshot and quota-window types |
| `src/krill.ts`        | Krill subscription windows and wallet/gift balance parsing                                                     |
| `src/report.ts`       | Telegram text formatting                                                                                       |
| `src/telegram.ts`     | Webhook secret validation, update parsing, group allowlist and `/quota` command dispatch                       |
| `src/telegram-api.ts` | Telegram `sendMessage` request and response handling                                                           |
| `src/env.ts`          | Required secrets and upstream base URL configuration                                                           |
| `src/http.ts`         | HTTP/JSON helpers and value predicates                                                                         |

## Data flow

### Telegram query

1. `POST /telegram/webhook` checks `x-telegram-bot-api-secret-token` against `TELEGRAM_WEBHOOK_SECRET` and parses the update with Zod.
2. Only allowlisted group/supergroup messages containing `/quota` or `/quota@bot_username` are accepted.
3. The handler registers collection and `sendTelegramMessage` with `ctx.waitUntil` and acknowledges the webhook.
4. `collectSnapshots(env)` collects ZenMux subscription, ZenMux PAYG and Krill subscription data concurrently. Each provider returns normalized values or an error snapshot.
5. ZenMux requests use a per-isolate serial gate, with at least five seconds between PAYG balance request starts. Separate Worker isolates are not coordinated.
6. Individual provider requests have bounded timeouts: ZenMux uses 3 seconds and Krill uses 20 seconds. These timeouts exclude queue and collection wait time. They do not guarantee that collection and Telegram delivery finish within Cloudflare's 30-second `ctx.waitUntil()` budget after the webhook response, especially when concurrent queries queue behind ZenMux request pacing.

## Data model

- `ProviderSnapshot` is a discriminated union of `windowed`, `balance` and `error` values.
- `QuotaWindow` holds usage percentage, elapsed-window percentage, remaining time and optional stable ID, label or idle timing.
- Krill's `credit_balance_usd` includes gift credits; wallet balance is total credit minus `welfare_balance_usd`.

## HTTP routes

| Route                    | Access                                           |
| ------------------------ | ------------------------------------------------ |
| `GET /health`            | Public health response                           |
| `GET /ready`             | Public required-configuration readiness response |
| `POST /telegram/webhook` | Telegram secret header, then chat allowlist      |

Other routes return 404. JSON responses use `cache-control: no-store`.

## Storage and deployment

There are no KV or Durable Object bindings, token stores, separate relay containers or model inference jobs. `wrangler.jsonc` explicitly sets `triggers.crons` to an empty array so deployments clear existing schedules. Historical Durable Object migrations are retained with a final deletion migration so existing deployments destroy retired namespaces and their stored data. Removing the former report-state KV binding does not delete its namespace; that account resource can be retired separately after deployment.

Production releases run through GitHub Actions. Runtime credentials are Worker secret bindings; local development uses an untracked `.dev.vars`. The Worker has no OAuth login lifecycle.
