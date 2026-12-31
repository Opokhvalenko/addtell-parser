# AdTell Backend — Ad Server & News API

[![CI](https://github.com/Opokhvalenko/addtell-parser/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Opokhvalenko/addtell-parser/actions/workflows/ci.yml)

Backend service for a news platform with programmatic ad serving, real-time analytics, and full observability. Handles RSS feed aggregation, header bidding auctions, user authentication, and event tracking.

## Demo

- [Live site](https://adtell-react-app.vercel.app) (the frontend that uses this API, [its repository](https://github.com/Opokhvalenko/Adtell-react-app)): press **Try the demo account** to sign in to a shared demo account, no password; the session lasts 2 hours (see `POST /api/auth/demo` under [Auth](#auth)).
- [API Docs (Swagger)](https://adtell-api.onrender.com/docs)

The API runs on Render's free plan and sleeps after 15 idle minutes: the first request after that can take about a minute.

## Tech Stack

**Runtime:** Fastify v5, TypeScript, Node.js 22 (≥ 22.15)
**Database:** MongoDB + Prisma ORM; analytics in MongoDB (TTL), ClickHouse (`ANALYTICS_STORE=clickhouse`) or Tinybird (`ANALYTICS_STORE=tinybird`, the live site); optional Upstash Redis (`ioredis`) as the second cache level of the Tinybird reads
**Auth:** Argon2, JWT, HttpOnly signed cookies
**Observability:** OpenTelemetry (traces, metrics, logs), Pino
**Ads:** Custom ad server with bid auction, frequency capping, SSR creatives
**Infrastructure:** Docker, Docker Compose, Render

## Features

- **RSS Feed Aggregation** — cron-based feed sync, article extraction with an allow-list HTML sanitizer (tags, attributes, URL schemes)
- **Ad Server** — line item management, bid endpoint with filtering pipeline (size, geo, floor CPM, frequency cap)
- **Header Bidding Support** — a bid endpoint for Prebid.js integration (no win notification route)
- **Analytics Pipeline** — validated, rate-limited event ingestion → bounded in-memory batching → MongoDB (8-day TTL, capped row count), ClickHouse or Tinybird → aggregated stats for signed-in users, CSV export and per-user saved views (slice templates)
- **Auth System** — Argon2 password hashing, JWT in HttpOnly signed cookies, deny-by-default session check (a route is public only when marked so; static files and the API docs excepted)
- **OpenTelemetry** — traces (HTTP requests with their Prisma queries), request metrics, Pino logs with trace ids; production sends them to Grafana Cloud with personal data stripped (see Observability)
- **Security** — CSP, HSTS, X-Frame-Options, rate limiting, input validation (TypeBox schemas, Ajv); see [Security: accepted trade-offs](#security-accepted-trade-offs)
- **SSR Pages** — server-rendered ad creation form with Tailwind CSS

### Security: accepted trade-offs

- **Access tokens are not revoked.** An access token is a JWT valid 15 minutes; a demo session is an access token only, valid 2 hours. Tokens are not stored: logout revokes the refresh token and clears the cookies, but a copied access token works until it expires. The token carries the user id and email.
- **Bearer is accepted too.** `Authorization: Bearer` works as well as the session cookie (API clients, Swagger).
- **Passwords:** 8–128 characters, no strength rules. There is no password change or reset and no email verification: out of scope for this demo.
- **Per-email login limit:** 10 tries in 15 minutes per email (`AUTH_EMAIL_RATE_LIMIT_MAX`), so anyone can block sign-in for an address for up to 15 minutes. The demo account signs in through `/api/auth/demo` without a password, so this limit does not affect it.
- **Shared limits:** requests to unknown paths and requests the session check refuses share one limit per client (60 a minute, `ANON_RATE_LIMIT_MAX`). Login and register share one limit across all clients (60 a minute, `AUTH_GLOBAL_RATE_LIMIT_MAX`; demo sign-in is not in it), so a few addresses can hold up password sign-in and registration for everyone for up to a minute. At most 2 password hashes run at once with 20 waiting (`HASH_CONCURRENCY`, `HASH_QUEUE_MAX`); past that the answer is 503 with `Retry-After`.
- **Cookies:** the visitor cookie `uid` (set only by `/api/bid`, for the frequency cap) is `SameSite=None; Secure` in production, so it is also sent when the bid call is cross-site; the session cookies are `SameSite=Lax`.
- **Inline style in ads.** HTML creatives keep the `style` attribute, and the server's HTML pages allow `style-src 'unsafe-inline'`: the form through the server's own policy, `/docs` through Swagger UI's (`staticCSP`, in every environment, with only `'unsafe-inline'` added to `style-src`; scripts stay `'self'` with `script-src-attr 'none'`); API responses themselves send `default-src 'none'`. The site draws ads in a sandboxed iframe; any other consumer of `adm` should do the same, since style can still overlay content.

## Architecture

```
src/
├── modules/              # Domain logic
│   ├── auth/             # Register, login, JWT, password hashing
│   ├── feed/             # RSS parsing, article extraction, caching
│   ├── adserver/         # Line items, bid auction, filtering pipeline
│   │   ├── service/      # create, manage, quota, pick (auction), bid-response
│   │   ├── pipeline/     # pipeline.ts runs the registered filters per line item (first accepted wins); index.ts registers active, adType, size, geo, floor, frequency cap (last)
│   │   ├── repo/         # Data access (line items, frequency counters)
│   │   └── ssr/          # Server-rendered pages
│   ├── analytics/        # Event ingestion and stats (MongoDB, ClickHouse or Tinybird; Redis cache)
│   └── saved-views/      # Saved analytics views per user (slice templates)
├── plugins/              # Fastify plugins (auth, jwt, cors, rate limits, headers, swagger, otel, schedule, …)
├── telemetry/            # OpenTelemetry setup, exported only when configured (see below)
├── config/               # Env validation (JSON Schema)
└── utils/                # Shared utilities
```

## Getting Started

### Local development

```bash
git clone https://github.com/Opokhvalenko/addtell-parser.git
cd addtell-parser
npm install
npm run prisma:generate
npm run dev:db         # local MongoDB replica set on localhost:27018 (Docker), data kept
cp .env.example .env   # then fill in JWT_SECRET and COOKIE_SECRET
npm run db:push        # collections, unique and TTL indexes on the local database
npm run dev
```

The app never writes to a remote database by accident: outside `NODE_ENV=production` it refuses
to start unless every `DATABASE_URL` host is `localhost`, `127.0.0.1` or `[::1]`, and prints
`failed to start: DATABASE_URL must point to a local database outside production (got host=…)`.
Keep the production URL out of `.env`, and never set `NODE_ENV=production` there (the Dockerfile
sets it for the deployed app). This also holds for `npm start` locally: without `NODE_ENV` it is
development. With `npm run dev` the line goes to stderr and `tsx watch` then waits for a file
change: fix `.env` and restart.

`npm run dev:db` is safe to run again: it starts the existing `adtell-dev-mongo` container and
keeps its data. The port is bound to 127.0.0.1 only (for a container the script created; a
hand-made `adtell-dev-mongo` is started as it is). To start from an empty database:
`docker rm -f adtell-dev-mongo && docker volume rm adtell-dev-mongo adtell-dev-mongo-config`.
The test database (`npm run test:db`, port 27019) is a separate, throw-away container.

### Production one-offs

The write scripts (`db:push`, `seed:demo-ads`, `prune:legacy-images`,
`migrate:lowercase-emails`) refuse a non-local database unless `--yes` is passed. To run one
against production, put the URL in the shell for that run only, never in a file:

```bash
read -rs DATABASE_URL && export DATABASE_URL   # paste the URL from Render; not echoed or kept in history
npm run db:push -- --yes
unset DATABASE_URL
```

A variable set in the shell wins over `.env` (`--env-file-if-exists` does not override it).

## Environment Variables

Copy `.env.example` and configure:

```env
DATABASE_URL="mongodb://localhost:27018/adtell_dev?replicaSet=rs0&directConnection=true"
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
# OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example/otlp (or OTEL_TRACES_EXPORTER=console locally)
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
it. IPv6 addresses are counted per /64. The request log shows `remoteAddress` and `clientIp` cut
to their network (IPv4 to its /24, `203.0.113.0`; IPv6 to its /48), enough to see one network behind a
flood, not one person, and `forwardedShape` (the chain as address classes, no addresses). The limits
count the full address. A header that came but was not used
(no secret set here, a wrong one, a bad visitor header, `cf-connecting-ip` with a chain of another
shape) is logged as a warning at most once an hour per reason, with `rejectedSinceLastWarning`:
after a drift that count is large.

The secret is set in two dashboards and must be equal: Render (`EDGE_PROXY_SECRET`) and Vercel
(Production env, same name). It is never in git. To rotate without a gap: on Render, move the old
value to `EDGE_PROXY_SECRET_PREVIOUS` and put the new one into `EDGE_PROXY_SECRET`; redeploy
Vercel with the new value; then remove (or empty) `EDGE_PROXY_SECRET_PREVIOUS` on Render.

The visitor's country for ad targeting comes the same way: the middleware adds
`x-adtell-visitor-country` (the edge's geolocation, ISO alpha-2). It counts only next to a matching
secret and only as two letters A–Z (lower case is upper-cased); anything else, a direct request
included, is `unknown`. The secret proves the request came through the site, not who wrote the
header: the middleware must delete a client-sent `x-adtell-visitor-country` before adding its own (`src/utils/visitor-country.ts`). A line item targeted at countries is
served only to a visitor from one of them, so with `unknown` only untargeted line items are served.
Cloudflare's `cf-ipcountry` is not used: through the site it names Vercel's region.

## API Endpoints

A request, body included, has 60 s to arrive, else 408 (Node looks every 30 s, so a stuck one closes after 60–90 s).

JSON request bodies: a text that becomes an infinite number in a number field (`"Infinity"`, `"-Infinity"`, `"1e400"`: Ajv converts it and then skips `minimum` / `maximum`) is a 400 `Numbers must be finite` before the handler runs, so nothing of that request is stored (the value is never repeated). The exception is the literal `1e400` in a number field: the schema refuses it first, with its own 400 text. On a route without a body schema the literal, and a body nested deeper than 32 levels, get the `Numbers must be finite` 400 (`src/plugins/finite-numbers.plugin.ts`). A string field turns the literal `1e400` into the text `"Infinity"`; unknown keys are dropped by the schema. The multipart line item form reads its numbers itself and refuses an infinite one with its own 400.

### API docs

`/docs` (Swagger UI) and `/docs/json` (the OpenAPI spec) are public on purpose: this is a portfolio API. They list routes and schemas only, never data or secrets. Auth is the signed session cookie set by `/api/auth/login` (`cookieAuth`; `Authorization: Bearer` is accepted too), so «Try it out» on a protected route works only in a browser that holds a session on the API's own domain. Routes marked public in the code need no auth in the spec. Unset, both flags are on in development and off in production; the demo host sets `SWAGGER_ENABLE=true` and `SWAGGER_UI=true`. `SWAGGER_UI=false` removes `/docs`, `/docs/json` and `/docs/yaml`; `SWAGGER_ENABLE=false` also skips building the spec. Only `true` (any case) turns a flag on. In production the spec's server URL is `PUBLIC_URL` (its origin), never the request's host: Render's proxy is trusted and passes on whatever `X-Forwarded-Host` a client sends. With the docs UI on, production refuses to start unless `PUBLIC_URL` is an `https` URL. Elsewhere the server URL comes from the request, so a local server on any port documents itself (a host open to the internet must therefore run with `NODE_ENV=production`); the served spec carries `Vary: Host, X-Forwarded-Host, X-Forwarded-Proto` and `Cache-Control: no-store` for that reason.

### Health

- `GET /health` and `GET /api/health` — one handler: server and database status (Render probes `/api/health`; the Docker `HEALTHCHECK`, the FE deploy check and the `deploy` job of CI use `/health`); on Tinybird `checks.tinybird` comes from the app's own writes (a failed write marks it down until the next success or 15 min), never from a call to Tinybird. `checks.ttl` is there only when a TTL index (the automatic deletion of old rows) could not be made or checked at the start: `status` is then `degraded`, still 200. The reason is one ERROR line in the log of that start, and it stays until the next start
- `GET /health/db` — the database only: `{ status, timestamp }`, 200 or 503. `/health` stays 200 (`degraded`) while anything else works; this one does not. Both read one result, kept `HEALTH_CACHE_MS` (2 s), so calls do not ping the database more often

### Auth

- `POST /api/auth/register` — create user (Argon2 hash)
- `POST /api/auth/login` — login (JWT in HttpOnly cookie)
- `POST /api/auth/refresh` — new access and refresh tokens from the refresh cookie (valid 7 days, stored as a hash, rotated on every use; a reused old token revokes every session of the user, but one revoked less than 30 s ago, as a rule by another tab, answers 409 and leaves the cookies alone); no body; 401 without a valid refresh token; 403 when a page of another site sent it (`Sec-Fetch-Site: cross-site`), the cookies stay
- `POST /api/auth/logout` — revoke the refresh token and clear the session cookies; the same 403 for another site
- `POST /api/auth/demo` — session of the `DEMO_ACCOUNT_EMAIL` account (404 when not configured): an access token only, valid 2 hours, no refresh token and nothing stored; after 2 hours the visitor presses the demo button again; each sign-in puts back the demo account's 5 sample ads (one per slot size, one paused) and removes visitor ads older than 2 hours
- `GET /api/auth/me` — current user (requires auth)

### Feed

- `GET /api/feed` — news feed (cached, RSS parsed). `updatedAt` is when the feed was last collected (absent until the first collection has finished). `?force=1` collects the feed now instead of reading the stored items, at most once a minute per feed for all callers and the cron job together: parallel calls share one fetch, and inside the minute, or when the source fails, the answer is the stored items with their old `updatedAt` (502 when nothing is stored). A plain read of a feed with nothing stored collects it whatever the minute. Any other `force` is a 400. Only items with an `http` or `https` link of at most 2048 characters are stored, and `content` is text only: HTML with one `<p>` per line, escaped, without attributes, links or pictures (`feedText.ts`); it is absent when the item has no text or is over 20 000 characters, 500 elements, 1000 nodes, 500 attributes or 64 levels. Every item has `image`: an absolute `https` URL of the story's picture (≤ 2048 characters, no credentials), or `null`. The picture comes from the RSS item (`media:content`, `media:thumbnail`, an image `enclosure`) or, when it has none, from a background image lookup after each sync: up to `FEED_IMAGE_LOOKUPS` story pages per feed per refresh (default 20, `0` = off), 3 at a time, through the same SSRF-guarded fetch as articles, reading only the `<head>` (≤ 512 KB, 5 s) for `og:image`, `og:image:secure_url` or `twitter:image`. The lookup never delays an answer: pictures show up on a later read. A failed page is tried again no sooner than 1 hour later, at most 3 times; the server never downloads the image itself
- `GET /api/feed-images/:id` — public: a 302 to the picture of a feed item, the same address as its `image` in `/api/feed`, cached for 5 minutes. The server does not request the picture. An unknown or expired item, an item without a picture, and an address with a `?`, an encoded character or a capital letter get one `404` that is never cached. At most 300 a minute per address
- `GET /api/article/:id` — public: the article of a feed item with sanitized HTML. The HTML keeps headings, paragraphs, lists, quotes, code, images, links and data tables (`th` and `td` with `colspan` / `rowspan` from 2 to 100); a layout table is unwrapped, a `div` with text only becomes a paragraph, and navigation, short breadcrumbs, "Edit this page" links, diagram sources, Hacker News "reply" links and empty list items are left out. When the page names one element as the text of its story (`itemprop="articleBody"` or a class such as `prose`, `entry-content`) and it holds at least 200 characters and 75 % of the text, the short pieces, asides, link lists and small pictures around it are left out too; headings and a `<p class="subtitle">` before it, pictures, tables, code and whole sentences stay (`articleBody.ts`). Whitespace stands at every block and button edge and between two links that touch with a letter or digit on both sides (not inside `<pre>`), so words are not glued together (`articleFates.ts`, `articleBoilerplate.ts`, `articleBlocks.ts`, `articleLinks.ts`). Only items the feed serves (fresh, from a configured source); the server fetches the item's stored link, never a URL from the caller. A parsed article is kept in memory for `ARTICLE_CACHE_MS` (default 10 min; at most 20 stories, none over 500 000 characters), and readers who open one story at the same time share one parse, because a parse takes seconds of CPU on a small instance. The parse runs in one worker thread (`src/modules/feed/articlePool.ts`), loaded when the server starts listening, one story at a time, so it does not block other requests; a parse past 20 s or over the worker's 256 MB heap fails with 502 and the worker is replaced. A failed site is not kept. 400 bad id or unsafe link, 404 not a feed article, 429 over `ARTICLE_RATE_LIMIT_MAX` per minute (default 30), 503 over `ARTICLE_MAX_IN_FLIGHT` parses at once (default 8), 502 the site failed, answered something other than HTML (`content-type` not `text/html` / `application/xhtml+xml`; none counts as HTML), or sent a page over the parse limits: 50 000 elements or 512 levels of nesting (`src/utils/html-limits.ts`; real pages have under 17 000 and 40). The story-image lookup applies the same limits and finds no picture past them
- `GET /api/article?url=...` — the same for signed-in users by URL; only the link of a served feed item (404 otherwise), with the same limits (own per-client counter, shared parse cap and article cache). The site no longer uses it: it reads `/api/article/:id`

### Ad Server

- `POST /api/adserver/line-items` — create a line item (JSON, requires auth)
- `GET /api/adserver/line-items` — `{ items, limit }`: the caller's own line items, newest first (ties by id), at most 1000, and how many ads an account can have when each has its own creative, as the form makes them: the lower of `MAX_LINE_ITEMS_PER_USER` and `MAX_CREATIVES_PER_USER` (requires auth)
- `PATCH /api/adserver/line-items/:id` — body `{ active }`: pause or resume one of the caller's line items (requires auth)
- `DELETE /api/adserver/line-items/:id` — delete one of the caller's line items → `204` (requires auth). For both: another user's id, an unknown id and a malformed id all get the same `404`
- `GET /api/adserver/line-items/:id/preview` — `{ html, w, h }`: the markup and size of one of the caller's own HTML ads, the same as `adm`, `w` and `h` of `/api/bid` (requires auth). Looking is not a view: no frequency cap, no Stats event. Another user's ad, an unknown or malformed id and an ad without HTML all get the same `404`. At most 120 a minute per address
- `GET /api/creative-images/:key` — public: a stored picture of an ad by its random key (404 when unknown); the ad markup points at it
- `POST /api/ads/lineitems` — the same from the "Create ad" form (multipart, optional image, requires auth)
  - HTML creatives: at most 20 000 characters, sanitized by DOMPurify to a small allowlist of tags. Before that the markup is parsed as DOMPurify's jsdom parses it (scripts off) and refused with 400 past 500 nodes (elements, text and comments), 64 levels of nesting, 500 attributes or 40 000 attribute characters (`MAX_CREATIVE_NODES`, `MAX_CREATIVE_DEPTH`, `MAX_CREATIVE_ATTRS`, `MAX_CREATIVE_ATTR_CHARS` in `src/modules/adserver/creative.ts`): the HTML spec re-creates open formatting elements in every new paragraph, so 11 KB of markup could otherwise build 157 000 elements, and DOMPurify's cost of unwrapping a disallowed tag grows with the square of its children, text and comments included (20 000 characters of `<x>` and `a<!>` took 7 s or more). The check runs before the line item cap, so a refused request never prunes the demo account's ads
  - Pictures of a new ad: at most 2400 px on each side (`MAX_CREATIVE_SIDE_PX`), for the uploaded file and for `<img src="data:image/…;base64,…">` in the HTML → `400`. Inline pictures the server cannot read and pictures at `https` addresses are not checked, and ads stored earlier keep working
  - Caps: `MAX_LINE_ITEMS_PER_USER` and `MAX_CREATIVES_PER_USER` (20 each) per account → `409`; `MAX_STORED_CREATIVES` (1000) for all accounts together → `503`, because pictures are stored in the free 512 MB database and accounts are free to open. The demo account is held by its own caps only: its oldest ads make room. Delete ads through the API, not as rows in the database: MongoDB does not remove their pictures, and pictures whose creative is gone take space and count once pictures outnumber creatives (`npm run prune:legacy-images -- --apply` removes them; `--yes` too for a remote database)
- `GET /api/bid?size=300x250&type=banner` — public: the best line item for a slot (filtering pipeline, country from the site's edge header, frequency cap per visitor). A `geo` in the query is a 400 `geo is set by the server`. With `floorCpm` (≥ 0) only line items whose bid price reaches the floor take part; the bid price is the `cpm` of the answer: `maxCpm`, else `minCpm`, else 0 (so `floorCpm=0.5` serves a 1.2–2.4 item at 2.4, `floorCpm=2.41` does not). Frequency cap: a line item with `frequencyPerDay` N is served to one visitor (the signed `uid` cookie) at most N times per window of `FREQUENCY_WINDOW_HOURS` counted from the Unix epoch (24 h, the default, is a UTC day: a cap-1 ad seen at 23:59 UTC can be seen again at 00:01). Each served bid raises one counter document `FrequencyCounter` `{ _id: "<uid>:<lineItemId>:<window>", n, expiresAt }` in one conditional update (`n < N`), so parallel bids of one visitor never pass the cap; the counter expires at its window end (TTL index on `expiresAt`). Uncapped line items read and write nothing. A budget across all visitors bounds only new counters: `IMPRESSION_GLOBAL_PER_MINUTE` (600) a minute and `IMPRESSION_MAX_STORED` stored (200 000 ≈ 43 MB). A visitor already at the cap stays capped whatever the budget; parallel first bids of one visitor each take a unit of the budget, though one creates the counter, and those the budget refuses are served uncounted; beyond the budget a new visitor is served uncounted, so the cap is best-effort until there is room again. While the stored count cannot be read no counter is created, the skips count as `stored_cap` and `adserver: could not count frequency counters, none created` is logged. A failed counter update or read serves the ad uncounted (skip `error`, `adserver: frequency counter failed, ad served uncounted` logged at most once a minute). Budget skips are logged at most once a minute (`adserver: impressions served but not counted`); all skips are counted in `adserver_impressions_skipped_total{reason}` (`rate`, `stored_cap`, `error`)
- `GET /create-lineitem` — the server-rendered "Create ad" form (requires auth)

### Analytics

- `POST /api/analytics/events` — public: a batch of up to 50 events, body ≤ 64 KB (schema-validated, rate-limited per IP). Only `pageLoad`, `adModuleLoad` (the page's ad module finished loading) and the 12 relayed Prebid events are stored, with strings cut to fixed byte budgets and page addresses without `?…` and `#…`; a global budget (`ANALYTICS_GLOBAL_EVENTS_PER_MINUTE`, of which one address gets at most a half) and, on MongoDB and ClickHouse, a stored-row cap (`ANALYTICS_MAX_STORED_EVENTS`) bound the collection. Dropped events still get `204` and are counted in `analytics_events_dropped_total{reason}` (`unknown_event`, `rate`, `stored_cap`, `client_share`, `buffer`, `write_failed`: the store refused a batch, which and the rest of that flush are lost)
- `GET /api/analytics/summary` — public: site-wide audience totals of the last 7 days; `bids` = `max(bidResponse events + own ad server wins, wins)`, so `bids ≥ wins` always (the clamp also hides `bidResponse` events lost on the way) (cached; on a failed read the last good totals of the same UTC day are served; 503 when there are none)
- `GET /api/analytics/stats?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=…&metrics=…` — requires a session, range ≤ 90 days (events are kept 8 days). Any other query key, a key given twice, or a bad value (an infinite number such as `Infinity` or `1e400` included) is a 400 before any read (the text never repeats the input).
  - `groupBy`: comma list of `day`, `hour` (UTC hour start, `2026-12-27T14:00Z`), `event`, `adapter`, `creativeId`, `cpm` (the CPM rounded half up to cents; no price = 0); `metrics`: `count`, `wins`, `bids`, `cpmAvg`. Case-sensitive, duplicates removed, an absent or empty list means `day` / `count`. Each row: the slices in request order, then the metrics; rows ordered by the slices (the tuple is unique).
  - `bids` = `bidResponse` events + wins of the own ad server (`bidWon` with `adapter=adtell`, which never sends a `bidResponse`), a raw count: one row can show `wins > bids` (a lost or earlier `bidResponse`); the `bids ≥ wins` guarantee is in `/summary`.
  - Filters (AND, one value each): `event` (an event name), `adapter` (1–64), `creativeId` (1–128), exact and case-sensitive; `cpmMin` / `cpmMax` (0–1000, inclusive, on the rounded CPM, `cpmMin ≤ cpmMax`).
  - Old mode (no `page`, no `pageSize`): a JSON array of at most `limit` rows (1–1000, default 100), as before.
  - Paged mode (`page` 1–10 000 and/or `pageSize` 1–1000, defaults 1 / 100; not with `limit`; `page × pageSize` ≤ 100 000): `{ rows, page, pageSize, totalRows, totals }`; `totals` has the requested metrics over all matching rows (`cpmAvg` = win CPMs over wins, `null` without wins). One read per page; a page past the end returns `rows: []` with the real totals at the cost of a second read (that read is cached, so another past-the-end page of the same range, slices, metrics and filters does not repeat it). On a range that includes today each page is cached on its own, so two pages read at different moments can differ in `totalRows` / `totals`, and new groups can shift a row to the next page; a closed range (`to` ≤ yesterday) is stable.
  - Equal queries are cached for `ANALYTICS_STATS_CACHE_MS` (default 60 s); every filter and the page are part of the key. On Tinybird: 429 over `ANALYTICS_STATS_RATE_LIMIT_MAX` per minute per client (default 20, one count for `/stats` and the export together), 503 once today's stats reads are spent, or once one address has used its third of them (cached answers still come). No `HEAD`
- `GET /api/analytics/stats/export?from=…&to=…&groupBy=…&metrics=…&limit=…&format=csv` — requires a session; the same keys, filters, cache, read share and limits as `/stats` in the old mode (paging keys are a 400), as a CSV file (`text/csv`, UTF-8 BOM so Excel reads it, CRLF, `attachment; filename="stats_<from>_<to>.csv"`). Columns: the group keys, then the metrics, in request order; no rows → the header row only. Text cells that a spreadsheet would run as a formula (`= + - @`, tab, CR) start with `'`; control characters become `U+FFFD`. `X-Row-Limit-Reached: true` when the file has `limit` rows (there may be more). Errors stay JSON. No `HEAD`

### Saved views (stats slice templates)

Each signed-in user keeps named slices of the stats grid (spec 32). A view is `{ id, name, groupBy, metrics, createdAt, updatedAt }`; `groupBy` is 1–6 of `day, hour, event, adapter, creativeId, cpm`, `metrics` is 0–4 of `count, wins, bids, cpmAvg`, no repeats, order kept; filters are not stored. All four routes require a session.

- `GET /api/analytics/saved-views` — `{ items }`, oldest first (ties by id)
- `POST /api/analytics/saved-views` — body `{ name, groupBy, metrics }` → `201`
- `PUT /api/analytics/saved-views/:id` — the same body, a full replace → `200`
- `DELETE /api/analytics/saved-views/:id` → `204`

Rules: the name is trimmed and stored in NFC, 1–60 characters, with at least one visible character and no control, zero-width (so no joined emoji sequences and no ZWJ/ZWNJ), bidi, private-use, blank-filler or broken (lone surrogate) characters (`400`). One name per user, case and the kind of space ignored (`409`; a unique index, created at startup, holds under parallel saves). At most `MAX_SAVED_VIEWS_PER_USER` views (2–100, default 20; `409` with a limit message; the count is checked again after the save, so parallel saves cannot pass the cap: a save that finds itself over it removes itself and gets the same `409`; on the demo account the oldest visitor views make room instead, and demo saves in one instance run one at a time; after a database error in that check the row is removed too; if that removal fails as well, it is logged and the row can stay until the user deletes a view). Another user's id, an unknown id and a malformed id all get the same `404`. Writes: `AD_CREATE_RATE_LIMIT_MAX` per minute per client on each route (`429`). Views never read analytics data, so they cost no Tinybird read.

Demo account: every demo sign-in puts back the 2 sample views («Daily auctions», «Wins by adapter») and removes visitor views not changed for 2 hours; at the cap a new view replaces the oldest visitor view, never a sample.

### Analytics on Tinybird

The live site stores analytics in [Tinybird](https://www.tinybird.co) (free plan). Its limits shape the code:

- **1,000 requests a day** for the whole organization; reads count (SQL), Events API writes do not. Reads are split into two daily shares counted in memory per process: the summary (`TINYBIRD_DAILY_SUMMARY_READS`, default 300; the summary cache is at least 5 min there, ≤ 288 reads a day) and `/stats` (`TINYBIRD_DAILY_STATS_READS`, default 300; one address gets at most a third of it). The start refuses shares above 700 in total, leaving 300 for restarts, the CLI and the UI. A failed read is kept for 60 s, so an outage does not spend a read per request. `/metrics` shows `analytics_read_budget_used{share}`.
- **10 GB storage.** Rows are kept 8 days (TTL in the datafile) and are at most 2.3 KB, so the start refuses an `ANALYTICS_GLOBAL_EVENTS_PER_MINUTE` whose worst case passes 6 GB (about 226 a minute; Render uses 200).
- **Writes** go to the Events API (`/v0/events`, NDJSON) with the append token; **reads** go to the ClickHouse HTTP interface with the read token and `param_*` query parameters. A reply that reports quarantined rows counts as a failed write. Errors carry only the operation and the HTTP status, never a token, a URL or a reply body.
- There is no fallback to MongoDB: a missing token stops the start.
- Not used on Tinybird: `ANALYTICS_MAX_STORED_EVENTS` (counting rows would be a counted read each time; the per-minute budget and the storage check bound it instead) and `ANALYTICS_RETENTION_DAYS` (the TTL is in the datafile). Render sets `ANALYTICS_FLUSH_MS=10000`, so writes are batched.
- `checks.tinybird` in `/health` shows only whether writes work; a wrong read token or SQL URL shows as 503 on `/stats` and `/summary`, not there.
- `/stats` on Tinybird answers 503 for any failed read (an outage, Tinybird's 429 or a spent share); the reason goes to the log.

Variables (names only; values live in Render): `ANALYTICS_STORE=tinybird`, `TINYBIRD_APPEND_TOKEN`, `TINYBIRD_READ_TOKEN`, optional `TINYBIRD_API_URL`, `TINYBIRD_SQL_URL` (https only, no credentials, query or fragment), `TINYBIRD_DATASOURCE`, the two read shares, `ANALYTICS_STATS_CACHE_MS`, `ANALYTICS_STATS_RATE_LIMIT_MAX`.

### Redis cache (optional)

On Tinybird the analytics reads (`/stats`, `/stats/export`, `/summary`) have two cache levels: the
memory cache of each process, then [Upstash](https://upstash.com) Redis (free tier), which survives
a restart and Render's sleep after 15 idle minutes. Without `REDIS_URL` the app works exactly as
without Redis; on MongoDB and ClickHouse Redis is not used (no read limit to save).

- **Read-through.** A memory miss asks Redis (`GET`); a value loaded less than
  `REDIS_CACHE_FRESH_MS` ago (default 30 min, longer than the sleep) is served, else Tinybird is
  read and the value written back (`SET … PX`, not awaited by the request). The oldest number a
  visitor can see is that freshness plus the memory cache time: 31 min for a `/stats` range that
  has ended, 35 min for the summary.
- **Stats ranges not yet ended.** New events still fall into a range that has not ended yet
  (its last day is today or later) or ended less than 60 s ago (`LATE_EVENT_MARGIN_MS`: late
  flushes and one read). Rows loaded then are fresh for 5 min (`REDIS_OPEN_FRESH_MS`, or `REDIS_CACHE_FRESH_MS` if lower),
  so the oldest number is 6 min, and two groupings of today disagree for at most that long.
  Open or not is decided by when the rows were loaded, not by when they are asked: rows loaded
  at 23:58 stay short-lived after midnight. An empty result of such a range is not written to
  Redis (the first event may come any second), only kept in memory; an empty ended range is
  written. The key's TTL stays `REDIS_CACHE_FRESH_MS`.
- **Keys** `adtell:<NODE_ENV>:v2:tinybird:stats:<sha256 of the query>` (TTL = the freshness) and
  `…:summary:<UTC day>` (TTL 26 h). Each is stored as `{ at, value }`. Bump `v2`
  (`REDIS_VALUE_VERSION` in `src/modules/analytics/redis-values.ts`) by hand when the shape or the
  aggregation of the rows or the summary changes. Values read back are checked (the query's
  columns and row limit, the summary's fields and days); anything else is a miss and gets
  overwritten. Failed reads are never written; a value over 64 KB is not written, and the skip
  is logged at most once a minute (the database is shared with ServiceDesk, eviction off).
- **Summary after a restart.** When Tinybird fails and memory has no summary of the day, today's
  kept entry in Redis (even if not fresh) is served, logged like the memory fallback.
- **Fail-open.** Redis down, slow or out of quota never makes a request fail: commands time out
  after 300 ms, no command waits for a connection, and a guard skips Redis while it is not
  connected, for 30 s after 3 timeouts or server errors in a row (then one probe), and after
  10,000 commands in a UTC day per process (Upstash free: 500K a month). Connection errors are
  logged as a code at most once a minute, never the URL, a key or a value.
- **Connection.** `rediss://` (TLS, default certificate checks) is required in production. The
  start waits at most 1.5 s for the first connection; `close()` waits for the pending writes, then
  QUIT (≤ 1 s) or drops the connection. One connect costs one AUTH (RESP2, no client info).
  The 300 ms command timeout covers that AUTH too: put the Upstash database in the region of the
  Render service, or every command times out and the cache does nothing (the requests still
  work; the first `TIMEOUT` line of a start is `info`, then a warning once a minute). Within
  30 s of the start, before the client has once completed AUTH, a refused, reset or timed-out
  connect or AUTH (a cold Redis or network) is logged at `info`. Only the first line of a start
  can be `info`: the 30 s grace is shorter than the 60 s log gate. After the client has been
  ready once, or with any other code (wrong password, unknown host), it is `warn`.
- **One Redis database per environment.** Keys are namespaced by `NODE_ENV` and the store only,
  so two services with the same `NODE_ENV` must not share a database.

Variables: `REDIS_URL` (the Upstash `rediss://default:<password>@<host>:6379`, set only in
Render), `REDIS_CACHE_FRESH_MS` (0 turns the cache off). **Rollback:** remove `REDIS_URL` on
Render and redeploy.

Deploy the datasource (`tinybird/datasources/analytics_events.datasource`) with the [`tb` CLI](https://www.tinybird.co/docs/forward) after `tb login`: `npm run tb:check`, then `npm run tb:deploy`. The deploy creates the `adtell_api_append` and `adtell_api_read` tokens. **Rollback:** set `ANALYTICS_STORE=mongo` on Render; events written to Tinybird stay there until the TTL removes them.

## Observability

OpenTelemetry starts first in `src/index.ts` (before the app's modules load) and only when one
of the standard variables is set; tests, CI and a plain `npm run dev` export nothing.

It is live in production on Render since 16.12.2026: traces, metrics and logs go to Grafana Cloud
(Tempo, Prometheus, Loki) without personal data, and `observability/grafana-dashboard.json` is the
dashboard for them (see [Dashboard](#dashboard)). The Grafana stack is private, so there is no
public link.

| Signal  | What                                                                                                                                                                                                                                                        | Where in production                   |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Traces  | One span per HTTP request, named `METHOD /route`, with its Prisma queries, Redis commands (`get` / `set`, command name only; `server.address` is the Upstash host), outgoing calls (Tinybird, feeds) and static file opens (`fs open`, no path) as children | Grafana Cloud Tempo                   |
| Logs    | Pino lines with `trace_id` / `span_id`                                                                                                                                                                                                                      | Grafana Cloud Loki (and Render's log) |
| Metrics | `http_requests_total`, `http_request_duration_ms` (by method, route pattern, status; in Grafana `http_request_duration_ms_milliseconds_*`), `memory_usage_bytes`                                                                                            | Grafana Cloud (Prometheus)            |

**Not exported:** query strings (in spans and in every logged URL), IP addresses and ports,
headers and cookies, user agents, database queries and their values, error messages that quote
values, URLs or addresses (only the error class and the call sites stay, also for messages logged
as plain strings), the path of outgoing calls (only scheme and host: the URL may be one a user
chose), host, OS and process details of the server, spans of health checks (`/health`,
`/health/db`, `/api/health`) and of `/metrics`, traces of queries outside a request (startup, cron). Email and IP
addresses (`name@domain.tld`) quoted in any other log string are replaced too; such strings are cut
to 2048 characters first. Field names are not rewritten. The rules live in
`src/telemetry/sanitize.ts` and run in front of every exporter.

File system calls are traced for static files only: a request that serves a file from `public/`
gets an `fs open` child span with the label `adtell.fs.area=static`, without the path or the file
name (a failed open keeps only the error class). A 304, a `HEAD` or a 404 opens no file, so it gets
no fs span. Any other call on a path under `public/` inside a request is kept the same way. Not
traced: existence checks and directory listings (the `FS_PROBES` list: `stat`, `access`,
`readdir` and others), reads through an open file descriptor, files outside `public/`
(templates, the app's own modules) or in a `node_modules` folder inside it, calls outside a
request (startup, cron) and modules that import fs functions by name
(`import { readFile } from "node:fs"`), which the instrumentation cannot patch.
The rule lives in `src/telemetry/fs-filter.ts`; the spans it drops are removed in front of the
exporter (`FsSpanFilter`).

Outgoing calls carry a W3C `traceparent` header (a random trace id, nothing else), feed hosts
included. A span is marked failed only when the client gets a 5xx (a 409 conflict is not).

Health checks also write no access line to Render's log: the route logs at `warn`, so a failed
check still shows. `/metrics` exists only with `METRICS_TOKEN` (off in production); a scrape
writes access lines and log records like any request. Render's own log keeps the full lines otherwise (the client's network only,
without the query string).

Production settings (Render, values never in git): `OTEL_EXPORTER_OTLP_ENDPOINT`,
`OTEL_EXPORTER_OTLP_HEADERS` (a write-only token), `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`
(traces and logs always use http/protobuf; this one sets it for metrics),
`OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_TIMEOUT` (below the 4 s telemetry share of the shutdown),
`OTEL_METRIC_EXPORT_INTERVAL`. Exporters per signal: `otlp`, `console` or `none`
(`OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER`); a per-signal endpoint
(`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` etc.) also turns its signal on. To see spans locally, run with
`OTEL_TRACES_EXPORTER=console OTEL_LOGS_EXPORTER=console OTEL_METRICS_EXPORTER=none`.
To switch the export off in production, remove `OTEL_EXPORTER_OTLP_ENDPOINT` and redeploy.

### Dashboard

`observability/grafana-dashboard.json` is the Grafana dashboard for the service, built only from
the three metrics above. Panels: **Requests / s**, **5xx share**, **p95 latency**, **RSS now**,
**Requests / s by status code**, **Latency p50 / p95 / p99**, **Top routes**,
**Slowest routes (p95)**, **Memory**. **Top routes** hides routes with no requests in the range
(an `increase()` below 0.5 rounds to 0, so it is hidden too). Health checks and the scrape (`/health`, `/health/db`,
`/api/health`, `/metrics`) are left out of every HTTP panel. Metrics are pushed every 60 s, so rates use at least
a 5-minute window; data appears a few minutes after the first requests. Colours: p95 latency
turns orange at 500 ms and red at 1000 ms, RSS at 300 MiB and 400 MiB, 5xx share at 1 % and 5 %.

To import: Grafana → Dashboards → New → Import → upload the file → pick the stack's Prometheus
datasource. The file holds no datasource id, host or token; re-importing it replaces the
dashboard (same `uid`). `tests/grafana-dashboard.test.ts` checks that every query keeps the
health filter, the `job` variable and the datasource input.

## Dependency overrides

`package.json` cannot hold comments, so each entry in `overrides` is explained here. Each one lifts a version that a parent package pins below a security fix. Remove an entry once its condition is met, then run `npm install && npm audit`.

| Override                                                               | Added      | Why                                                                                                                                                                                                                           | Remove when                                                                               |
| ---------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `effect` ^3.22.6, `deepmerge-ts` ^8.0.2                                | PR #75     | `prisma` 6.19.3 → `@prisma/config` pins `effect` 3.21.0 and `deepmerge-ts` 7.1.5                                                                                                                                              | `@prisma/config` depends on fixed versions itself (Prisma upgrade)                        |
| `css-select` → `css-what` ^8.1.0, `cheerio-select` → `css-what` ^8.1.0 | 2026-12-16 | `cheerio` 1.2.0 pulls `css-what` 6, affected by GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff. 8.x keeps the same API but is ESM only, so CommonJS consumers load it through `require(esm)`: **Node ≥ 22.12** | `cheerio-select` and `css-select` in our tree depend on `css-what` ≥ 8.1.0                |
| `@tailwindcss/typography` → `postcss-selector-parser` ^6.1.6           | 2026-12-16 | `@tailwindcss/typography` 0.5.20 pins 6.0.10 (GHSA-rj75-hqrm-r3gf); build time only                                                                                                                                           | a `@tailwindcss/typography` release > 0.5.20 depends on `postcss-selector-parser` ≥ 6.1.5 |
| `glob` ^15.0.5                                                         | 2026-12-30 | `@fastify/static` 11 and the 10.x inside `@fastify/swagger-ui` ask for `glob` 14 (GHSA-ph72-6qx5-m2gq), which brings `minimatch` (GHSA-p9q2-3w37-w9wr). Not reached: only `wildcard: false`, not used here, calls `glob`      | both `@fastify/static` versions ask for `glob` 15                                         |

`tests/cheerio-selectors.test.ts` checks every selector shape the feed parser uses (including `MAIN_CONTAINER_SELECTORS`), so a `css-what` change that alters matching fails there.

## Dependency audit

CI runs `npm run audit:prod` (`scripts/audit-prod.ts`): `npm audit --omit=dev`, where a high or critical advisory fails the build unless `audit-allowlist.json` lists its GHSA id and package with a reason and an `expires` date. `npm audit` alone cannot skip one advisory. The gate also fails when an entry has expired (fix the dependency or renew it with a new reason) and when npm no longer reports an entry (the fix has landed, for example in a Dependabot PR: delete the entry). It fails closed: an npm error, a timeout or a report it cannot read is a failure.

| Allowlisted                              | Package                                                | Why it is accepted                                                                                                                                                                                                        | Expires    |
| ---------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr | `domutils` 3.2.2 (through `cheerio` 1.2.0, the latest) | `domutils` 4 breaks `cheerio` 1.2.0, so no override is possible. The article parser does not reach the slow paths: it walks the tree itself and refuses pages over 50 000 elements or 512 levels before any selector runs | 2027-03-31 |

## Docker

Set `CLICKHOUSE_URL`, `CLICKHOUSE_DB`, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` in `.env` first
(they are commented out in `.env.example`; inside compose the URL host is `clickhouse`), and
`MONGO_INITDB_ROOT_PASSWORD` (for example `openssl rand -hex 32`), even without the MongoDB profile:
without them `docker compose` stops with `set-in-.env`. MongoDB applies the password only to an empty
`mongo_data` volume. Ports are published on `127.0.0.1` only.

```bash
docker compose up -d clickhouse                        # ClickHouse only
docker compose --profile local-db up -d clickhouse mongo-setup   # the same plus MongoDB (replica set)
```

MongoDB and its keyfile / replica-set setup run only with `--profile local-db`. The `backend` service takes
`DATABASE_URL` from `.env` with `NODE_ENV` defaulting to development, so the start-up guard
stops it: inside the container `localhost` is the container itself, and a service name such as
`mongo` is not local. For local work run `npm run dev` on the host against `npm run dev:db`.

## Scripts

```bash
npm run dev            # Dev server with hot reload + pino-pretty
npm run dev:db         # Local Mongo replica set for development (port 27018, data kept)
npm run build          # TypeScript + Tailwind CSS, from an empty dist/
npm start              # Production server
npm test               # Run tests (Node.js test runner)
npm run test:coverage  # The same without the timed tests; fails below 95 % of lines or 90 % of branches
npm run lint           # Biome check
npm run audit:prod     # npm audit of production deps against audit-allowlist.json (CI gate)
npm run prisma:generate # Generate Prisma client
npm run db:push        # Push schema to MongoDB and restore the TTL indexes it drops
                       # (another host than localhost: npm run db:push -- --yes)
npm run test:db        # Local Mongo replica set (port 27019) and Redis (port 6380) for tests;
                       # stop both after: docker stop adtell-test-mongo adtell-test-redis
npm run tb:check       # Validate the Tinybird datafiles (tb CLI, after tb login)
npm run tb:deploy      # Deploy them to the Tinybird workspace
```

Use `db:push`, not a raw `npx prisma db push`: `prisma db push` drops the TTL indexes Prisma
cannot declare, and old frequency counters, analytics events and refresh tokens are then kept until the
next server start. There is no npm script for the raw push.

## License

MIT, see [LICENSE](LICENSE).
