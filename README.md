# eSIM product & order management

A TypeScript + Prisma backend that does six things:

- Groups the provider's 570 eSIM products into listings for the **website, Shopee MY and Lazada MY**, within each platform's limits.
- Prices them.
- Takes orders from all three channels.
- Buys **one eSIM per unit paid for** from the provider. A retried order or webhook never buys or delivers a second one.
- Handles refunds, keeping what the buyer got back separate from what the provider credited us.
- Computes profit per order and two reports.

The brief is in [docs/ASSIGNMENT.md](docs/ASSIGNMENT.md) and the provider API in [docs/provider-api.md](docs/provider-api.md).

**What is here:** an HTTP API (Fastify), a background job worker, a seed, scripts, and 246 tests (unit + integration against a real Postgres). There is no UI, which the brief allows.

**External systems:** no live credentials exist for the provider, Shopee or Lazada. Each one therefore has a real signed HTTP client written to its docs, plus an in-process **fake** used by the seed, the demo and the tests.

---

## Reviewer guide: where each requirement is

| Requirement | Explained in | Code | Proof |
|---|---|---|---|
| **1. Listings** | [§2](#2-listing-grouping) | [src/grouping](src/grouping) | `npm run listings:print`, [grouping.test.ts](tests/unit/grouping.test.ts), [constraints.test.ts](tests/unit/constraints.test.ts) |
| **Database structure** | [§3](#3-database-structure) | [schema.prisma](prisma/schema.prisma) | "Database constraints" tests in [profit.test.ts](tests/integration/profit.test.ts) |
| **2. Pricing** | [§5](#5-pricing) | [src/pricing](src/pricing) | [pricing.test.ts](tests/integration/pricing.test.ts) |
| **3. Orders** | [§4](#4-orders-idempotency-and-fulfilment) | [src/orders](src/orders), [src/channels](src/channels), [src/provider](src/provider) | `npm run demo`, [orders.test.ts](tests/integration/orders.test.ts) |
| **4. Refunds** | [§6](#6-refunds) | [src/refunds](src/refunds) | `npm run demo`, [refunds.test.ts](tests/integration/refunds.test.ts) (#21: 3 cases × 3 channels), [refund-policy.test.ts](tests/unit/refund-policy.test.ts), [marketplace-refunds.test.ts](tests/unit/marketplace-refunds.test.ts) |
| **5. Profit** | [§7](#7-profit-and-reports) | [src/finance](src/finance) | `npm run demo`, [profit.test.ts](tests/integration/profit.test.ts) |
| **6. Report** | [§7](#reports) | [reports.ts](src/finance/reports.ts) | `npm run report` |

**Short on time?** Run the [quick start](#1-quick-start-clean-machine), then `npm run demo`: one Shopee order goes through purchase, duplicate webhooks, a partial refund and profit. Then read §2 and §3.

---

## Contents

1. [Quick start](#1-quick-start-clean-machine)
2. [Listing grouping](#2-listing-grouping)
3. [Database structure](#3-database-structure)
4. [Orders, idempotency and fulfilment](#4-orders-idempotency-and-fulfilment)
5. [Pricing](#5-pricing)
6. [Refunds](#6-refunds)
7. [Profit and reports](#7-profit-and-reports)
8. [Tests](#8-tests)
9. [Stack choices](#9-stack-choices)
10. [API](#10-api)
11. [Assumptions](#11-assumptions)
12. [What I would do next](#12-what-i-would-do-next)

---

## 1. Quick start (clean machine)

Requirements: **Node 24** (what it was built and tested on) and **Docker**.

```bash
cp .env.example .env              # every value has a working local default
npm install
docker compose up -d --wait       # Postgres 16 on localhost:5433
npx prisma migrate deploy         # tables + CHECK constraints + profit view
npx prisma db seed                # catalogue -> listings on 3 channels -> "published" to the fake marketplaces
npm run dev                       # API on http://localhost:3000 + job worker
```

Then:

```bash
npm run listings:print            # the grouping tables below (pure, no DB needed)
npm run demo                      # end-to-end walk-through: Shopee order -> 3 eSIMs -> partial refund -> profit
npm run report                    # the two reports
npm test                          # unit + integration tests (needs the Docker Postgres)
```

With `npm run dev` running, place an order yourself:

```bash
curl -X POST http://localhost:3000/orders -H "Idempotency-Key: my-first-order" -H "Content-Type: application/json" -d '{"buyerEmail":"buyer@example.com","items":[{"sku":"CN-D-1GB-4D","quantity":2}]}'
```

A few seconds later `GET /orders/<orderId>/esims` shows two delivered eSIMs with their QR codes. In fake mode the server also plays the provider and sends the signed "issued" webhooks.

### Environment variables

All of them are in `.env.example`.

| Variable | Default | What it does |
|---|---|---|
| `DATABASE_URL` | `postgresql://esim:esim@localhost:5433/esim?schema=public` | App database |
| `TEST_DATABASE_URL` | same DB, `schema=test` | Integration tests use their own schema and never touch dev data |
| `PRICING_MARKUP` / `PRICING_USD_TO_MYR` | `1.5` / `4.00` | Seeded as pricing config v1. Change later via `POST /admin/pricing-config` (creates v2) |
| `WEBSITE_PSP_FEE_RATE` | `0.03` | Payment-gateway fee used for website revenue |
| `PROVIDER_MODE`, `SHOPEE_MODE`, `LAZADA_MODE` | `fake` | `live` switches to the real HTTP clients (needs real credentials) |
| `PROVIDER_*`, `SHOPEE_*`, `LAZADA_*` | dev values | Credentials and signing secrets |
| `ADMIN_API_KEY` | `dev-admin-key` | `x-admin-key` header for `/admin/*` and `/reports/*` |

The seed is idempotent: running it again creates nothing new.

---

## 2. Listing grouping

### What the catalogue looks like

Every grid is complete, with no duplicates.

| Destination | Day pass (`DAILY_PACK`) | Data plan (`DATA_PACK`) |
|---|---|---|
| China, Thailand, Singapore, Vietnam | 1GB / 2GB / 3GB / **Unlimited** per day × 15 durations (1–10, 12, 15, 20, 25, 30 days) = 60 each | 1, 3, 5, 10, 20, 30, 50 GB × 3, 5, 7, 10, 15, 30 days = 42 each |
| Hong Kong & Macau | 1GB / 2GB / 3GB / **100GB** per day × every day 1–30 = 120 | 42 |

Total: 4 × (60 + 42) + (120 + 42) = **570**.

- **Unlimited** means a day pass with no `highSpeed` value.
- **HK & Macau "100GB/day"** costs about the same as the others' Unlimited, but it is sold as 100GB/day. Its label is kept honest ("100GB"), but for grouping it counts as the same high-cap family as Unlimited.

### The rules the grouper follows

1. **Every listing is one destination × one type.** This is what the brief asks for, and it is how buyers browse.
2. **Every listing has exactly two tiers: Data × Days.**
   - A family with a single data value still gets a one-option Data tier ("Data: Unlimited"), as in the brief's example.
   - Every variation therefore has exactly two tier options, which the schema enforces.
3. **Every listing is a full grid.** Each Data × Days combination exists. A missing cell would show as an option that cannot be bought.
4. **Contiguous ranges only.** Bands like "1GB–5GB" or "4–10 days" are easy to read. Listings never interleave odd values.
5. **No product is dropped** on any channel: 570/570 everywhere.

### The algorithm

The code is in `src/grouping/algorithm.ts`. It runs once per destination × type × channel, on a price matrix: rows are data values, columns are durations.

1. **Family split.** This is a per-channel option, on for Shopee. Unlimited / 100GB-per-day rows become their own family. Their prices sit 3–5× above 1GB at the same duration, so mixing them in would use up most of Shopee's 7× budget.
2. **Data bands.** Enumerate every way to cut the data rows into contiguous bands: 2^(n−1) ways, at most 64 for 7 rows.
3. **Day segments.** For each band, a dynamic programme cuts the duration columns into contiguous segments. A segment is valid only if it meets all three checks:
   - it is a full grid;
   - `rows × columns ≤ SKU cap`;
   - `max price ÷ min price ≤ ratio cap`.

   The DP minimises the number of listings first. Ties go to the lowest worst price ratio, so admins have room to change prices later. Where there is no ratio rule, ties go to the smallest largest listing.
4. **Choose** across bands: fewest listings, then fewest bands, then the lowest worst ratio.

The rules per channel live in `src/grouping/rules.ts`:

| Channel | SKU cap | Price-ratio cap | Family split |
|---|---|---|---|
| Shopee MY | 50 | 7× | yes |
| Lazada MY | 60 | none | no |
| Website | none | none | no |

### Checks and the cost of each choice

- **One validator** (`src/grouping/constraints.ts`) checks the tier count, the SKU cap and the price ratio. It runs in three places:
  - when listings are built;
  - when an admin overrides a price (refused with the allowed range, see §5);
  - when the provider changes a cost (the listing is flagged and its marketplace pushes are held).
- **Property test.** The grouper is property-tested with fast-check: random price changes and missing products must still give valid listings or a clear error. This guards against the next catalogue.
- **Listings are stored data, not recomputed.** Each listing has a stable `groupingKey`, so re-running the seed or a catalogue sync is idempotent. The grouper never silently moves a SKU to another listing, because on a marketplace that loses its sales history and reviews.

### Shopee MY: 35 listings

The worst price range is 5.96×. The 7× rule is never at its edge, which leaves room for price overrides.

The China listings reproduce the brief's example idea: 1–3GB by duration bands, Unlimited on its own, data plans split into small and large. The bands differ slightly, because the DP also leaves headroom.

Largest listing: 48 SKUs · widest price range: 5.96× · limit violations: 0

| # | Listing | Tier 1 (Data) | Tier 2 (Days) | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM 1GB/2GB/3GB per Day, 1–3 Days | 1GB, 2GB, 3GB | 1, 2, 3 | 9 | 6.60 – 29.64 (4.5×) |
| 2 | China eSIM 1GB/2GB/3GB per Day, 4–10 Days | 1GB, 2GB, 3GB | 4, 5, 6, 7, 8, 9, 10 | 21 | 17.28 – 92.88 (5.4×) |
| 3 | China eSIM 1GB/2GB/3GB per Day, 12–30 Days | 1GB, 2GB, 3GB | 12, 15, 20, 25, 30 | 15 | 47.04 – 276.00 (5.9×) |
| 4 | China eSIM Unlimited Data, 1–5 Days | Unlimited | 1, 2, 3, 4, 5 | 5 | 20.52 – 91.44 (4.5×) |
| 5 | China eSIM Unlimited Data, 6–30 Days | Unlimited | 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 10 | 109.68 – 526.56 (4.8×) |
| 6 | China eSIM Data Plan 1GB–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 7.32 – 31.44 (4.3×) |
| 7 | China eSIM Data Plan 10GB–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 43.92 – 230.40 (5.2×) |
| 8 | Hong Kong & Macau eSIM 1GB/2GB/3GB per Day, 1–5 Days | 1GB, 2GB, 3GB | 1, 2, 3, 4, 5 | 15 | 6.72 – 40.08 (6.0×) |
| 9 | Hong Kong & Macau eSIM 1GB/2GB/3GB per Day, 6–14 Days | 1GB, 2GB, 3GB | 6, 7, 8, 9, 10, 11, 12, 13, 14 | 27 | 20.16 – 108.60 (5.4×) |
| 10 | Hong Kong & Macau eSIM 1GB/2GB/3GB per Day, 15–30 Days | 1GB, 2GB, 3GB | 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 48 | 46.56 – 225.00 (4.8×) |
| 11 | Hong Kong & Macau eSIM 100GB per Day, 1–5 Days | 100GB | 1, 2, 3, 4, 5 | 5 | 16.08 – 64.68 (4.0×) |
| 12 | Hong Kong & Macau eSIM 100GB per Day, 6–30 Days | 100GB | 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 25 | 77.64 – 372.36 (4.8×) |
| 13 | Hong Kong & Macau eSIM Data Plan 1GB–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 5.16 – 26.88 (5.2×) |
| 14 | Hong Kong & Macau eSIM Data Plan 10GB–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 30.00 – 165.48 (5.5×) |
| 15 | Singapore eSIM 1GB/2GB/3GB per Day, 1–3 Days | 1GB, 2GB, 3GB | 1, 2, 3 | 9 | 4.68 – 25.08 (5.4×) |
| 16 | Singapore eSIM 1GB/2GB/3GB per Day, 4–10 Days | 1GB, 2GB, 3GB | 4, 5, 6, 7, 8, 9, 10 | 21 | 15.36 – 81.12 (5.3×) |
| 17 | Singapore eSIM 1GB/2GB/3GB per Day, 12–30 Days | 1GB, 2GB, 3GB | 12, 15, 20, 25, 30 | 15 | 41.28 – 235.80 (5.7×) |
| 18 | Singapore eSIM Unlimited Data, 1–6 Days | Unlimited | 1, 2, 3, 4, 5, 6 | 6 | 16.20 – 73.68 (4.5×) |
| 19 | Singapore eSIM Unlimited Data, 7–30 Days | Unlimited | 7, 8, 9, 10, 12, 15, 20, 25, 30 | 9 | 86.04 – 368.52 (4.3×) |
| 20 | Singapore eSIM Data Plan 1GB–10GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB | 3, 5, 7, 10, 15, 30 | 24 | 8.88 – 44.28 (5.0×) |
| 21 | Singapore eSIM Data Plan 20GB–50GB, 3–30 Days | 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 18 | 58.92 – 176.88 (3.0×) |
| 22 | Thailand eSIM 1GB/2GB/3GB per Day, 1–3 Days | 1GB, 2GB, 3GB | 1, 2, 3 | 9 | 4.68 – 25.08 (5.4×) |
| 23 | Thailand eSIM 1GB/2GB/3GB per Day, 4–10 Days | 1GB, 2GB, 3GB | 4, 5, 6, 7, 8, 9, 10 | 21 | 15.36 – 81.12 (5.3×) |
| 24 | Thailand eSIM 1GB/2GB/3GB per Day, 12–30 Days | 1GB, 2GB, 3GB | 12, 15, 20, 25, 30 | 15 | 41.28 – 235.80 (5.7×) |
| 25 | Thailand eSIM Unlimited Data, 1–6 Days | Unlimited | 1, 2, 3, 4, 5, 6 | 6 | 16.20 – 73.68 (4.5×) |
| 26 | Thailand eSIM Unlimited Data, 7–30 Days | Unlimited | 7, 8, 9, 10, 12, 15, 20, 25, 30 | 9 | 86.04 – 368.52 (4.3×) |
| 27 | Thailand eSIM Data Plan 1GB–10GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB | 3, 5, 7, 10, 15, 30 | 24 | 8.88 – 44.28 (5.0×) |
| 28 | Thailand eSIM Data Plan 20GB–50GB, 3–30 Days | 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 18 | 58.92 – 176.88 (3.0×) |
| 29 | Vietnam eSIM 1GB/2GB/3GB per Day, 1–3 Days | 1GB, 2GB, 3GB | 1, 2, 3 | 9 | 7.20 – 34.08 (4.7×) |
| 30 | Vietnam eSIM 1GB/2GB/3GB per Day, 4–10 Days | 1GB, 2GB, 3GB | 4, 5, 6, 7, 8, 9, 10 | 21 | 19.68 – 102.36 (5.2×) |
| 31 | Vietnam eSIM 1GB/2GB/3GB per Day, 12–30 Days | 1GB, 2GB, 3GB | 12, 15, 20, 25, 30 | 15 | 53.64 – 306.96 (5.7×) |
| 32 | Vietnam eSIM Unlimited Data, 1–6 Days | Unlimited | 1, 2, 3, 4, 5, 6 | 6 | 26.52 – 104.64 (3.9×) |
| 33 | Vietnam eSIM Unlimited Data, 7–30 Days | Unlimited | 7, 8, 9, 10, 12, 15, 20, 25, 30 | 9 | 119.40 – 482.04 (4.0×) |
| 34 | Vietnam eSIM Data Plan 1GB–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 7.56 – 37.92 (5.0×) |
| 35 | Vietnam eSIM Data Plan 10GB–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 43.92 – 246.36 (5.6×) |

### Lazada MY: 11 listings (the chosen option) and the 16-listing alternative

Lazada has **no price-range rule**, only 60 SKUs. So each destination gets one day-pass listing (4 data × 15 durations = **exactly 60**) and one data-plan listing (42).

- **HK & Macau** has 30 durations, so its day pass is split by days into 1–15 and 16–30.
- **Why 11:** a buyer sees one page per destination and type, and every sale and review goes to that page. The brief's limit is "≤ 60", so 60 is allowed.
- **The trade-off:** those day-pass listings are full. If the provider adds a 16th duration, that listing must be split; the validator flags it on the next catalogue sync.
- **The alternative:** `npm run listings:print -- --alt` prints a 16-listing version with Unlimited split off. Its largest listing has 45 SKUs, leaving room to grow. Switching to it is one flag (`splitFamily`) in `src/grouping/rules.ts`.

Largest listing: 60 SKUs · widest price range: 79.78× · limit violations: 0

| # | Listing | Tier 1 (Data) | Tier 2 (Days) | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 6.60 – 526.56 (79.8×) |
| 2 | China eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32 – 230.40 (31.5×) |
| 3 | Hong Kong & Macau eSIM 1GB/2GB/3GB/100GB per Day, 1–15 Days | 1GB, 2GB, 3GB, 100GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 | 60 | 6.72 – 188.52 (28.1×) |
| 4 | Hong Kong & Macau eSIM 1GB/2GB/3GB/100GB per Day, 16–30 Days | 1GB, 2GB, 3GB, 100GB | 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 60 | 49.68 – 372.36 (7.5×) |
| 5 | Hong Kong & Macau eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16 – 165.48 (32.1×) |
| 6 | Singapore eSIM 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.7×) |
| 7 | Singapore eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 8 | Thailand eSIM 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.7×) |
| 9 | Thailand eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 10 | Vietnam eSIM 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 7.20 – 482.04 (67.0×) |
| 11 | Vietnam eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56 – 246.36 (32.6×) |

### Website: 10 listings

There are no platform limits, so the website has one listing per destination × type.

Largest listing: 120 SKUs · widest price range: 79.78× · limit violations: 0

| # | Listing | Tier 1 (Data) | Tier 2 (Days) | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 6.60 – 526.56 (79.8×) |
| 2 | China eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32 – 230.40 (31.5×) |
| 3 | Hong Kong & Macau eSIM 1GB/2GB/3GB/100GB per Day, 1–30 Days | 1GB, 2GB, 3GB, 100GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 120 | 6.72 – 372.36 (55.4×) |
| 4 | Hong Kong & Macau eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16 – 165.48 (32.1×) |
| 5 | Singapore eSIM 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.7×) |
| 6 | Singapore eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 7 | Thailand eSIM 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.7×) |
| 8 | Thailand eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 9 | Vietnam eSIM 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 7.20 – 482.04 (67.0×) |
| 10 | Vietnam eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56 – 246.36 (32.6×) |

<details><summary>Lazada alternative (Unlimited split off): 16 listings</summary>

Largest listing: 45 SKUs · widest price range: 50.38× · limit violations: 0

| # | Listing | Tier 1 (Data) | Tier 2 (Days) | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM 1GB/2GB/3GB per Day, 1–30 Days | 1GB, 2GB, 3GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 6.60 – 276.00 (41.8×) |
| 2 | China eSIM Unlimited Data, 1–30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 20.52 – 526.56 (25.7×) |
| 3 | China eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32 – 230.40 (31.5×) |
| 4 | Hong Kong & Macau eSIM 1GB/2GB/3GB per Day, 1–15 Days | 1GB, 2GB, 3GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 | 45 | 6.72 – 114.84 (17.1×) |
| 5 | Hong Kong & Macau eSIM 1GB/2GB/3GB per Day, 16–30 Days | 1GB, 2GB, 3GB | 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 45 | 49.68 – 225.00 (4.5×) |
| 6 | Hong Kong & Macau eSIM 100GB per Day, 1–30 Days | 100GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 30 | 16.08 – 372.36 (23.2×) |
| 7 | Hong Kong & Macau eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16 – 165.48 (32.1×) |
| 8 | Singapore eSIM 1GB/2GB/3GB per Day, 1–30 Days | 1GB, 2GB, 3GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 4.68 – 235.80 (50.4×) |
| 9 | Singapore eSIM Unlimited Data, 1–30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 16.20 – 368.52 (22.7×) |
| 10 | Singapore eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 11 | Thailand eSIM 1GB/2GB/3GB per Day, 1–30 Days | 1GB, 2GB, 3GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 4.68 – 235.80 (50.4×) |
| 12 | Thailand eSIM Unlimited Data, 1–30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 16.20 – 368.52 (22.7×) |
| 13 | Thailand eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 14 | Vietnam eSIM 1GB/2GB/3GB per Day, 1–30 Days | 1GB, 2GB, 3GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 45 | 7.20 – 306.96 (42.6×) |
| 15 | Vietnam eSIM Unlimited Data, 1–30 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 15 | 26.52 – 482.04 (18.2×) |
| 16 | Vietnam eSIM Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56 – 246.36 (32.6×) |

</details>

### Seller SKUs

Every variation gets a readable seller SKU, and it is the same on every channel:

- `CN-D-1GB-4D`: China, day pass, 1GB per day, 4 days
- `HK-MO-D-100GB-30D`: Hong Kong & Macau, day pass, 100GB per day, 30 days (true unlimited passes use `UNL`, e.g. `CN-D-UNL-30D`)
- `TH-P-10GB-7D`: Thailand, data plan, 10GB, 7 days

Marketplace orders are matched to products by this SKU.

---

## 3. Database structure

PostgreSQL 16 through Prisma: [prisma/schema.prisma](prisma/schema.prisma) has 21 models.

Prisma cannot express two things, so they are hand-written SQL in [prisma/migrations/20261214075600_constraints_and_views](prisma/migrations/20261214075600_constraints_and_views/migration.sql), with two later fix-up migrations:

- **CHECK constraints.** Some examples:
  - a REFUNDED eSIM must be revoked;
  - an ISSUED provider order must have its ICCID and QR code;
  - an effective price must equal the override, or the computed price when there is no override.
- **The profit view**, `order_profit_v`.

CI runs `prisma migrate diff --exit-code` to prove that the schema and migrations agree. A later `prisma migrate dev` therefore never drops these.

![Database diagram: the main tables and how they relate](docs/database.png)

The picture leaves out four stand-alone tables that nothing links to: `WebhookEvent`, `IdempotencyRecord`, `Job` and `SystemState`. Its source is [docs/database.mmd](docs/database.mmd).

The model is easiest to read in five groups.

### Catalogue

- **`ProviderProduct`** holds the provider's product, plus the fields the grouper needs, already normalised:
  - `dailyDataMb` / `totalDataMb` / `isUnlimited`, `usageDays`;
  - the destination, where `HK|MO` becomes `HK-MO`;
  - a `contentHash` and the raw JSON.
- **Change detection.** The catalogue has no "last modified" field, so a sync compares content hashes. Every change writes a `ProviderProductSnapshot`.
- **Delisting.** A product missing from a *complete* sync run is marked `DELISTED`, never deleted, because orders point at it.

### Listings

- **Structure.** `Listing` (channel, `groupingKey`, platform item id, `constraintStatus`) → `ListingTier` (level 1 or 2) → `ListingTierOption` → `Variation`.
- **`Variation` is listing × provider product.** It holds the seller SKU, the platform SKU id, and the prices.
- **What the database guarantees:**
  - **A product is listed at most once per channel:** `@@unique([channel, providerProductId])`.
  - **A variation's options belong to its own listing:** composite foreign keys on `(optionId, listingId)`.
  - **A variation's channel is its listing's channel:** a composite foreign key on `(listingId, channel)`.
  - **No two variations share a tier combination:** `@@unique([listingId, tier1OptionId, tier2OptionId])`.

### Pricing

- **`PricingConfig`** is versioned (markup, USD→MYR rate).
- Each variation stores three prices:
  - `computedPriceMyr`, from the cost;
  - an optional `overridePriceMyr`;
  - `effectivePriceMyr`, enforced by a CHECK to equal the override when there is one, and the computed price otherwise.
- **Push tracking.** `platformPriceMyr` is what the marketplace currently shows. `priceVersion` plus `priceSyncStatus` drive the pushes (§5).

### Orders

- **`Order`** has `@@unique([channel, externalOrderId])`, which is the main duplicate guard.
- **`OrderItem`** keeps snapshots of what was sold: product code, destination and unit price.
- **`EsimUnit` is the core of fulfilment: one row per eSIM the buyer paid for.** An item with quantity 3 has 3 units.
  - `@@unique([orderItemId, unitIndex])`.
  - Lazada's per-unit `order_item_id` is unique.
  - `revokedAt` is set by refunds.
- **`ProviderOrder` is one row per `order/create` attempt.**
  - Unique `idempotencyKey`, `channelOrderNo`, `providerOrderNo` and `iccid`.
  - It holds the QR / LPA code, the eSIM status, and a **cost snapshot** (`netPriceUsd`, `usdToMyr`, `costMyr`), so later FX or catalogue changes never rewrite past profit.
- **One live attempt per eSIM.** Postgres partial unique indexes would be the usual tool, but Prisma drops them on the next migration. So `ProviderOrder.liveUnitId` is a nullable `@unique` column:
  - it equals `esimUnitId` while the attempt is live, and `NULL` once it has FAILED;
  - a CHECK keeps it consistent with the status;
  - the effect: **the database itself makes it impossible to have two live purchases for one eSIM.**
  - The same "live slot" trick is used for "an eSIM is in at most one open refund" (`RefundItem.activeUnitId`) and "one pending job per dedupe key" (`Job.activeKey`).

### Inbox, jobs and money

- **`WebhookEvent`** stores every incoming webhook (provider, Shopee, Lazada).
  - It is unique on `(source, dedupeKey)` and keeps `receiveCount` and whether the signature was valid.
  - **`IdempotencyRecord`** stores the response for each website `Idempotency-Key`.
- **`Job`** is the background job queue / outbox (§9).
  - Jobs are written in the **same transaction** as the change that needs them, so "order saved but purchase never queued" cannot happen.
  - **`SystemState`** holds small shared state: the provider token, the "purchases paused" flag and poll watermarks.
- **`Refund`** has `@@unique([channel, externalRefundId])`. Each **`RefundItem`** (one per eSIM) keeps the buyer's and the provider's money separately:
  - `buyerAmountMyr`, the usage at refund time, and the eSIM status at refund time;
  - `providerCreditStatus` NOT_REQUESTED → REQUESTED → RECORDED;
  - `providerCreditUsd` / `usdToMyr` / `providerCreditMyr`, who recorded it, and the ticket reference.
- **`OrderSettlement`** + **`SettlementLine`** record what the channel actually pays us:
  - Shopee escrow, Lazada finance transactions, or website amount minus the gateway fee;
  - **ESTIMATED** until the platform's figures arrive, then replaced (§7).

Money is `Decimal(12,2)`, never a float. Column names carry the currency (`…Myr`, `…Usd`).

---

## 4. Orders, idempotency and fulfilment

"Idempotently" here means one thing: **every eSIM unit is bought at most once and delivered at most once**, however many times an order, push, poll or webhook arrives, and in whatever order. A buyer can still buy as many eSIMs as they like; each unit is a separate purchase.

```
website POST /orders ─┐
Shopee push / poll ───┼─▶ upsert Order (unique per channel) ─▶ PAID? ─▶ EsimUnit × qty ─▶ PURCHASE_ESIM job per unit
Lazada push / poll ───┘                                                                     │
                                                                                            ▼
   provider order/create (idempotencyKey per attempt) ─▶ webhook eventType=1 ─▶ ISSUED ─▶ DELIVER_ESIM job ─▶ DELIVERED
```

### Intake

- **Website.** `POST /orders` with an `Idempotency-Key` header.
  - The order id is derived from the key, and the response is stored. A retry gets the identical response.
  - The same key with a different body is refused with `422 IDEMPOTENCY_KEY_REUSED`.
  - Prices come from our variations, never from the client.
- **Shopee and Lazada.** A signed push is verified, stored and acknowledged.
  - A job then **re-fetches** the order from the platform (`get_order_detail` / `GetOrder` + `GetOrderItems`). The push is only a hint.
  - A reconciliation poll (`get_order_list` / `GetOrders` by update time) runs every 5 minutes. Its watermark goes 10 minutes back, so lost pushes are recovered.
- **Concurrency.** All paths meet in `upsertOrder`: `INSERT … ON CONFLICT DO NOTHING` followed by `SELECT … FOR UPDATE`. Four simultaneous copies of the same order produce one order (tested).
- **Only paid orders are fulfilled.** Shopee `READY_TO_SHIP`; Lazada `pending` / `ready_to_ship` once paid. Unpaid orders are stored and wait.

### Buying from the provider: one job per unit

1. **Create the attempt row first.** A `ProviderOrder` row with a fresh UUID `idempotencyKey` and a unique `channelOrderNo` (e.g. `SHP-<orderSn>-L1-U2-A1`) is created **before** the API call.
2. **Classify the `order/create` response:**

| Response | What we do |
|---|---|
| `0000` accepted, or `5000` (this key is still processing) | Wait for the webhook |
| timeout, `2000`, unknown error, `0429` | Retry later **with the same key**. The provider dedupes it, so no second eSIM |
| `2003` / `2004` token expired | Refresh the token once (cached in the DB), then retry |
| `4010` balance too low | **Pause all purchases** without spending keys. An admin resumes them after topping up |
| `4001` / `4009` / `4013` | The unit is FAILED, the order shows `FAILED` / `PARTIALLY_FAILED`, an alert is logged, and the buyer is owed a refund |

3. **Webhook `eventType=1`.** The signature is verified (md5 over sorted keys), the event stored and deduplicated, and the reply is always exactly `{"code":"0000","msg":"success"}`. Then:
   - **Success:** a *conditional* update CREATED/SUBMITTED → ISSUED stores the ICCID and QR code, and queues delivery. A duplicate webhook, or a webhook that arrives before our create call returns, changes nothing.
   - **Failure** (e.g. `5044` no card): the attempt is marked FAILED. A **new** attempt with a **new** key follows, at most 3, after which the unit is FAILED.
   - **A new key is used only after a definite failure, never after a timeout.** This is the rule that prevents double purchases.
4. **Reconciliation** runs every 5 minutes. Units stuck in purchasing are looked up with `order/orders` by `channelOrderNo`:
   - a lost "issued" webhook is applied;
   - a create call that never arrived is re-sent with the same key.
5. **Worker crash.** A crashed job's lock expires and another worker re-claims it. Every job finish checks that the worker still owns the lock.

### Delivery

- **Where it happens.** Delivery is a stub, `DeliveryChannel`:
  - website: email + `GET /orders/:id/esims`;
  - then the marketplace is told the order shipped: Shopee `ship_order`, Lazada digital-delivered.
- **Where the QR / LPA lives.** It is stored on the `ProviderOrder` that issued it, linked from its `EsimUnit` and so from its `OrderItem`.
- **Refund checks.** Every delivery and every QR read first checks that the unit is not revoked.

---

## 5. Pricing

- **Default price:** `cost USD × markup × USD→MYR`, rounded half-up to 2 decimals. With the defaults (1.5 and 4.00) that is exactly cost × 6, which reproduces every price in the brief.
- **Overrides.** `PUT /admin/variations/:id/price {priceMyr | null}` sets a per-channel override; `null` clears it.
  - On Shopee, a price that would break the listing's 7× range is refused with `422`. The response gives the allowed range, `[max of the others ÷ 7, min of the others × 7]`.
  - The listing's variations are locked for the check, so two concurrent overrides cannot break it together.
- **Pushes to Shopee and Lazada** go through a `PUSH_PRICE` job, deduplicated per variation:
  - The job sends the **current** price when it runs, so two quick edits send only the latest.
  - If the price changes while a push is in flight, the newer one is pushed right after (`priceVersion` check).
  - A failed push is marked `FAILED` and retried with backoff. Until it succeeds, `GET /admin/listings` shows the SKU under `failedPricePushes` and the platform's error in `lastSyncError`.
- **Pricing config.** `POST /admin/pricing-config` creates a new version and recomputes every price that has no override.
- **Catalogue sync.** `POST /admin/catalogue/sync` re-reads the catalogue and reprices products whose cost changed.
  - If a new cost makes a Shopee listing break 7×, the listing is marked `VIOLATED` and its pushes are `HELD`.
  - An admin then fixes it with overrides, one price at a time: each step must leave fewer conflicting prices, and nothing is pushed until the listing is valid again. The held prices are then sent. Lazada and the website still update.

---

## 6. Refunds

The provider has no refund API. An admin asks the provider's support for a credit, then records what came back; 0 is allowed. Each refunded eSIM keeps two amounts that are never mixed:

| | Buyer (`RefundItem.buyerAmountMyr`) | Provider (`RefundItem.providerCredit*`) |
|---|---|---|
| Website | The system **suggests** an amount from provider data; the admin approves or changes it | Recorded by an admin |
| Shopee / Lazada | **The platform decides**; we record its figure, split over the eSIMs by price | Recorded by an admin |

**The website suggestion** (`src/refunds/policy.ts`) is based on `order/orders` and `order/usage`:

| Situation | Suggested refund |
|---|---|
| Never issued, or not activated | 100 % |
| Day pass in use | Share of days left (e.g. 3 of 4 days → 75 %) |
| Data plan in use | The smaller of days left and data left |
| Used up, expired or terminated | 0 % |
| In use but usage unknown | 0 %, flagged for admin review |

**The three cases in the brief:**

- **Before activation.** The buyer gets 100 % back and the provider usually credits the full cost.
- **After use.** The buyer gets a pro-rata amount, or what the admin decides.
  - The eSIM is terminated where the card supports it (best effort).
  - The provider credit is usually below cost, or 0.
- **Partial (1 of 3).** Only that unit is refunded and revoked. The other two keep working.
  - On Shopee, which reports a quantity rather than specific units, the system picks the unit the buyer is least likely to be using: not delivered first, then not activated.
  - On Lazada each unit has its own `order_item_id`.

**When the platform decides differently from the request**, we follow it until the refund is approved:

- Lazada can accept one eSIM and refuse another in the same request. Only the accepted one is revoked; the refused one keeps working. While any eSIM is undecided, none is revoked.
- If the final amount differs from the requested one, the final amount is recorded.

**On approval:**

- the unit becomes `REFUNDED` and `revokedAt` is set;
- the QR endpoint returns `410`, and queued deliveries are skipped;
- an eSIM the provider issues *after* the refund is kept on record (we paid for it) but never delivered;
- eSIMs we never bought get a provider credit of 0, recorded automatically.

The refund is `COMPLETED` once every item's provider credit is recorded. Provider credits are converted at the **rate of the original purchase**, so a full credit exactly cancels the recorded cost.

**Duplicates:**

- `@@unique([channel, externalRefundId])` stops a refund being recorded twice.
- The live slot stops one eSIM being in two open refunds.
- A marketplace cancellation after purchase becomes one refund (`cancel:<orderId>`), however often it is replayed.
- A website refund request is idempotent on its `requestId`.

---

## 7. Profit and reports

The view `order_profit_v` computes profit per order:

```
profit = revenue (what the channel pays us, refunds already deducted)
       − cost of every eSIM actually issued (netPrice USD × rate stored at purchase)
       + provider credits recorded for refunded eSIMs
```

**Where revenue comes from:**

| Channel | Source | When it is final |
|---|---|---|
| Website | amount paid − gateway fee (3 %) − buyer refunds | at once |
| Shopee | `escrow_amount` from `v2.payment.get_escrow_detail`: commission, service and transaction fees, vouchers and refunds are already deducted | when escrow is released |
| Lazada | sum of the order's finance transactions (item price, commission, payment fee, reversals) | when the transactions settle |

- **Before the platform's figures arrive**, marketplace revenue is *estimated* as the amount paid minus refunds, and profit is marked `PROVISIONAL`.
- **When the order completes**, the settlement is fetched and **replaces** the estimate, keyed by platform references, so re-syncing never double counts. If the money is not released yet, it is fetched again every 6 hours until it is final.
- **Profit is `FINAL`** once the settlement is final, every provider credit is recorded, and every eSIM is settled (delivered, refunded or cancelled). A website order still being fulfilled, or with a failed eSIM not yet refunded, stays `PROVISIONAL`.
- **Sources in the API.** `GET /orders/:id/profit` names the source of each number.

### Reports

Both are available as `GET /reports/…` and `npm run report`.

1. **Profit by day × channel × destination, with margin %** (days in Malaysia time).
   - **Why this one:** the 1.5× markup is the same everywhere, but what we keep is not.
   - Marketplace fees take about 13 % on Shopee, so a 33 % gross margin becomes about 23 %. This report shows which channel and country actually make money.
2. **Refund rate and provider-credit recovery by product.**
   - **Why this one:** refunds are where money leaks quietly. The buyer gets money back, and the provider may credit nothing.
   - This shows which products are refunded most and how much of their cost we recover.

---

## 8. Tests

```bash
npm test                  # everything (246 tests, ~15 s)
npm run test:unit         # 158 tests, no database, milliseconds
npm run test:integration  # 88 scenario tests against the Docker Postgres (schema "test")
```

The tests come in two layers, as planned.

### Unit tests

Unit tests check single functions with normal, edge and bad input. They are in `tests/unit/`:

- **Normalisation:** Unlimited vs 100GB, HK|MO, hashes.
- **Pricing:** the brief's prices reproduced exactly, and rounding.
- **Grouping:** the DP, bands, full grids, tie-breaks, the brief's China example, and a **fast-check property test**.
- **Constraints:** exactly 50 / 60 SKUs / 7.00× pass, one over fails, and the allowed range.
- **Signatures:**
  - provider signature on the doc example, nested objects, arrays, tampered bodies;
  - Shopee and Lazada request and push signatures.
- **Provider client:** response classification.
- **Order model:** `channelOrderNo`, unit expansion, and the full state-machine table.
- **Refunds:**
  - the website suggestion day by day, its limits and rounding;
  - which eSIM is picked for a partial refund, and how a platform's amount is split;
  - how the real Shopee and Lazada clients read each refund status and accept a refund (only the network is replaced).

### Integration tests

Integration tests are production scenarios run through the real HTTP layer (`fastify.inject`), the real job worker and a real Postgres. Only a real database proves that the unique constraints, row locks and CHECKs work. The fakes can be scripted to time out, fail, repeat or reorder.

| # | Scenario | File |
|---|---|---|
| 1 | Shopee push, duplicate push and the poll arrive **at the same time** → 1 order | orders |
| 2 | Website POST retried / sent twice at once with the same Idempotency-Key → 1 order | orders |
| 3 | 2 items, one with qty 3 → 4 eSIMs, 4 distinct keys, all delivered | orders |
| 4 | `order/create` times out after the provider created it → same key, 1 eSIM | orders |
| 5 | Success webhook delivered twice concurrently → 1 issue, 1 delivery | orders |
| 6 | Webhook arrives before our create call returns | orders |
| 7 | `5044` failures → new key each time, max 3, then FAILED | orders |
| 8 | `4010` balance low → purchases pause without burning keys, resume | orders |
| 9 | Worker crashes mid-purchase → another takes over, no second eSIM | orders |
| 10 | Webhook lost / create never arrived → reconciliation fixes both | orders |
| 11 | Provider token expires mid-batch → refreshed once | orders |
| 12 | Bad signatures (provider, Shopee) → rejected, nothing changes | orders |
| 13 | Refund before activation: website, Shopee (admin accepts on Shopee), Lazada (by `order_item_id`); credit 0 allowed, credit > cost refused | refunds |
| 14 | Refund after use: pro-rata suggestion, admin override, termination, partial credit | refunds |
| 15 | Partial refund 1 of 3: only that eSIM revoked, profit adjusts; Shopee picks the unused unit | refunds |
| 16 | Refund while the eSIM is still being issued / before purchase / with delivery queued | refunds |
| 17 | Cancellation pushed twice, refund push replayed 3× → 1 refund, 1 settlement line | refunds |
| 18 | Price edited twice quickly, edited mid-push, marketplace down, 7× override refused with range | pricing |
| 19 | Catalogue cost change breaks 7× → listing flagged, Shopee push held, Lazada updated; restored | pricing |
| 20 | Profit: website, Shopee escrow (with a refund, not counted twice), Lazada transactions, reports | profit |
| 21 | The brief's 3 refund cases (before activation, after use, 1 of 3) on **each** of the 3 channels: 9 tests | refunds |
| 22 | Shopee / Lazada rejects a refund, or is down when the admin approves → the eSIM keeps working | refunds |
| 23 | Lazada accepts 1 eSIM and refuses another in one request → only the accepted one is revoked; the platform's final amount is recorded | refunds |
| – | Database constraints: second live attempt, CHECKs, duplicate order, product twice on a channel | profit |

**Bugs these tests found:**

- **A real race in website refund retries.** The same request sent twice at once returned 409 instead of the same refund.
- **A CHECK constraint that let NULL through.** `x = y` is NULL, not false, when `x` is NULL. It was fixed in a follow-up migration.
- **A nondeterministic unit choice in Shopee partial refunds.** Units were loaded without an order, so a tie could pick either unit. It showed as a test that failed about 1 run in 8.
- **A Lazada refund that was only partly accepted.** Every eSIM in the request was revoked, including the one Lazada refused.

CI (`.github/workflows/ci.yml`) runs, in order:

1. the type check;
2. the migrations, and the schema-drift check;
3. the seed;
4. both test layers;
5. the demo.

---

## 9. Stack choices

| Choice | Why |
|---|---|
| **TypeScript, Node 24** | Required JS/TS; strict mode with `noUncheckedIndexedAccess` catches the off-by-one and missing-row bugs this domain is full of |
| **Fastify 5 + zod** | Small, fast, and keeps the time on the domain. Every request body is validated with zod. |
| **PostgreSQL 16** | Needed for exact `numeric` money, `jsonb` for raw payloads, `INSERT … ON CONFLICT`, row locks and `FOR UPDATE SKIP LOCKED` (job queue), CHECK constraints and views |
| **Prisma 6.19** | Required. Pinned to 6.x: the `latest` tag currently points at a release candidate. Hand-written SQL migration for what Prisma cannot express |
| **decimal.js (Prisma Decimal)** | Money is never a float |
| **DB job table, not BullMQ/Redis** | Jobs are written in the same transaction as the order or refund that needs them: no "saved but never queued" gap, no second datastore to run. At this volume (thousands of jobs a day) Postgres with `SKIP LOCKED` is plenty. **Upgrade path:** keep the table as an outbox and relay it to BullMQ or SQS when throughput needs it |
| **Vitest + fast-check** | Fast, TS-native. A property test fits the grouping problem well |

**Why Fastify rather than NestJS, and what happens if the project grows:**

- **The trade-off.** Fastify gives less structure out of the box. NestJS's modules, dependency injection and guards are its main advantage on a large team.
- **The guard-rails used here:**
  - code is organised in feature folders (`src/catalogue`, `src/grouping`, `src/orders`, `src/refunds`…);
  - the domain logic is plain TypeScript functions that receive their dependencies;
  - routes in `src/http/app.ts` stay thin.
- **The migration cost.** Nothing in the domain imports Fastify. NestJS can run on Fastify, so a later move rewrites only the route and wiring layer.

---

## 10. API

Admin and report routes need the `x-admin-key` header; `x-admin-user` records who did it.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | liveness |
| GET | `/listings` | website catalogue (listings, tiers, variations, prices) |
| POST | `/orders` | website order. Header `Idempotency-Key`; body `{buyerEmail, buyerName?, items:[{sku, quantity}]}` |
| GET | `/orders/:id`, `/orders/:id/esims` | order status; the buyer's eSIMs (QR hidden once refunded) |
| GET | `/esims/:unitId/qr` | QR / LPA. `410` if refunded, `409` if not issued yet |
| POST | `/orders/:id/refund-requests` | website buyer refund request `{unitIds, requestId, reason?}` → suggested amounts |
| POST | `/webhooks/provider`, `/webhooks/shopee`, `/webhooks/lazada` | signed webhooks / pushes |
| GET | `/admin/listings?channel=` | listings with SKU count, price range, ratio, failed price pushes with the error, constraint status |
| PUT | `/admin/variations/:id/price` | price override `{priceMyr}` (or `null` to clear) |
| POST | `/admin/pricing-config` | new markup / FX version |
| POST | `/admin/catalogue/sync` | re-read the catalogue, reprice, re-validate |
| GET | `/admin/refunds?status=` | refunds with items |
| POST | `/admin/refunds/:id/approve` | approve (optionally change per-eSIM amounts) |
| POST | `/admin/refunds/:id/reject` | reject |
| POST | `/admin/refund-items/:id/provider-claim` | mark "credit requested from provider" (ticket ref) |
| POST | `/admin/refund-items/:id/provider-credit` | record the provider credit `{creditUsd}` (0 allowed) |
| POST | `/admin/provider/resume-purchases` | resume after a balance top-up |
| GET | `/admin/jobs?status=FAILED` | job queue inspection |
| GET | `/orders/:id/profit`, `/admin/orders/profit` | profit per order, with sources |
| GET | `/reports/profit-by-day`, `/reports/refund-rate` | reports |

---

## 11. Assumptions

**Provider**

- **Arrays in the webhook signature.** The provider doc does not say how arrays are flattened for signing. I assumed index paths (`data.data[0].iccid`), skipping null and empty values. The rule is in one function (`src/provider/signature.ts`).
- **What the provider charges for.** The cost counts eSIMs that were *issued*. An attempt that definitely failed costs nothing; an issued eSIM always costs its `netPrice`.
- **The catalogue is read from `provider-products.json`**, which the brief gives as the full `products/list` response. Going live means swapping the loader for the paginated API call; the sync itself does not change.
- **"Before activation"** means the provider still reports `NOTACTIVE`. An eSIM that is installed but has never connected has used no days, so it is suggested at 100 %.
- **Card features are not in the catalogue.** It has no `cardType`, `mccList` or `lastModifiedTime`. Termination is therefore attempted, and "not supported" is tolerated. Change detection uses a content hash.
- **Activation and validity.** Every product is `AUTO_ACTIVATE` with 60-day validity, so no start date is sent.
- **HK & Macau 100GB/day** is listed as "100GB" (not "Unlimited") and grouped with the Unlimited family.
- **Catalogue anomaly.** The China 1GB/5-day data plan costs more than the 1GB/7-day one. It is kept as the provider sells it.

**Shopee and Lazada**

- **Orders being cancelled are not bought.** Shopee `IN_CANCEL` starts no purchase, and cancelled lines of a Lazada order are skipped.
- **Refunds arrive by push only** (the brief says callbacks). Orders also have a poll; a return poll is a next step.
- **Access tokens** for Shopee and Lazada come from `.env`. They expire, so going live needs a token-refresh job.
- **Push codes.** Shopee push code 3 is order status and code 29 is return update. Lazada `message_type` 0 is trade order and 10 is reverse order. Verify these against the console before going live.
- **Digital delivery** is reported as Shopee `ship_order` and Lazada `/order/sof/delivered`. Both depend on the shop's product category and should be confirmed.
- **Marketplace refund amounts** are taken as reported and split over the refunded eSIMs by price.

**Money and pricing**

- **`POST /orders` and the order routes are called by the website's own backend**, which signs buyers in. They carry no buyer login themselves and must not be exposed publicly.
- **The website takes payment** before calling `POST /orders`; a payment stub is used. The gateway fee is 3 % (configurable).
- **FX.** One USD→MYR rate (4.00) is stored per purchase. Provider credits use the purchase's rate.
- **Rounding** is half-up to 2 decimals. The brief's example prices are exactly cost × 6, so no other rounding rule was needed.

---

## 12. What I would do next

- **Run against the real platforms** with sandbox credentials. Most of the risk sits in the exact field names and status values, so I would first add recorded-response contract tests for Shopee and Lazada.
- **Add a small admin UI** for the refund queue, provider-credit entry, held or failed price pushes and VIOLATED listings. Today these are API calls.
- **Regrouping with a migration plan.** When the catalogue changes shape, propose a new grouping as a diff (which SKUs move where), apply it on purpose, and keep the old listing ids where possible.
- **Operations:**
  - alerts on purchases paused (balance), on jobs that keep failing, and on units stuck in purchasing;
  - metrics on time from paid to delivered;
  - a nightly reconciliation of provider charges against our issued eSIMs.
- **Rate limits:**
  - per-channel throttling for price pushes (Shopee and Lazada call limits);
  - batching `update_price` per listing.
- **Real delivery:** email templates, and Shopee and Lazada chat messages with the QR code.
- **Multi-currency and FX history:** a daily rate table instead of one configured rate.
- **Authentication:** a real admin login and roles instead of a shared admin key.
