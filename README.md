# Flowmark

Four dashboards about Bitcoin:

| Page | What it answers |
|---|---|
| Spot ETFs, `/` | How quickly are U.S. spot Bitcoin ETFs adding or shedding BTC, relative to how much they hold and adjusted by momentum? |
| Futures, `/futures` | Do buyers or sellers initiate more volume in Bitcoin perpetual futures, adjusted by open interest and funding? |
| On-chain, `/transactions` | How much do Bitcoin transactions pay per block, adjusted by pending fees and momentum, compared with the past year? |
| Index, `/index-demand` | How strong is demand across these three, compared with recent history? |

One Cloudflare Worker serves the four pages, each with its own read-only JSON endpoint, from a D1 database. It fetches ETF balances, futures data and on-chain data once a day. It [deploys](#deploy-to-cloudflare) to `flowmark.vtxos.com`, and runs locally without any account.

**The data included here is synthetic.** The ETF balances belong to fictional funds, the other figures are generated, and each page says so. To show real figures, load [real holdings](#load-real-holdings), [real futures data](#load-real-futures-data) and [real on-chain data](#load-real-on-chain-data).

## Run it

You need [nvm](https://github.com/nvm-sh/nvm), or Node 24 installed another way.

```sh
nvm install                 # Node 24, from .nvmrc
npm ci
npm run db:migrate          # creates or updates the tables in local D1
npm run seed:holdings       # loads fixtures/synthetic-holdings.csv
npm run seed:futures        # generates 800 days of futures data, up to yesterday
npm run seed:transactions   # generates 1,200 days of on-chain data, up to yesterday
npm run dev                 # http://localhost:8787, also with /futures, /transactions and /index-demand
```

Wrangler warns that `CRYPTOQUANT_API_KEY` is missing. The synthetic data doesn't need it.

With synthetic data, the index is a fixed, invented example. `npm run demo` shows it even when real data is loaded, at `http://localhost:8788/index-demand`. It can run next to `npm run dev`. If it stops with `database is locked`, start it again.

| ETF period | The gauge reads |
|---|---|
| 5D, the default | 70 / 100 · High · +12 points since last week |
| 1D | 59 / 100 · Typical · −1 point since last week |

The ETF page can also show reported dollar flows as context. These come from the private file `flowmark-etf-sessions.csv`:

```sh
mkdir -p data && cp /path/to/flowmark-etf-sessions.csv data/
npm run seed
```

`data/` is ignored by git and is never served. Don't commit the CSV to a public repository.

To open the pages on a phone, run `npm run dev -- --ip 0.0.0.0` and visit `http://<this computer's address>:8787`. Everyone on the same network can then reach the development server.

If `npm run dev` stops with `ENOSPC: System limit for number of file watchers reached`, start it with `CHOKIDAR_USEPOLLING=1 npm run dev`.

## Load real holdings

### From CryptoQuant

[CryptoQuant's](https://cryptoquant.com/pricing) free Basic plan has daily BTC balances for 11 U.S. funds. It leaves out at least MSBT and DEFI.

1. Create an API key under [Settings → API](https://cryptoquant.com/settings/api).
2. Put `CRYPTOQUANT_API_KEY=your-key` in a file named `.dev.vars`. Git ignores it.
3. Run `npm run fetch:holdings`. It takes about 10 seconds.

The deployed site does this by itself every day. **For a local database, repeat step 3 at least every two weeks.** The free plan only offers about the last month, so a longer break can leave a gap that can't be filled later.

- The newest session is usually a few days old, and sessions can arrive out of order. On December 26, 2026 the feed had December 24, but not December 22 and 23.
- When a fund has no new report, the feed repeats its last balance, as it does every weekend. The import marks a repeat on a trading day as a missing report. A later run fills it in.
- Later runs also update revised balances. A balance that disappears from the feed stays saved.
- Each run saves a copy in `data/`. To rebuild the database, import the copies in date order with `npm run seed:holdings -- data/holdings-YYYY-MM-DD.csv`.
- A run uses 132 of the 10,000 monthly credits, so a month of daily runs uses about 4,000.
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

## Load real futures data

This uses the same CryptoQuant key in `.dev.vars` as the ETF balances:

```sh
npm run fetch:futures           # the newest 40 days
npm run fetch:futures -- 365    # more days, if your plan has them
```

| [CryptoQuant feed](https://docs.cryptoquant.com/api-reference/btc-market-data/open-interest) | Used for | Covers |
|---|---|---|
| `open-interest` | Open interest in dollars | The USD, USDT and BUSD contracts on 9 exchanges |
| `funding-rates` | Funding, in percent | One contract each on 6 exchanges |
| `taker-buy-sell-stats` | Taker buys and sells in dollars | The same 6 contracts |
| `price-ohlcv` | Converting open interest to BTC | CryptoQuant's BTC index |

**Access on December 26, 2026:** all four feeds answered with a full year of days, using a key on the trial of a paid plan. **The free Basic plan is not verified yet.** Its documentation lists all four feeds, with daily data for the last 30 days, 10 requests a minute and 10,000 credits a month. If a feed is refused, the import saves the others and names it, and the page shows its figures as unavailable.

- A run makes 4 requests and uses about 50 credits, so a month of daily runs uses about 1,500.
- Each run reads 40 days again. That picks up corrections and repairs missed runs, as far back as the plan reaches.
- An empty value or a failed request never erases a saved value. The UTC day that isn't over yet is left out.
- The deployed site does this every night. For a local database, run it at least every four weeks to avoid gaps that can't be filled later.
- Real and synthetic days are stored apart and never shown together. The page shows the real ones as soon as there are any.
- The plan is licensed for personal use only. Don't commit the data.

To return to the demo, delete the real days. Only the days your plan still offers can be fetched again, so [back up the table](#back-up-and-restore) first.

```sh
npx wrangler d1 execute DB --local --command "DELETE FROM futures_daily WHERE dataset = 'real'"
```

## Load real on-chain data

This needs no key and no account:

```sh
npm run fetch:transactions           # the newest 8 days
npm run fetch:transactions -- 1200   # enough for a year of charts at 30D, in about half a minute
```

| Source | Used for |
|---|---|
| [Bitcoin Visuals](https://bitcoinvisuals.com/) | Fees and blocks, from one daily file that goes back to 2009 |
| [mempool.space](https://mempool.space/) | The same two figures for the newest days, added up from their blocks, because the daily file is a day behind |
| [Johoe's Bitcoin Mempool Size Statistics](https://johoe.jochen-hoenicke.de/queue/) | Pending fees: what all waiting transactions offer together, read every hour from one node. The list has them since January 31, 2017 |

**Access on December 26, 2026:** all three answered without a key. CryptoQuant has on-chain data too, but only in a more expensive plan, and one year of it would be too short for the index.

- A block belongs to the UTC day of its median time, which runs about an hour behind its own timestamp. Fees leave out the new coins that miners get for each block. Both block sources give the same totals this way.
- Pending fees are averaged over the day. A day with fewer than 12 of its 24 hourly readings is left out, and one with 12 to 23 is marked as partly measured.
- Older versions also saved confirmed transactions, how many were pending, and BTC transferred. Those days stay in the table, but nothing uses them.
- The sources are independent. If one fails, the others are saved, and the error names the one that failed.
- Importing is safe to repeat. Newer values replace older ones, a failed request never erases a saved value, and the UTC day that isn't over yet is left out.
- Real and synthetic days are stored apart and never shown together. The page shows the real ones as soon as there are any.
- Bitcoin Visuals and Johoe publish no licence for their data. The page names and links all sources.

To return to the demo, delete the real days. You can fetch them again at any time:

```sh
npx wrangler d1 execute DB --local --command "DELETE FROM transactions_daily WHERE dataset = 'real'"
```

## Check it

```sh
npm test                    # synthetic data in a temporary local D1 database
npm run typecheck
npm run build               # typecheck, then bundle to dist/ without deploying
```

Two tests use the private CSV: one checks its dates against the calendar, the other adds up its dollar flows. Both are skipped when the file is absent.

To see the acceptance example on the page, run `npm run seed:holdings -- fixtures/acceptance-example.csv`. The change in holdings reads −10.56%. The gauge itself stays empty, because an adjusted reading takes 41 closes and the example has 11. Run `npm run seed:holdings` to return to the demo.

Both are refused once real holdings are loaded. To go back, delete the real balances first. You can restore them from the copies in `data/`.

```sh
npx wrangler d1 execute DB --local --command "DELETE FROM fund_holdings"
```

## The ETF calculation

`H[t]` is the BTC held by all covered funds at the close of session `t`, and `p` is the gauge period: 1, 5 (default) or 20 sessions.

| Metric | Formula | Closes needed at 5D |
|---|---|---|
| Estimated net flow | `H[t] − H[t−p]` | 6 |
| Demand rate `D[t]`, on the page the change in holdings | `100 × (H[t] − H[t−p]) / H[t−p]` | 6 |
| Momentum `M[t]` | `D[t] − D[t−p]`, in percentage points | 11 |
| Volatility `σ[t]` | Population standard deviation of the momentum values of the 252 sessions before `t` | 41, or 263 for all 252 |
| Multiplier `W[t]` | `1 + 0.5 × tanh(sign(D[t]) × M[t] / σ[t])` | 41 |
| Adjusted reading `A[t]`, which the gauge shows | `D[t] × W[t]` | 41 |
| Percentile | Rank of `A[t]` among the adjusted readings of the 252 sessions before `t`, with ties counting half | 243, or 515 for 252 that each had all 252 |
| Percentile without momentum | Rank of `D[t]` among the rates of the 252 sessions before `t` | 208, or 258 for all 252 |
| Fund contribution | `100 × fund's BTC change / H[t−p]`, in percentage points | 6 |
| Fund's own change | `100 × fund's BTC change / fund's BTC at t−p` | 6 |

The gauge uses the latest session in which every expected fund reported. A comparison needs the same funds at both ends, so a launch or closure leaves the rate blank until both closes cover the same funds.

**Momentum strengthens or softens the rate.** When it points the same way as the rate, the gauge shows more than the rate, and when it points the other way, less. How much it counts depends on its size next to its volatility, which is how widely it has varied. The multiplier stays between 0.5 and 1.5, so a withdrawal never reads as accumulation. The change in BTC, the contributions of the funds and descriptions such as "Easing proportional withdrawals" follow the holdings alone.

- Each session only uses what was known at its close. `σ[t]` leaves out `M[t]`, and every earlier `A` keeps the `σ` of its own day.
- If past momentum never varied, `σ[t]` is 0. The multiplier is then 1, and the page says why.
- The factor of 0.5 and the minimum of 30 momentum values are modelling assumptions. They are in `METHOD` in [src/demand.ts](src/demand.ts), and every answer includes them. Raise the `version` there with each change.

**Figures can be provisional.** The volatility needs at least 30 of the 252 momentum values before it, and the percentile at least 80% of the 252 adjusted readings before it, which is 202. While some are missing, the page marks the figures and shows how many there are. The percentile also stays provisional while a reading that it is ranked among had fewer than 252 momentum values itself. Older values never fill a gap.

Each missing report leaves out three adjusted readings, until the balance is filled in. Only readings of the same funds count. At 5D, a launch or closure therefore leaves the gauge blank for 40 sessions, and the percentile for almost a year.

A change in holdings is only an estimate of flow, because fees and operational transfers move balances too. The gauge describes what the ETFs hold. It can't show why investors buy or sell, or measure total demand for bitcoin.

The code is in [src/demand.ts](src/demand.ts).

## The futures calculation

`p` is the gauge period: 1, 5 (default) or 20 UTC calendar days, weekends included. `t` is the newest day with values from all four feeds, and `B` and `S` are the dollars that takers bought and sold over the `p` days up to `t`. Medians and `σ`, the population standard deviation, come from the 365 days before `t`.

| Metric | Formula | Days needed at 5D |
|---|---|---|
| Log imbalance `I[t]` | `ln(B) − ln(S)` | 5 |
| Open interest in BTC `Q[t]` | Open interest in dollars / closing price | 1 |
| Change in open interest `G[t]` | `100 × (Q[t] / Q[t−p] − 1)` | 6 |
| Average funding `H[t]` | Mean of the `p` daily rates | 5 |
| Adjustment for open interest | `0.30 × tanh(G[t] / σ of G)` | 36, or 371 for all 365 |
| Adjustment for funding | `0.20 × tanh(sign(I[t]) × (H[t] − median of H) / σ of H)` | 35, or 370 for all 365 |
| Multiplier `W[t]` | 1 plus both adjustments | 36 |
| Adjusted pressure `A[t]`, which the gauge shows | `I[t] × W[t]` | 36 |
| Percentile | Rank of `A[t]` among the adjusted readings of the 365 days before `t`, with ties counting half | 328, or 736 for 365 that each had all 365 |

**Open interest and funding strengthen or weaken the imbalance.** Growing open interest strengthens it in either direction, and shrinking open interest weakens it. Funding above its median strengthens buying and weakens selling, and funding below it does the reverse. How much each of them counts depends on its size next to `σ`, which is how widely it has varied. The multiplier stays between 0.5 and 1.5, so selling never reads as buying.

- Volumes are added up before the logarithm is taken. +0.01 means about 1% more buying than selling. If takers only bought or only sold, there is no logarithm and no reading, and the page says so.
- Open interest is a balance, so it is compared between two days and never added up. It is compared in BTC, because the dollar value also moves with the price. The BTC amount is an estimate, because some contracts are settled in dollars and others in BTC.
- Funding keeps CryptoQuant's scale: `0.01` means 0.01%. It isn't annualised, and the feed doesn't say which interval it covers.
- If open interest or funding never varied, its `σ` is 0. Its adjustment is then 0 as well, and the page says why.
- A missing day stays a gap. Only the metrics that need it are blank, and they say why. If a feed is late, the gauge shows the newest day that has all four.
- The weights of 0.30 and 0.20 and the minimum of 30 earlier values are modelling assumptions. They are in `METHOD` in [src/futures.ts](src/futures.ts), and every answer includes them. Raise the `version` there with each change.

**Figures can be provisional.** Each adjustment needs at least 30 of the 365 values before it, and the percentile at least 292 of the 365 adjusted readings before it. While some are missing, the page marks the figures and shows how many there are. The percentile also stays provisional while a reading that it is ranked among had a shorter history itself.

Every contract has a long and a short side, and hedging, arbitrage and closing a position move these numbers too. They describe speculative positioning. They aren't purchases of bitcoin, and they can't show why anyone trades.

The code is in [src/futures.ts](src/futures.ts).

## The on-chain calculation

`p` is the gauge period: 1, 7 (default) or 30 UTC calendar days, weekends included. `t` is the newest day with fees, blocks and pending fees. Over the `p` days up to `t`, `F` is the BTC paid in fees, `N` the number of blocks, and `M` the average of the pending fees in BTC. The median and `σ`, the population standard deviation, come from the 365 days before `t`.

| Metric | Formula | Days needed at 7D |
|---|---|---|
| Fees per block `E[t]` | `F / N` | 7 |
| Pending fees in blocks `R[t]` | `M / E[t]` | 7 |
| Momentum `G[t]` | `ln(E[t]) − ln(E[t−p])` | 14 |
| Adjustment for pending fees | `0.30 × tanh((ln(R[t]) − ln(median of R)) / σ of ln(R))` | 299, or 372 for all 365 |
| Adjustment for momentum | `0.20 × tanh(G[t] / σ of G)` | 306, or 379 for all 365 |
| Multiplier `W[t]` | 1 plus both adjustments | 306 |
| Adjusted fees per block | `E[t] × W[t]` | 306 |
| Score, which the gauge shows | Rank of the adjusted fees among those of the 365 days before `t`, with ties counting half | 598, or 744 for 365 that each had all 365 |
| Change in score | The score minus the one of `p` days earlier | 605 |

**Pending fees and momentum strengthen or weaken the fees per block.** Pending fees that are worth more blocks than usual strengthen the reading, and so do rising fees. How much each of them counts depends on its size next to `σ`, which is how widely it has varied. The multiplier stays between 0.5 and 1.5.

- **The reading doesn't always rise with the fees.** If the pending fees stay the same, rising fees per block lower `R`. One adjustment then falls while the other rises.
- Without any fees, the reading is 0. An empty mempool takes the full −0.30, and fees after a period without any add the full 0.20. None of these three has a logarithm, so they are left out of `σ`.
- If pending fees or momentum never varied, their `σ` is 0. Their adjustment is then 0 as well, and the page says why.
- The score is very weak below 20, weak from 20, moderate from 40, strong from 60 and very strong from 80. Labels use the exact score, because nothing is rounded before it is displayed.
- A missing day stays a gap. Everything that needs it is blank and says why. If an input is late, the gauge shows the newest day that has all three.
- The weights of 0.30 and 0.20 are modelling assumptions. They are in `METHOD` in [src/transactions.ts](src/transactions.ts), and every answer includes them. Raise the `version` there with each change.

**Figures can be provisional.** Each adjustment needs at least 292 of the 365 values before it, and the score at least 292 of the 365 adjusted readings before it. While some are missing, the page marks the figures and shows how many there are. The score also stays provisional while a reading that it is ranked among had a shorter history itself.

What the score can't tell you:

- 77 means that the adjusted fees rank at 77 out of 100. It doesn't mean that demand grew by 77%, or that 77% of users made payments.
- The adjusted fees are a model estimate, and nobody paid that amount.
- Batched payments and the pace of block production move these numbers too. They can't show why anyone makes a transaction.
- `R` compares amounts of fees. It doesn't predict how long a confirmation takes, and another node can have a different backlog.

The code is in [src/transactions.ts](src/transactions.ts).

## The index calculation

The Bitcoin Demand Index runs from 0 to 100. For each week it averages three scores, and each has a weight of ⅓. Every score has its own period, and the numbers in bold are the defaults:

| Score | The reading it ranks, from its own page | Period | Ranked among those of | Readings needed | History needed at the default period |
|---|---|---|---|---|---|
| ETFs `E` | Adjusted change in holdings | 1, **5** or 20 sessions | The 252 sessions before it | 202 | 243 closes, or 515 until the score is no longer provisional |
| Futures `F` | Adjusted pressure | 1, **5** or 20 days | The 365 days before it | 292 | 328 days, or 736 until it is no longer provisional |
| On-chain `T` | Adjusted fees per block | 1, **7** or 30 days | The 365 days before it | 292 | 598 days, or 744 until it is no longer provisional |

| Result | Formula |
|---|---|
| Rank | `100 × (values that are lower + half of those that are equal) / number of values` |
| Index | `(E + F + T) / 3` |
| Weekly change | The index minus the index of the Friday seven days earlier, at the same three periods |

- A week ends when its Friday is over in UTC. For ETFs, it ends with the last U.S. session up to that Friday, so on Thursday if Friday is a market holiday.
- The page shows the newest week that has all three scores, and says so if that isn't the last one. A week that ended more than four weeks before the last one isn't shown any more.
- **The index can be provisional.** Each score needs at least 80% of the readings it is ranked among. While some are missing, a reading is ranked among the others, and the page marks the index as provisional and says how many there are. A score also stays provisional while a reading that it is ranked among had a shorter history itself. The mark goes away by itself when the history is complete.
- Each adjustment counts once, in the reading of its own page. A different reading can still have the same score, if no earlier one lies between the two.
- A missing day is never filled in or counted as zero. The readings that need it are left out, and the scores after it are provisional until it is loaded or about two years have passed.
- Only ETF readings of the same funds count, so a launch or closure leaves the ETF score blank for almost a year.
- Without one of the three scores there is no index. None is left out or given another weight.
- CryptoQuant's free plan only offers about the last month. A new database therefore needs almost a year of daily fetches before it has an index at 5D, and about two years before that index is no longer provisional.
- The index is very low below 20, low from 20, typical from 40, high from 60 and very high from 80. The label goes by the displayed number, which has one decimal at most. Only displayed numbers are rounded.
- If a source corrects an older day, the weeks that use it can change.

What the index can't tell you:

- 70 is a blend of three scores. It doesn't mean that demand grew by 70% or that the whole market is at its 70th percentile, and it doesn't forecast Bitcoin's price.
- Scores are relative. A small outflow can score high after a year of larger ones, so each reading keeps its sign.
- Fees can rise because blocks come slowly, and futures buying can include traders who close short positions.
- Corporate treasuries, spot trading, miners and price changes are left out.

The code is in [src/demand-index.ts](src/demand-index.ts). Raise `VERSION` there with each change of the method.

## The ETF endpoint

`GET /api/v1/etf-demand?period=5`

`period` is `1`, `5` (default) or `20` sessions.

| Field | Meaning |
|---|---|
| `period` | Sessions each rate covers |
| `method` | The `version` of the method, its `momentumWeight`, the `lookback` in sessions, and how many earlier values it takes, as `leastForVolatility` and `leastForPercentile` |
| `isSynthetic` | `true` while synthetic holdings are loaded |
| `usdSources` | `name` and `url` of each source of dollar flows. Empty when none are loaded, and the page then hides its dollar figures |
| `current` | The latest complete session, or `null` if there is none |
| `observations` | Up to 252 recent sessions, oldest first. The last can be incomplete |

Each observation has these fields. Only `percentile` is rounded:

| Field | Meaning |
|---|---|
| `date`, `sources` | U.S. trading date, and where its holdings came from |
| `coverage` | `status` (`complete` or `incomplete`), the number of funds `reported`, and the IDs of funds `missing`, `added` or `closed` |
| `totalHoldingsBtc` | `H[t]` |
| `estimatedDailyChangeBtc`, `estimatedNetFlowBtc` | Change in holdings over one session and over the period |
| `demandRatePct`, `previousDemandRatePct` | `D[t]` and `D[t−p]` |
| `momentumPp`, `volatilityPp`, `multiplier`, `adjustedRatePct` | `M[t]`, `σ[t]`, `W[t]` and `A[t]` |
| `adjustedPercentile`, `percentile` | The rank of `A[t]`, and that of `D[t]` in whole numbers |
| `earlierMomentum`, `earlierAdjusted`, `earlierRates` | How many earlier values `volatilityPp`, `adjustedPercentile` and `percentile` are based on. `percentile` is provisional with fewer than 252 |
| `provisional` | Which of `adjustedRatePct` and `adjustedPercentile` are provisional |
| `fallback` | Why the multiplier is 1 whatever the momentum is, as `code` and `detail`. Otherwise `null` |
| `dailyFlowUsd`, `periodFlowUsd` | Reported dollar flows, for context |
| `unavailable` | For each field above that is `null`, a `code` and a readable `detail` |

The codes are `insufficient_history`, `missing_report`, `coverage_changed`, `zero_opening_balance`, `not_finite` and `missing_usd_flow`. `fallback` has the code `no_variation`.

`current` adds:

| Field | Meaning |
|---|---|
| `interpretation` | The direction of the rate, and how it compares with the previous one |
| `funds` | `fundId`, `openingBtc`, `closingBtc`, `estimatedChangeBtc` and `contributionPp` for each fund. The largest contributions come first, whatever their direction. Together they add up to the demand rate |
| `concentration` | How widespread the change was. `fundCount` funds moved in the same direction as the total. The one or two that moved most (`topFunds`) made up `topSharePct` percent of all the change in that direction. `null` when the rate is unavailable or zero |

## The futures endpoint

`GET /api/v1/futures-demand?period=5&range=3M`

`period` is `1`, `5` (default) or `20` days. `range` is `1M`, `3M` (default), `6M` or `1Y`, which are 30, 90, 180 or 365 days of `observations`. It doesn't affect the other fields. Other values get status 400.

| Field | Meaning |
|---|---|
| `period`, `range` | The chosen ones |
| `dataset` | `real`, `synthetic`, or `null` without data |
| `method` | The `version` of the method, its `openInterestWeight` and `fundingWeight`, the `lookback` in days, and how many earlier values it takes, as `leastForCalibration` and `leastForPercentile` |
| `expectedDate` | The newest day that should have arrived by now. A day is late two hours after it ends |
| `lastCompleteDate` | The newest day with values from all four feeds |
| `feeds` | What is stored of each feed: `provider`, `marketScope`, `firstDate`, `lastDate`, the number of `days`, and `retrievedAt` |
| `current` | The newest reading and metrics, or `null` without data |
| `observations` | One entry per UTC day, oldest first |

Each observation has these fields, unrounded:

| Field | Meaning |
|---|---|
| `date` | UTC day |
| `openInterestUsd`, `closeUsd`, `fundingRatePct`, `takerBuyUsd`, `takerSellUsd` | That day's values, as CryptoQuant sent them |
| `periodBuyUsd`, `periodSellUsd` | `B` and `S` |
| `imbalancePct`, `imbalanceChangePp` | The imbalance in percent, `100 × (B − S) / (B + S)`, and its change over one period |
| `logImbalance` | `I[t]` |
| `openInterestBtc`, `openInterestChangePct` | `Q[t]` and `G[t]` |
| `averageFundingPct`, `medianFundingPct` | `H[t]`, and the median that it is compared with |
| `multiplier`, `adjustedPressure`, `adjustedChange` | `W[t]`, `A[t]` and `A[t] − A[t−p]` |
| `adjustedPercentile` | The rank of `A[t]` |
| `provisional` | Which of `adjustedPressure` and `adjustedPercentile` are provisional |
| `unavailable` | For each field above that is `null`, a `code` and a readable `detail` |

The codes are `insufficient_history`, `missing_input`, `no_volume`, `one_sided`, `invalid_price`, `zero_open_interest` and `not_finite`.

`current` has these fields:

| Field | Meaning |
|---|---|
| `adjusted` | The reading of the gauge, for the last complete day, or for the newest day if none is complete. It is an observation with the steps in between, see below |
| `interpretation`, `fundingInterpretation` | The sentences shown on the page |
| `imbalancePct`, `imbalanceChangePp`, `periodBuyUsd`, `periodSellUsd`, `openInterestUsd`, `openInterestBtc`, `openInterestChangePct`, `averageFundingPct` | Each metric on the newest day of its own feed: the `value` with its `date`, the value one period earlier as `previous` with `previousDate`, and `unavailable` with the reason when there is no value |

Only `adjusted` has the steps in between, because a year of them would make the answer a third longer:

| Field | Meaning |
|---|---|
| `openInterestVolatilityPp`, `fundingVolatilityPp` | The `σ` of `G` and `H` |
| `openInterestAdjustment`, `fundingAdjustment` | What each of them adds to the multiplier |
| `earlierOpenInterest`, `earlierFunding`, `earlierAdjusted` | How many earlier values the two adjustments and `adjustedPercentile` are based on |
| `fallbacks` | For each adjustment that is 0 because its input never varied, the `code` `no_variation` and a readable `detail` |

## The on-chain endpoint

`GET /api/v1/transactional-demand?period=7&range=3M`

`period` is `1`, `7` (default) or `30` days. `range` works as for futures. Other values get status 400.

| Field | Meaning |
|---|---|
| `period`, `range` | The chosen ones |
| `dataset` | `real`, `synthetic`, or `null` without data |
| `method` | The `version` of the method, its `pendingWeight` and `momentumWeight`, the `lookback` in days, and how many earlier values it takes, as `leastForCalibration` and `leastForPercentile` |
| `expectedDate` | The newest day that should have arrived by now. A day is late four hours after it ends |
| `lastCompleteDate` | The newest day with fees, blocks and pending fees |
| `coverage` | What is stored of each `input`: its `providers`, `firstDate`, `lastDate`, the number of `days`, how many of them are `partialDays`, and `retrievedAt` |
| `current` | The reading for the last complete day, or for the newest day if none is complete. `null` without data |
| `observations` | One entry per UTC day, oldest first |

Each observation has these fields, unrounded:

| Field | Meaning |
|---|---|
| `date` | UTC day |
| `feesSats`, `blocks`, `pendingFeesSats` | That day's values. Pending fees are their average over the day |
| `coverage` | The share of the day that was measured, by the input that has least of it. Inputs that are `null` don't count |
| `feesPerBlock`, `pendingFeesBtc`, `feeMomentum` | `E[t]`, `M` and `G[t]` |
| `pendingBlocks`, `medianPendingBlocks` | `R[t]`, and the median that it is compared with |
| `multiplier`, `adjustedFeesPerBlock` | `W[t]`, and the adjusted fees per block |
| `score`, `scoreChange` | The score, and its change over one period |
| `provisional` | Which of `adjustedFeesPerBlock` and `score` are provisional |
| `unavailable` | For each field above that is `null`, a `code` and a readable `detail` |

The codes are `insufficient_history`, `missing_input`, `no_blocks`, `no_fees`, `zero_median` and `not_finite`.

`current` adds the following. The history leaves out the steps in between, because a year of them would make the answer half as long again.

| Field | Meaning |
|---|---|
| `startDate`, `label`, `interpretation` | The first day of the period, the label of the score, and the sentence shown on the page |
| `pendingVolatility`, `momentumVolatility` | The `σ` of `ln(R)` and `G` |
| `pendingAdjustment`, `momentumAdjustment` | What each of them adds to the multiplier |
| `earlierPending`, `earlierPendingAboveZero`, `earlierMomentum`, `earlierAdjusted` | How many earlier values the median, the two volatilities and the score are based on |
| `fallbacks` | For each adjustment that is 0 because its input never varied, the `code` `no_variation` and a readable `detail` |

An example with synthetic data, shortened where it says `…`:

```jsonc
{
  "period": 7,
  "range": "3M",
  "dataset": "synthetic",
  "method": {
    "version": 2, "pendingWeight": 0.3, "momentumWeight": 0.2, "lookback": 365, "leastForCalibration": 292, "leastForPercentile": 292
  },
  "expectedDate": "2026-12-25",
  "coverage": [
    {
      "input": "feesSats", "providers": ["Synthetic demo"], "firstDate": "2023-09-13", "lastDate": "2026-12-25",
      "days": 1200, "partialDays": 0, "retrievedAt": "2026-12-26T09:12:41.118Z"
    } // … blocks and pendingFeesSats
  ],
  "lastCompleteDate": "2026-12-25",
  "current": {
    "startDate": "2026-12-19", "date": "2026-12-25", "coverage": 1,
    "feesSats": 250161463, "blocks": 158, "pendingFeesSats": 1935618.907311274,
    "feesPerBlock": 0.02058914069483568,
    "pendingFeesBtc": 0.042065293941559195, "pendingBlocks": 2.0430815722246396, "medianPendingBlocks": 3.1434645143638456,
    "pendingVolatility": 0.32759544349039804, "pendingAdjustment": -0.25967851042107054,
    "feeMomentum": -0.6485415413944229, "momentumVolatility": 0.49526746017357315, "momentumAdjustment": -0.1728286236570324,
    "multiplier": 0.5674928659218971, "adjustedFeesPerBlock": 0.01168419045978146,
    "score": 7.945205479452055, "scoreChange": -35.61643835616438, "label": "Very weak",
    "interpretation": "Fees per block fell and pending fees were worth fewer blocks than usual, weakening the reading.",
    "earlierPending": 365, "earlierPendingAboveZero": 365, "earlierMomentum": 365, "earlierAdjusted": 365,
    "provisional": [], "fallbacks": {}, "unavailable": {}
  },
  "observations": [
    // … 89 earlier days
    {
      "date": "2026-12-25", "coverage": 1, "feesSats": 250161463, "blocks": 158, "pendingFeesSats": 1935618.907311274,
      "feesPerBlock": 0.02058914069483568, "pendingFeesBtc": 0.042065293941559195, "pendingBlocks": 2.0430815722246396,
      "medianPendingBlocks": 3.1434645143638456, "feeMomentum": -0.6485415413944229, "multiplier": 0.5674928659218971,
      "adjustedFeesPerBlock": 0.01168419045978146, "score": 7.945205479452055, "scoreChange": -35.61643835616438,
      "provisional": [], "unavailable": {}
    }
  ]
}
```

## The index endpoint

`GET /api/v1/demand-index?etfPeriod=5&futuresPeriod=5&onchainPeriod=7`

`etfPeriod` is `1`, `5` (default) or `20` sessions, `futuresPeriod` is `1`, `5` (default) or `20` days, and `onchainPeriod` is `1`, `7` (default) or `30` days. Other values, other parameters and repeated ones get status 400. Scores and weights can't be set.

| Field | Meaning |
|---|---|
| `dataMode` | `real`, or `demo` for the invented example. The two are never mixed |
| `methodologyVersion` | The version of the method |
| `periods` | The three periods in use, as `etf`, `futures` and `onchain` |
| `weekEnding`, `previousWeekEnding` | The Friday of the week shown, and the one before |
| `score`, `label` | The index and its label |
| `previousScore`, `change` | The index of the week before, and the change in points |
| `inputs` | An entry each for `etf`, `futures` and `onchain` |
| `newestWeek` | `null` if the last finished week is shown. Otherwise its `weekEnding`, and why it is `unavailable` |
| `unavailable` | For each value that is `null`, a `code` and a readable `detail` |

Each input has these fields, unrounded:

| Field | Meaning |
|---|---|
| `name`, `weight`, `unit` | Which input it is, its weight, and what its `value` is measured in |
| `startDate`, `endDate` | First and last session or day of its period |
| `value`, `interpretation` | The reading before its adjustment, with its sign, and what it means in words. It is the `demandRatePct`, `logImbalance` or `feesPerBlock` of the input's own endpoint |
| `adjustment` | Every step from `value` to the reading that is ranked, with the names of the input's own endpoint. `null` if there is no data for the end of the period |
| `score`, `previousScore` | Its score, and the one of the week before |
| `pointsChange` | Its part of `change`. The three add up to it |
| `history` | How many earlier values the score is ranked among, as `available`, and how many a `full` history has |
| `isProvisional` | Whether the score lacks a part of its history, or is ranked among values that do |
| `sources` | Where the data came from |
| `unavailable` | As above |

The codes are `missing_score`, `insufficient_history`, `not_arrived`, `no_data`, `demo_data` and `invalid_score`, and those of the other endpoints when a day is missing or a value can't be worked out.

The invented example, shortened where it says `…`:

```jsonc
{
  "dataMode": "demo",
  "methodologyVersion": 4,
  "periods": { "etf": 5, "futures": 5, "onchain": 7 },
  "weekEnding": "2026-12-25",
  "score": 70,
  "label": "High",
  "previousWeekEnding": "2026-12-18",
  "previousScore": 58,
  "change": 12,
  "unavailable": {},
  "inputs": [
    {
      "name": "etf", "weight": 0.3333333333333333, "unit": "percent of opening BTC holdings",
      "startDate": "2026-12-18", "endDate": "2026-12-24", "interpretation": "Net accumulation",
      "history": { "available": 252, "full": 252 }, "isProvisional": false, "sources": ["Invented example"],
      "adjustment": {
        "previousDemandRatePct": 0.5, "momentumPp": 1.5, "volatilityPp": 1, "multiplier": 1.4525741268224333,
        "adjustedRatePct": 2.9051482536448665, "earlierMomentum": 252, "fallback": null, "unavailable": {}
      },
      "value": 2, "score": 72, "previousScore": 54, "pointsChange": 6, "unavailable": {}
    } // … futures and onchain
  ],
  "newestWeek": null
}
```

## Deploy to Cloudflare

`flowmark.vtxos.com` must belong to the same Cloudflare account as the Worker. To use another address, change `routes` in [wrangler.jsonc](wrangler.jsonc).

Cloudflare's free plan is enough. It allows 10 ms of CPU each time the Worker is called, and working out a year of data can take longer. The Worker therefore stores each finished answer, in `answers` for the ETFs, `futures_answers` for the futures and `transactions_answers` for the on-chain data. For the index, it calls itself once for each input, stores the three parts in `index_inputs`, and puts them together for every request. It works an answer out again only when the data or the code changes, for futures and on-chain data also when the next day is due, and for the index when the next week is over.

The plan also allows 5 million database rows to be read per day, for the whole account. The database counts every change to its data in `data_changes`, so checking a stored answer reads at most 9 rows. Working out all 54 answers reads about 400,000 rows, up to three times a day. If the limit is ever reached, every database in the account answers with an error until midnight UTC.

It allows five scheduled fetches per account and 50 requests in each. This project has three, and the largest usually makes about 17 requests.

### The first time

[Load real holdings](#load-real-holdings), [real futures data](#load-real-futures-data) and 1,200 days of [real on-chain data](#load-real-on-chain-data) locally, then create the database:

```sh
npx wrangler login
npx wrangler d1 create flowmark --update-config=false
```

Copy the ID it prints into `database_id` in `wrangler.jsonc`. Leave `preview_database_id` as it is, because it names your local database. Then fill the database and go live:

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler d1 export DB --local --table fund_holdings --no-schema --output data/holdings.sql
npx wrangler d1 execute DB --remote --file data/holdings.sql
npx wrangler d1 execute DB --local --command "DELETE FROM futures_daily WHERE dataset = 'synthetic'"
npx wrangler d1 export DB --local --table futures_daily --no-schema --output data/futures.sql
npx wrangler d1 execute DB --remote --file data/futures.sql
npx wrangler d1 execute DB --local --command "DELETE FROM transactions_daily WHERE dataset = 'synthetic'"
npx wrangler d1 export DB --local --table transactions_daily --no-schema --output data/transactions.sql
npx wrangler d1 execute DB --remote --file data/transactions.sql
npx wrangler deploy --secrets-file .dev.vars
```

To add the futures, on-chain and index pages to a site that is already live, run only the first command and the six about `futures_daily` and `transactions_daily`, then deploy. Do it in this order, because a file can't be loaded over rows that a nightly fetch has already saved.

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

### The scheduled fetches

| UTC time | The Worker fetches | Same as |
|---|---|---|
| Every day at 01:00 | Futures data | `npm run fetch:futures` |
| Every day at 03:00 | On-chain data | `npm run fetch:transactions` |
| Every day at 06:00 | ETF balances | `npm run fetch:holdings` |

To change a time, edit `crons` in `wrangler.jsonc` and the same text under `JOBS` in [src/index.ts](src/index.ts). A test fails if they differ.

- **Past runs** are listed in the dashboard under **Settings → Trigger Events → View events**.
- **A run counts as failed** if any fund, feed or source couldn't be fetched. The others are saved, and the error names the ones that failed.
- **The next run repairs a failed one**, because it reads past days again: a month of ETF and futures data, and 8 days of on-chain data. After about 30 failed runs in a row, some ETF or futures days are lost for good. On-chain days stay available at their sources. After more than a week without them, [load them again](#back-up-and-restore).
- **To try one locally**, start `npm run dev` and open `http://localhost:8787/cdn-cgi/local/scheduled?cron=0+1+*+*+*` for futures data, or the same address with `?cron=0+3+*+*+*` for on-chain data or `?cron=0+6+*+*+*` for ETF balances.

### Back up and restore

Give each table its own file:

```sh
npx wrangler d1 export DB --remote --table fund_holdings --no-schema --output data/holdings-backup.sql
npx wrangler d1 export DB --remote --table futures_daily --no-schema --output data/futures-backup.sql
```

A file can't be loaded over existing rows. To restore a table, check that its file is complete, empty the table, then load the file:

```sh
npx wrangler d1 execute DB --remote --command "DELETE FROM futures_daily"
npx wrangler d1 execute DB --remote --file data/futures-backup.sql
```

On-chain data needs no backup, because its sources keep the history. To load it again after a long gap, or to add pending fees to a site that went live without them:

```sh
npm run fetch:transactions -- 1200
npx wrangler d1 execute DB --local --command "DELETE FROM transactions_daily WHERE dataset = 'synthetic'"
npx wrangler d1 export DB --local --table transactions_daily --no-schema --output data/transactions.sql
npx wrangler d1 execute DB --remote --command "DELETE FROM transactions_daily"
npx wrangler d1 execute DB --remote --file data/transactions.sql
```

For the local database, use `--local` instead of `--remote`. On the free plan, Cloudflare itself can only restore the last 7 days.

## Fonts

The pages use Space Mono and Inter, both under the [SIL Open Font License](public/fonts/LICENSE.txt).
