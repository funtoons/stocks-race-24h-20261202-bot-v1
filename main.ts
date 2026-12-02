// Tokenized-stock trading bot for the make.fun 24h stocks race.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends a hello once, then one
// batch per minute (one bar per asset), and the bot answers each batch with
// orders that fill at the next bar's open. Terms used throughout: hello,
// batch, orders, bar.
//
// Strategy (designed from the dev window's own statistics, tuned on its first
// 12 hours and validated on its second 12 hours):
//   * CORE TREND (NVDAX, TSLAX only — the two assets whose 1-minute moves are
//     large enough to clear the ~42 bps round-trip cost): buy when the
//     180-bar return exceeds +80 bps, sizing 35% of equity; exit when the
//     180-bar return falls below -40 bps or the price trails 250 bps off its
//     peak since entry. This rides multi-hour trends and stays out of chop.
//   * SCALP (all four assets): buy a dip of the close below its 60-bar EMA
//     (NVDAX 60 bps, TSLAX 45, QQQX 20, SPYX 12 — scaled to each asset's
//     volatility), sizing 20% of equity; exit when the price recovers to the
//     EMA, or at a symmetric profit target, or at a stop. The scalp leg is
//     roughly PnL-neutral on its own; its job is to keep the bot trading
//     (guardrail: at least 20 trades) while the core leg waits for a trend.
//   * Everything is fee-aware: every entry needs an expected move larger than
//     the round trip, sizes stay under the 50%-of-equity cap, buys never
//     spend cash the reply does not hold, and max_slippage_bps (150) rejects
//     a fill that gapped away from the close the order was decided on.
//   * Fully deterministic: no clock, no environment, no randomness — every
//     decision is a pure function of the bars seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MICRO = 1_000_000n; // quote units per USDC
const MAX_SLIPPAGE_BPS = 150;
const CORE_LOOKBACK = 180; // bars for the trend return
const CORE_ENTER_BPS = 80; // 180-bar return that opens a core position
const CORE_EXIT_BPS = -40; // 180-bar return that closes a core position
const CORE_TRAIL_BPS = 250; // bps off the peak since entry that closes core
const CORE_SIZE_BPS = 3500; // 35% of equity per core position
const SCALP_SIZE_BPS = 2000; // 20% of equity per scalp position
const EMA_PERIOD = 60;
const CORE_SYMBOLS = new Set(['NVDAX', 'TSLAX']);

// Per-asset scalp thresholds in bps, scaled to each asset's volatility:
// NVDAX and TSLAX move far more per minute than QQQX and SPYX. QQQX uses a
// wider 30 bps dip: at 20 bps its scalps fired on noise and lost money.
const DIP_BPS: Record<string, number> = { NVDAX: 60, QQQX: 30, SPYX: 12, TSLAX: 45 };
const TARGET_BPS: Record<string, number> = { NVDAX: 60, QQQX: 30, SPYX: 12, TSLAX: 45 };
const STOP_BPS: Record<string, number> = { NVDAX: 100, QQQX: 40, SPYX: 25, TSLAX: 80 };

interface Held {
  mode: 'core' | 'scalp';
  peak: number; // highest close seen since entry, in price units
}

const closes = new Map<string, number[]>();
const ema = new Map<string, number>();
const held = new Map<string, Held>();

function priceOf(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  return c === null ? null : Number(c) / 1e7;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const equity = state.equity > 0n ? state.equity : 1n;

    for (const symbol of state.symbols.keys()) {
      const price = priceOf(state, symbol);
      if (price === null) continue;
      const hist = closes.get(symbol) ?? [];
      hist.push(price);
      closes.set(symbol, hist);
      const prevEma = ema.get(symbol);
      const alpha = 2 / (EMA_PERIOD + 1);
      const curEma = prevEma === undefined ? price : alpha * price + (1 - alpha) * prevEma;
      ema.set(symbol, curEma);

      const pos = state.positions.get(symbol);
      const info = held.get(symbol);
      if (pos !== undefined && info === undefined) {
        // A position we did not open (should not happen): track it as core
        // so it still gets a disciplined exit.
        held.set(symbol, { mode: 'core', peak: price });
      } else if (pos === undefined && info !== undefined) {
        held.delete(symbol);
      }
      const cur = held.get(symbol);

      if (pos !== undefined && cur !== undefined) {
        cur.peak = Math.max(cur.peak, price);
        let sell = false;
        if (cur.mode === 'core') {
          const ret180 =
            hist.length > CORE_LOOKBACK
              ? ((price / hist[hist.length - 1 - CORE_LOOKBACK] - 1) * 10000)
              : -Infinity;
          if (ret180 < CORE_EXIT_BPS) sell = true;
          if (((price / cur.peak - 1) * 10000) < -CORE_TRAIL_BPS) sell = true;
        } else {
          // Scalp: exit on recovery to the EMA, on target, or on stop.
          const cost = pos.cost;
          const value = state.value(symbol, pos.qty);
          const gainBps =
            cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;
          if (price >= curEma) sell = true;
          if (gainBps > TARGET_BPS[symbol]!) sell = true;
          if (gainBps < -STOP_BPS[symbol]!) sell = true;
        }
        if (sell) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          held.delete(symbol);
        }
        continue;
      }

      // Flat: look for an entry.
      const dip = DIP_BPS[symbol]!;
      const dipBps = ((price / curEma - 1) * 10000);
      const ret180 =
        hist.length > CORE_LOOKBACK
          ? ((price / hist[hist.length - 1 - CORE_LOOKBACK] - 1) * 10000)
          : -Infinity;
      let sizeBps = 0;
      let mode: 'core' | 'scalp' | null = null;
      if (CORE_SYMBOLS.has(symbol) && ret180 > CORE_ENTER_BPS) {
        sizeBps = CORE_SIZE_BPS;
        mode = 'core';
      } else if (hist.length > EMA_PERIOD && dipBps < -dip) {
        sizeBps = SCALP_SIZE_BPS;
        mode = 'scalp';
      }
      if (mode === null) continue;
      let notional = (equity * BigInt(sizeBps)) / 10000n;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < MICRO) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
      held.set(symbol, { mode, peak: price });
    }
    return orders;
  },
});
