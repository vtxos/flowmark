# Flowmark

How quickly are U.S. spot Bitcoin ETFs adding or shedding BTC, relative to how much they hold?

One Cloudflare Worker serves a dashboard and a read-only JSON endpoint from a D1 database, and fetches new balances every Monday. It [deploys](#deploy-to-cloudflare) to `flowmark.vtxos.com`, and runs locally without any account.

**The holdings included here are synthetic.** They are invented balances for fictional funds, labelled as such on the page. To show real figures, [load real holdings](#load-real-holdings).

## Run it

You need [nvm](https://github.com/nvm-sh/nvm), or Node 24 installed another way.

```sh
nvm install                 # Node 24, from .nvmrc
npm ci
npm run db:migrate          # creates or updates the tables in local D1
npm run seed:holdings       # loads fixtures/synthetic-holdings.csv
npm run dev                 # http://localhost:8787
```

Wrangler warns that `CRYPTOQUANT_API_KEY` is missing. The synthetic data doesn't need it.

The dashboard can also show reported dollar flows as context. These come from the private file `flowmark-etf-sessions.csv`:

```sh
mkdir -p data && cp /path/to/flowmark-etf-sessions.csv data/
npm run seed
```

`data/` is ignored by git and is never served. Don't commit the CSV to a public repository.

To open the page on a phone, run `npm run dev -- --ip 0.0.0.0` and visit `http://<this computer's address>:8787`. Everyone on the same network can then reach the development server.

If `npm run dev` stops with `ENOSPC: System limit for number of file watchers reached`, start it with `CHOKIDAR_USEPOLLING=1 npm run dev`.

## Load real holdings

### From CryptoQuant

[CryptoQuant's](https://cryptoquant.com/pricing) free Basic plan has daily BTC balances for 11 U.S. funds. It leaves out at least MSBT and DEFI.

1. Create an API key under [Settings → API](https://cryptoquant.com/settings/api).
2. Put `CRYPTOQUANT_API_KEY=your-key` in a file named `.dev.vars`. Git ignores it.
3. Run `npm run fetch:holdings`. It takes about 10 seconds.

The deployed site does this by itself every Monday. **For a local database, repeat step 3 at least every two weeks.** The free plan only offers about the last month, so a longer break can leave a gap that can't be filled later.

- The newest session is a few days old. On December 25, 2026 it was December 21.
- When a fund has no new report, the feed repeats its last balance, as it does every weekend. The import marks a repeat on a trading day as a missing report. A later run fills it in.
- Later runs also update revised balances. A balance that disappears from the feed stays saved.
- Each run saves a copy in `data/`. To rebuild the database, import the copies in date order with `npm run seed:holdings -- data/holdings-YYYY-MM-DD.csv`.
- A run uses 132 of the 10,000 monthly credits.
- A run asks for the newest 40 days. To load older ones from a paid plan, raise `DAYS` in [src/holdings.ts](src/holdings.ts) for one local run.
- The plan is licensed for personal use only.

### From a file

```sh
npm run seed:holdings -- path/to/holdings.csv
```

The file needs this header and one row per fund and U.S. trading session:

```csv
session_date,fund_id,closing_btc,net_flow_btc,net_flow_usd,aum_usd,status,source
2026-12-22,AAA,1234.56789012,,,,reported,Issuer website
2026-12-23,AAA,,,,,missing,Issuer website
```

| Column | Meaning |
|---|---|
| `session_date` | A day U.S. exchanges were open, YYYY-MM-DD |
| `fund_id` | Capital letters, digits and hyphens |
| `closing_btc` | BTC held at the close, with up to 8 decimals. Stored as whole satoshis |
| `net_flow_btc`, `net_flow_usd` | Flows the fund itself reported. Optional, and never mixed with estimates |
| `aum_usd` | Assets under management in whole dollars. Optional |
| `status` | `reported`, `missing` (expected but not published) or `closed` (the fund has stopped) |
| `source` | Where the figures came from. Anything starting with "Synthetic" is treated as synthetic |

- Importing is safe to repeat. Rows are replaced by date and fund, and an invalid file changes nothing.
- Synthetic and real balances never mix. The first real import removes the synthetic rows, and synthetic files are then refused.
- A fund is expected in every session from its first record until it is marked `closed`. A gap counts as a missing report, never as zero.
- Market holidays are worked out in [src/calendar.ts](src/calendar.ts). Add one-off closures there.

## Check it

```sh
npm test                    # synthetic data in a temporary local D1 database
npm run typecheck
npm run build               # typecheck, then bundle to dist/ without deploying
```

Two tests use the private CSV: one checks its dates against the calendar, the other adds up its dollar flows. Both are skipped when the file is absent.

To see the acceptance example on the page, run `npm run seed:holdings -- fixtures/acceptance-example.csv`. The gauge reads −10.56%. Run `npm run seed:holdings` to return to the demo.

Both are refused once real holdings are loaded. To go back, delete the real balances first. You can restore them from the copies in `data/`.

```sh
npx wrangler d1 execute DB --local --command "DELETE FROM fund_holdings"
```

## The calculation

`H[t]` is the BTC held by all covered funds at the close of session `t`, and `p` is the gauge period: 1, 5 (default) or 20 sessions.

| Metric | Formula | Closes needed at 5D |
|---|---|---|
| Estimated net flow | `H[t] − H[t−p]` | 6 |
| Demand rate `D[t]` | `100 × (H[t] − H[t−p]) / H[t−p]` | 6 |
| Momentum | `D[t] − D[t−p]`, in percentage points | 11 |
| Percentile | Rank of `D[t]` among the 252 rates just before it, with ties counting half | 258 |
| Fund contribution | `100 × fund's BTC change / H[t−p]`, in percentage points | 6 |
| Fund's own change | `100 × fund's BTC change / fund's BTC at t−p` | 6 |

The gauge uses the latest session in which every expected fund reported. A comparison needs the same funds at both ends, so a launch or closure leaves the rate blank until both closes cover the same funds.

The percentile needs all 252 earlier rates. One missing report, launch or closure therefore leaves it blank for about a year of sessions. Filling in the missing balance restores it.

A change in holdings is only an estimate of flow, because fees and operational transfers move balances too. The gauge describes what the ETFs hold. It can't show why investors buy or sell, or measure total demand for bitcoin.

The code is in [src/demand.ts](src/demand.ts).

## Endpoint

`GET /api/v1/etf-demand?period=5`

`period` is `1`, `5` (default) or `20` sessions.

| Field | Meaning |
|---|---|
| `period` | Sessions each rate covers |
| `isSynthetic` | `true` while synthetic holdings are loaded |
| `usdSources` | `name` and `url` of each source of dollar flows. Empty when none are loaded, and the page then hides its dollar figures |
| `current` | The latest complete session, or `null` if there is none |
| `observations` | Up to 252 recent sessions, oldest first. The last can be incomplete |

Each observation has these fields, unrounded:

| Field | Meaning |
|---|---|
| `date`, `sources` | U.S. trading date, and where its holdings came from |
| `coverage` | `status` (`complete` or `incomplete`), the number of funds `reported`, and the IDs of funds `missing`, `added` or `closed` |
| `totalHoldingsBtc` | `H[t]` |
| `estimatedDailyChangeBtc`, `estimatedNetFlowBtc` | Change in holdings over one session and over the period |
| `demandRatePct`, `previousDemandRatePct` | `D[t]` and `D[t−p]` |
| `momentumPp`, `percentile` | As above |
| `dailyFlowUsd`, `periodFlowUsd` | Reported dollar flows, for context |
| `unavailable` | For each field above that is `null`, a `code` and a readable `detail` |

The codes are `insufficient_history`, `missing_report`, `coverage_changed`, `zero_opening_balance`, `comparison_unavailable` and `missing_usd_flow`.

`current` adds:

| Field | Meaning |
|---|---|
| `interpretation` | The direction of the rate, and how it compares with the previous one |
| `funds` | `fundId`, `openingBtc`, `closingBtc`, `estimatedChangeBtc` and `contributionPp` for each fund. The largest contributions come first, whatever their direction. Together they add up to the demand rate |
| `concentration` | How widespread the change was. `fundCount` funds moved in the same direction as the total. The one or two that moved most (`topFunds`) made up `topSharePct` percent of all the change in that direction. `null` when the rate is unavailable or zero |

## Deploy to Cloudflare

`flowmark.vtxos.com` must belong to the same Cloudflare account as the Worker. To use another address, change `routes` in [wrangler.jsonc](wrangler.jsonc).

Cloudflare's free plan is enough. It allows 10 ms of CPU per request, and working out a year of sessions can take longer. The Worker therefore stores each finished answer in the `answers` table and works it out again only when the data or the code changes.

### The first time

[Load real holdings](#load-real-holdings) locally, then create the database:

```sh
npx wrangler login
npx wrangler d1 create flowmark --update-config=false
```

Copy the ID it prints into `database_id` in `wrangler.jsonc`. Leave `preview_database_id` as it is, because it names your local database. Then fill the database and go live:

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler d1 export DB --local --table fund_holdings --no-schema --output data/holdings.sql
npx wrangler d1 execute DB --remote --file data/holdings.sql
npx wrangler deploy --secrets-file .dev.vars
```

The last command also stores the API key as a secret. Dollar flows aren't copied, so the public page doesn't show any. In its output, `env.DB` is labelled with the local database's ID. The deployed Worker uses `database_id`.

### Every change after that

Connect the repository once:

1. On GitHub, open the organisation's **Settings → GitHub Apps → Cloudflare Workers and Pages** and give the app access to `flowmark`.
2. In the Cloudflare dashboard, open **Workers & Pages → flowmark → Settings → Builds → Connect**, pick `vtxos/flowmark` and enter:

| Setting | Value |
|---|---|
| Production branch | `main` |
| Build command | `npm test && npm run typecheck` |
| Deploy command | `npx wrangler deploy` |
| Preview builds | Off |

Every push to `main` is then tested and deployed. The build can't change the database, so before pushing code that needs a new migration, run `npx wrangler d1 migrations apply DB --remote` yourself.

### The weekly fetch

Every Monday at 06:00 UTC, the Worker runs the same import as `npm run fetch:holdings`. To change the time, edit `crons` in `wrangler.jsonc`.

- **Past runs** are listed in the dashboard under **Settings → Trigger Events → View events**.
- **A run counts as failed** if any fund couldn't be fetched. The other funds are saved, and the error names the ones that failed.
- **The next run repairs a failed one**, because it reads the whole month again. After three failures in a row, some sessions are lost for good.
- **To try it locally**, start `npm run dev` and open `http://localhost:8787/cdn-cgi/local/scheduled`.
- **To back up the balances**, run `npx wrangler d1 export DB --remote --table fund_holdings --no-schema --output data/backup.sql`. On the free plan, Cloudflare itself can only restore the last 7 days.

## Fonts

The page uses Space Mono and Inter, both under the [SIL Open Font License](public/fonts/LICENSE.txt).
