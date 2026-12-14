# AdTell Backend — Ad Server & News API

Backend service for a news platform with programmatic ad serving, real-time analytics, and full observability. Handles RSS feed aggregation, header bidding auctions, user authentication, and event tracking.

## Demo

[API Docs (Swagger)](https://adtell-api.onrender.com/docs)

## Tech Stack

**Runtime:** Fastify v5, TypeScript, Node.js 20
**Database:** MongoDB + Prisma ORM; analytics in MongoDB (TTL) or ClickHouse (`ANALYTICS_STORE=clickhouse`)
**Auth:** Argon2, JWT, HttpOnly signed cookies
**Observability:** OpenTelemetry (traces, metrics, logs), Pino
**Ads:** Custom ad server with bid auction, frequency capping, SSR creatives
**Infrastructure:** Docker, Docker Compose, Render

## Features

- **RSS Feed Aggregation** — cron-based feed sync, article extraction with HTML sanitization (DOMPurify)
- **Ad Server** — line item management, bid endpoint with filtering pipeline (size, geo, floor CPM, frequency cap)
- **Header Bidding Support** — bid/win endpoints for Prebid.js integration
- **Analytics Pipeline** — validated, rate-limited event ingestion → bounded in-memory batching → MongoDB (8-day TTL, capped row count) or ClickHouse → aggregated stats for signed-in users
- **Auth System** — Argon2 password hashing, JWT in HttpOnly signed cookies, role-based route guards
- **OpenTelemetry** — distributed tracing, HTTP/DB metrics, structured logging with correlation IDs
- **Security** — CSP, HSTS, X-Frame-Options, rate limiting, input validation (Zod)
- **SSR Pages** — server-rendered ad creation form with Tailwind CSS

## Architecture

```
src/
├── modules/              # Domain logic
│   ├── auth/             # Register, login, JWT, password hashing
│   ├── feed/             # RSS parsing, article extraction, caching
│   ├── adserver/         # Line items, bid auction, filtering pipeline
│   │   ├── service/      # create, pick (auction), filters
│   │   ├── pipeline/     # Filter chain: active, adType, floor, geo, size
│   │   ├── repo/         # Data access (line items, impressions)
│   │   └── ssr/          # Server-rendered pages
│   └── analytics/        # Event ingestion and stats (MongoDB, optional ClickHouse)
├── plugins/              # Fastify plugins (auth, jwt, cors, rate limits, headers, swagger, otel, schedule, …)
├── telemetry/            # OpenTelemetry setup, exported only when configured (see below)
├── config/               # Env validation (JSON Schema)
└── utils/                # Shared utilities
```

## Getting Started

```bash
git clone https://github.com/Opokhvalenko/addtell-parser.git
cd addtell-parser/backend
npm install
npm run prisma:generate
npm run dev
```

## Environment Variables

Copy `.env.example` and configure:

```env
DATABASE_URL="mongodb://localhost:27017/feeds"
JWT_SECRET=your-32-char-secret
COOKIE_SECRET=your-32-char-secret
APP_ORIGIN=http://localhost:5173

# Optional
CRON_ENABLE=true
CRON_FEEDS_SCHEDULE=*/10 * * * *
# Demo button of the site: an account created only for the demo, signed into without a password
DEMO_ACCOUNT_EMAIL=demo@example.com
# Pages that may embed /create-lineitem (default 'self': the site embeds it through its own domain)
FRAME_ANCESTORS='self'
# OpenTelemetry: nothing is exported unless one of the standard variables is set, e.g.
# OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example:4318 (or OTEL_TRACES_EXPORTER=console locally)
```

See `.env.example` for all available options.

### Client address for rate limits

Render passes requests on through Cloudflare and an internal hop, so the peer the app sees is a
private Render address that every request shares. The `X-Forwarded-For` chain ends with
`<who connected to Cloudflare>, <Cloudflare egress>, <Render internal>`, measured from the live
request log; Cloudflare names the first of the three in `cf-connecting-ip` and refuses requests
that send their own. The key is, in this order:

1. **Through the site:** the site's Vercel middleware adds `x-adtell-edge-secret`
   (`EDGE_PROXY_SECRET`) and the visitor's address in `x-adtell-visitor-ip`. Only with a matching
   secret, and only a public address, is that visitor the key. `X-Forwarded-For` is not read for
   it: Vercel at times passes a client's own entries on there.
2. **Otherwise:** the address Cloudflare appended, when the chain has exactly that shape and
   `cf-connecting-ip` names the same address. A client can only add entries to the left of it.
   Through the site this is a Vercel address that many visitors share.
3. **Otherwise** (local runs, health checks, an odd chain): the peer, as before.

`TRUST_PROXY_HOPS` stays 1: with 2 the peer becomes the Cloudflare egress and step 2 falls back to
it. IPv6 addresses are counted per /64. The request log shows `remoteAddress`, `clientIp` and
`forwardedShape` (the chain as address classes, no addresses). A header that came but was not used
(no secret set here, a wrong one, a bad visitor header, `cf-connecting-ip` with a chain of another
shape) is logged as a warning at most once an hour per reason, with `rejectedSinceLastWarning`:
after a drift that count is large.

The secret is set in two dashboards and must be equal: Render (`EDGE_PROXY_SECRET`) and Vercel
(Production env, same name). It is never in git. To rotate without a gap: on Render, move the old
value to `EDGE_PROXY_SECRET_PREVIOUS` and put the new one into `EDGE_PROXY_SECRET`; redeploy
Vercel with the new value; then remove (or empty) `EDGE_PROXY_SECRET_PREVIOUS` on Render.

## API Endpoints

### Health
- `GET /health` — server and database status

### Auth
- `POST /api/auth/register` — create user (Argon2 hash)
- `POST /api/auth/login` — login (JWT in HttpOnly cookie)
- `POST /api/auth/logout` — clear session
- `POST /api/auth/demo` — session of the `DEMO_ACCOUNT_EMAIL` account (404 when not configured); at most 100 live demo sessions; each sign-in puts back the demo account's 5 sample ads (one per slot size, one paused) and removes visitor ads older than 2 hours
- `GET /api/auth/me` — current user (requires auth)

### Feed
- `GET /api/feed` — news feed (cached, RSS parsed)
- `GET /api/article/:id` — public: the article of a feed item with sanitized HTML. Only items the feed serves (fresh, from a configured source); the server fetches the item's stored link, never a URL from the caller. 400 bad id or unsafe link, 404 not a feed article, 429 over `ARTICLE_RATE_LIMIT_MAX` per minute (default 30), 503 over `ARTICLE_MAX_IN_FLIGHT` fetches at once (default 8), 502 the site failed
- `GET /api/article?url=...` — the same for signed-in users by URL; only the link of a served feed item (404 otherwise), with the same limits (own per-client counter, shared fetch cap). Kept until the site uses `/article/:id`

### Ad Server
- `POST /api/adserver/line-items` — create a line item (JSON, requires auth)
- `POST /api/ads/lineitems` — the same from the "Create ad" form (multipart, optional image, requires auth)
- `GET /api/bid?size=300x250&type=banner` — public: the best line item for a slot (filtering pipeline, frequency cap per visitor)
- `GET /create-lineitem` — the server-rendered "Create ad" form (requires auth)

### Analytics
- `POST /api/analytics/events` — public: a batch of up to 50 events, body ≤ 64 KB (schema-validated, rate-limited per IP). Only `pageLoad` and the 12 relayed Prebid events are stored, with strings cut to fixed byte budgets; a global budget (`ANALYTICS_GLOBAL_EVENTS_PER_MINUTE`) and a stored-row cap (`ANALYTICS_MAX_STORED_EVENTS`) bound the collection. Dropped events still get `204` and are counted in `analytics_events_dropped_total{reason}`
- `GET /api/analytics/summary` — public: site-wide audience totals of the last 7 days (cached)
- `GET /api/analytics/stats?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=day,event,adapter&metrics=count,wins,cpmAvg` — requires a session, range ≤ 90 days

## Docker

```bash
docker compose up -d
```

Starts MongoDB (replica set), ClickHouse, and backend.

## Scripts

```bash
npm run dev            # Dev server with hot reload + pino-pretty
npm run build          # TypeScript + Tailwind CSS, from an empty dist/
npm start              # Production server
npm test               # Run tests (Node.js test runner)
npm run lint           # Biome check
npm run prisma:generate # Generate Prisma client
npm run db:push        # Push schema to MongoDB and restore the TTL indexes it drops
                       # (another host than localhost: npm run db:push -- --yes)
npm run test:db        # Local Mongo replica set for tests and dev (port 27019)
```

Use `db:push`, not the raw `prisma:push`: `prisma db push` drops the TTL indexes Prisma cannot
declare, and old impressions, analytics events and refresh tokens are then kept until the next
server start.

## License

MIT
