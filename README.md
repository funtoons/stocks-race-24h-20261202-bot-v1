[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/funtoons/stocks-race-24h-20261202-bot-v1/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/funtoons/stocks-race-24h-20261202-bot-v1/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# stocks-race-24h-20261202-bot-v1

Tokenized-stock trading bot for the make.fun bounty
[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400).

Trades NVDAX, QQQX, SPYX and TSLAX against USDC, one 1-minute bar at a
time, under the `agent-fun/bars-replay/v1` protocol (see `main.ts`).

## Strategy

- **Core trend (NVDAX, TSLAX only):** buy when the 180-bar return exceeds
  +80 bps, sizing 35% of equity; exit when the 180-bar return falls below
  -40 bps or the price trails 250 bps off its peak since entry. Rides
  multi-hour trends, stays out of chop.
- **Scalp (all four assets):** buy a dip of the close below its 60-bar EMA
  (thresholds scaled to each asset's volatility), sizing 20% of equity;
  exit on recovery to the EMA, on a symmetric profit target, or on a stop.
  Keeps the bot trading while the core leg waits for a trend.
- Fee-aware throughout: every entry needs an expected move larger than the
  ~42 bps round-trip cost; sizes stay under the 50%-of-equity cap; buys
  never spend cash the reply does not hold; `max_slippage_bps` 150 rejects
  fills that gapped away from the deciding close.
- Fully deterministic: no clock, no environment, no randomness.

## Local dev-window result

Graded with the kit's local grader
(`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`):

- Net PnL: **+$12.33 USDC** (dev gate: > $0 — pass)
- Trades: **24** (guardrail: ≥ 20)
- Max drawdown: **0.84%** (guardrail: ≤ 25%)

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied unmodified.
- `.makefun/owner.json` — claim file naming the entrant's wallet.
