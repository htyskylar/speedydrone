# SpeedyDrone Retail Operations HQ

一个懂 SpeedyDrone 日常业务的 **CRM + ERP 经营后台**。第一层让团队看清客户、钱、货、网站和员工手上的工作；第二层让 AI 根据这些真实记录提出下一步，把事情交给合适的人，并在做完以后看结果。

An internal back office for a drone retailer (Toronto + Vancouver stores, Mississauga warehouse) that puts CRM, orders & cash, purchasing & stock, the website and staff work on **one connected record**, so anyone can follow a single piece of business — *customer email → model → which store has it → who replies → quote → order → payment/refund → bank* — and finish it.

> Out of the box HQ runs on **demo data** (fictional people and companies, `example.*` emails, illustrative prices). Add Shopify and Gmail credentials to switch to your real data — see [Connecting Shopify and Gmail](#connecting-shopify-and-gmail).

## Run it

Requires Node.js 22.5+ (uses the built-in `node:sqlite`; no native modules).

```bash
npm install
npm run dev          # http://localhost:3000 — loads demo data on first start
npm test             # 31 tests: business logic on demo data + Shopify/Gmail sync against fake APIs
npm run seed         # wipe and rebuild the demo data
npm run engine       # run the AI layer once from the command line
```

Use the **“Viewing as”** switcher (bottom-left) to see HQ as the owner, a manager, sales, ops, finance, marketing or store staff — navigation and actions follow the role's permissions (editable in *Access*).

## What's inside

### Layer 1 — the information to run the business

| Module | Route | What it answers |
|---|---|---|
| Today | `/` | What's overdue, what's due in the next 15 days, what has no owner or no date — across tasks, customer replies, follow-ups, refunds, POs, quote expiries and handbook reviews. Flags “internal work done but the customer still has no answer”. Every order count says whether its data feed is current. |
| My Work | `/my-work` | A staff member's tasks and conversations; record results, report blockers, submit for review. Managers approve or return with a note. |
| Tasks & Projects | `/tasks` | Owner, due date, **done criteria**, reviewer, progress, history; projects with progress. |
| Sales Inbox & Quotes | `/inbox` | Inquiries as trackable sales records: the customer's words, whose turn it is, quote/opportunity/order links, stock for the asked-about kit, reply drafts, follow-up dates. |
| Customer 360 | `/customers` | What they bought, asked, were quoted; consent / do-not-contact; the verified journey. |
| CRM & Work Boards | `/crm` | Opportunity board by stage and who owns what. |
| Growth Results | `/growth` | Inquiries → opportunities → won → **won with cash confirmed in the bank**. |
| Orders & Cash | `/orders` | Order total vs paid vs refunded vs **net received**, and whether the bank confirms it (matched / awaiting bank feed / missing). |
| Inventory & Catalogue | `/inventory` | Stock by product, SKU, bundle and location; “can they pick up *this exact kit* at *this store* today?” |
| Purchasing & Receiving | `/purchasing` | Keeps **supplier has stock**, **we ordered it** and **the store received it** as three different states. |
| Visitor Insights | `/visitors` | Sources, landing pages, and visits verifiably linked to an inquiry. |
| Website & SEO | `/seo` | Search demand, page exposure, pages that need work. |
| Website CMS | `/cms` | Pages, menus, image alt text, drafts waiting for review (with diff). |
| Company Handbook | `/handbook` | Evidence-backed, reviewed answers (compatibility, warranty, returns, training). Only approved answers feed AI drafts. |
| Data Health | `/data-health` | How fresh each feed is — “no orders today” vs “orders not synced yet”. |
| Connections | `/connections` | Shopify and Gmail status, sync, Google sign-in for the sales mailbox, setup steps. |
| Access | `/access` | People, roles, and a role × module permission matrix. |

### Layer 2 — AI that proposes the next step

| Module | Route | What it does |
|---|---|---|
| Follow-up Autopilot | `/ai/followups` | For every open conversation: **follow up now**, **wait until the date the customer gave** (“back on Dec 8” → reminder on Dec 9), **stop chasing** because they ordered (links the order, marks the deal won), or **hand to a person** because they asked something (with grounded facts and a reply draft). Rule-based sending with contact guardrails. |
| Customer Analysis | `/ai/customers` | Customer journeys built only from provable links (same session, same email, quote referenced on an order) and who is worth contacting next. |
| Outreach | `/ai/outreach` | Segments (quoted-but-undecided, bought-then-asked-about-training, one-battery owners, ag pre-season) with the reason for each person, the talking points, **who was excluded and why**, drafts, sending and recorded outcomes. |
| AI Insights | `/ai/insights` | Findings from the records (store count ≠ system, payment not in bank, refund nobody is verifying, broken feed, customer nobody owns, task done but customer waiting, stale handbook answer …) → one-click task with owner, due date and done criteria. Approving the task resolves the insight. |
| Search & AI | `/ai/search` | Real customer questions + page traffic + search demand → decides the fix (move existing info near the price, add an FAQ, or write a comparison) → draft for review in the CMS → measures repeat questions and orders before vs after. |

## How the AI layer decides

The decision logic is deterministic and tested (`src/ai/`), so HQ works with no API key. If `ANTHROPIC_API_KEY` is set, Claude (`claude-opus-5-5`, server-side refusal fallback enabled) reads customer replies and writes drafts; the rules stay as the fallback.

**Follow-up Autopilot rules** (editable under *Follow-up Autopilot → Rules*):

| Rule | Default |
|---|---|
| Stop chasing when the customer orders | applies automatically |
| Wait when the customer gives a date | applies automatically (reminder task + paused follow-ups) |
| Customer asked something → a person replies | draft for the owner |
| Quote follow-up, consumer quotes ≤ CAD 5,000 | **sends automatically** in business hours |
| Quote follow-up, larger / B2B quotes | draft for approval |
| Follow-up without a quote | draft for approval |
| Quote expired | suggestion only (re-quote or close) |

**Contact guardrails** on every email (manual or automatic): no email to do-not-contact customers; no commercial email after an unsubscribe. Automatic emails additionally need a recorded consent basis, no open refund/complaint, no unanswered customer message, Mon–Fri 9:00–18:00, and are re-checked at send time (a reply in the meantime cancels the send).

**Email transport is a dry run by default** (`HQ_MAIL_TRANSPORT=log`): emails are recorded on the conversation and in the outbox, nothing leaves HQ.

## Design notes

- **One record, many views.** Conversations, quotes, opportunities, orders, refunds, POs, SKUs and tasks reference each other; `activity` logs every change with the customer it concerns, so a customer's timeline, a task's history and the journey all come from the same data.
- **Honest numbers.** Every count that depends on a feed carries that feed's freshness. Payments are “missing in bank” only once the bank feed has synced past the expected posting date; before that they are “awaiting bank feed”.
- **Pickup promises come only from received, unreserved stock** at that store, for that exact kit. Supplier stock and open POs are shown, but never counted.
- **Internal ≠ customer.** Approving “inventory verified” doesn't answer the customer; Today, My Work, the task and the conversation all say the customer is still waiting.
- **Verified links only.** Journeys and visitor ↔ customer links require evidence (form in the same session, email match, quote reference). Anonymous traffic stays anonymous.

## Project layout

```
src/
  server.ts            Hono web server, demo session, engine scheduler
  db/schema.sql        data model (customers → conversations → quotes → orders → payments/refunds/bank; SKUs × locations; POs; tasks; web; CMS; AI)
  db/seed.ts           demo data relative to "now"
  domain/              orders & cash, inventory, tasks, Today, data health
  ai/                  reply reading, follow-up autopilot, outbox & guardrails, journeys, outreach, content loop, insights, optional Claude client
  integrations/        Shopify Admin GraphQL sync, Gmail import/send, sync runs and settings
  pages/               one file per module (server-rendered JSX, plain HTML forms)
  ui/                  layout, shared components, task form
public/styles.css      the only stylesheet (light + dark)
test/                  business-logic tests on the demo data; Shopify/Gmail sync tests against fake APIs
```

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HQ_DB` | `data/hq.db` | SQLite file (`:memory:` for tests) |
| `HQ_TZ` | `America/Toronto` | Business time zone for “today”, due dates and business hours |
| `HQ_ENGINE_MINUTES` | `15` | How often the AI layer runs in the background (`0` = only on demand) |
| `HQ_MAIL_TRANSPORT` | `log` | `log` = dry run, `gmail` = send through the connected mailbox |
| `HQ_MODE` | auto | `demo` or `live` (live when Shopify/Google settings are present) |
| `HQ_SYNC_MINUTES` | `10` | How often Shopify and Gmail are synced (`0` = only on demand) |
| Shopify / Google settings | — | See `.env.example` |
| `ANTHROPIC_API_KEY` | — | Enables Claude for reply reading and drafts |
| `HQ_MODEL` | `claude-opus-5-5` | Claude model |
| `HQ_LLM` | — | `off` forces rules only |
| `HQ_NOW` | — | Freeze the clock (tests/demos) |

## Connecting Shopify and Gmail

HQ has two modes. **Demo** (default) runs on made-up data in `data/hq.db`. **Live** starts as soon as Shopify or Google settings are in `.env` (or with `HQ_MODE=live`) and uses a separate `data/hq-live.db`, filled only from your systems. The demo seed refuses to run against the live database.

```bash
npm run setup            # asks for the values below and writes .env (or copy .env.example)
npm run dev              # live mode; the first import starts automatically
npm run sync             # or sync from the command line (add -- --full to re-import)
```

The **Connections** page (owners and managers) shows each feed's status, has *Test* / *Sync now* buttons and the same setup steps.

### Shopify (read-only)

1. Shopify admin → **Settings → Apps → Develop apps** (opens the Dev Dashboard) → create an app, e.g. “SpeedyDrone HQ”.
2. Admin API scopes: `read_products, read_inventory, read_locations, read_customers, read_orders, read_all_orders` (the last one only for orders older than 60 days).
3. Release the version and install it on the store.
4. Put `SHOPIFY_STORE` (the `…myshopify.com` address), `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` in `.env`. HQ exchanges them for 24-hour tokens and renews them itself. A legacy custom app's `shpat_…` token also works (`SHOPIFY_ADMIN_TOKEN`).

What syncs every 10 minutes (`src/integrations/shopify.ts`, Admin GraphQL API `2026-10`; queries validated against the live store schema):

| Shopify | HQ |
|---|---|
| Locations | `locations` + one “Shopify POS — <location>” feed each, so Today's per-store counts carry their own freshness |
| Products & variants | `products`, `skus` (duplicate or missing SKUs get a unique code) |
| Inventory levels per location | `inventory_levels` — on hand, and reserved = committed + reserved |
| Customers | `customers`, with consent from email-marketing state (subscribed → granted, unsubscribed → revoked, otherwise transactional only) |
| Orders | `orders` (web → online, POS → store at its location, draft → phone), `order_lines`, `payments` (successful sales/captures only; Affirm & co. → financing), `refunds`, `shipments` with tracking |

The first import looks back `SHOPIFY_SYNC_DAYS` (365); later runs fetch only what changed. Throttling is handled; re-syncs are idempotent.

### Gmail (sales inbox)

1. Google Cloud Console → enable the **Gmail API** → OAuth consent screen (**Internal** if the mailbox is on Google Workspace) → **OAuth client ID → Web application** with redirect URI `<HQ_BASE_URL>/connections/gmail/callback`.
2. Put `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `HQ_BASE_URL` and **`GMAIL_SALES_ADDRESSES=sales@…`** in `.env`.
3. Restart, open **Connections → Connect with Google**, and sign in **as the sales mailbox**. HQ asks only for `gmail.readonly` and `gmail.send`; the refresh token is stored in the local database.

Import rules (`src/integrations/gmail.ts`): only mail to/from the sales addresses (or `GMAIL_QUERY`) is read — **HQ refuses to import until that is set**, so a personal mailbox never ends up in HQ. No-reply and notification senders are skipped. Each Gmail thread becomes a conversation; the customer is matched by email (to the Shopify customer when there is one); quoted history under replies is stripped; whoever wrote last decides whose turn it is; a new customer message reopens a closed conversation.

**Sending stays a dry run** until you set `HQ_MAIL_TRANSPORT=gmail`. Then replies, approved follow-ups and outreach go out from the first sales address, in the customer's Gmail thread, after the same contact rules. In live mode the “consumer quotes ≤ CAD 5,000” auto-send rule starts as *draft for approval*; turn it on under Follow-up Autopilot → Rules when you're ready.

### Not connected yet

| Feed | Tables | Notes |
|---|---|---|
| Bank feed | `bank_transactions` | Until then, payments show “awaiting bank feed” and bank lines can be matched by hand. |
| Supplier portal | `supplier_stock` | Availability only — never treated as our stock. |
| GA4 / Search Console / AI answer checks | `web_sessions`, `pageviews`, `form_submissions`, `search_queries`, `ai_visibility` | |

Production also needs real sign-in (e.g. Google Workspace SSO) in place of the demo user switcher.
