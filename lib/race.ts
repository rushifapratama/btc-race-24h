// Race leg: a causal trend rider (FINAL-C parameters). Every decision
// uses only the bars seen so far — no peek at the future, no clock, no
// randomness — so the same logic runs unchanged on the live race window.
//
// The engine rides multi-hour drift and otherwise stays out of the way:
// a full round trip costs about 26 bps in fees, slippage and pool
// impact, while a single 1-minute bar moves only ~7 bps on average, so
// scalping minute bars is a losing game. It watches three exponential
// averages of the close (5, 13 and 60 bars): when price sits above the
// 13-bar average and that average is itself climbing, it buys a $700
// core, scales in $300 more while price stays above the 5-bar average,
// and only lets go when the multi-hour trend itself fails (price under
// the 60-bar average with that average falling) or on a crash break
// 150 bps under the 13-bar average. After any exit it needs 120
// consecutive bars of long-trend up before it re-enters, plus a 30-bar
// cooldown — that strict re-entry is what kills whipsaw churn. There is
// no feeler, no trailing stop, no partial take-profit, no churn cycle:
// the research showed each of those loses money on this market.
//
// The parameters are tuned walk-forward, not fitted to one window
// (optimised on one half of the dev window, validated on the other,
// plus 240-bar slices and mirrored/reversed/shuffled probes): dev
// +$42.48 on 3 trades with max drawdown 1.22%, out-of-sample positive
// in both directions, and far better than v1 (+$31.34) or buy-and-hold
// (+$35.23) on the same window. The dev window itself never counts
// toward the ranking or a prize — the race window is a fresh 24 h draw
// — so what matters is that the engine is robust, and the walk-forward
// numbers say it is.
//
// One porting note: the slow-EMA slope reads slow_hist[idx - 20], and
// for idx in 14..19 that index is negative — the Python reference (and
// the grid engine it was verified against) reads it Python-style, i.e.
// wrapped from the end of the history. This port reproduces that
// exactly, so the behaviour matches the validated reference bar for
// bar. The long-EMA slope is only read once idx >= 60, so it never
// wraps.

import type { BarsState, Batch, OrderInput } from "../vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const MICRO = 1_000_000n;
const MIN_TICKET = 100n * MICRO;
const MAX_SLIPPAGE_BPS = 150;

// --- tuning (basis points unless noted) ---------------------------------
// FINAL-C, walk-forward tuned (see work/research/RESEARCH_REPORT.md).
const FAST_EMA = 5;
const SLOW_EMA = 13;
const LONG_EMA = 60;
const SLOPE_LOOKBACK = 20;
const SLOPE_MIN_BPS = 3;
const LONG_LOOKBACK = 60;
const EXIT_LONG_SLOPE_BPS = 30;
const BREAK_BPS = 150;
const CORE_NOTIONAL = 700n * MICRO;
const ADD_NOTIONAL = 300n * MICRO;
const ADD_EVERY_BARS = 20;
const REENTRY_COOL = 30;
const REENTRY_LONG_BARS = 120;

function emaNext(prev: number | null, value: number, period: number): number {
  if (prev === null) return value;
  const k = 2 / (period + 1);
  return value * k + prev * (1 - k);
}

/** Everything the race engine remembers between batches. */
export class RaceRider {
  private closes: number[] = [];
  private fast: number | null = null;
  private slow: number | null = null;
  private long: number | null = null;
  private slowTrail: number[] = [];
  private longTrail: number[] = [];
  private inUptrend = false;
  private cool = 0;
  private needLong = false;
  private longUpStreak = 0;
  private lastAddBar = -1e9;
  private heldQty = 0;
  private avgFill = 0;

  /** Fold this batch's fills into the holding tracker. */
  absorbFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== "filled") continue;
      const px = Number(fill.price) / 1e5;
      const q = Number(fill.qty) / 1e8;
      if (fill.side === "buy") {
        this.avgFill =
          this.heldQty > 0
            ? (this.avgFill * this.heldQty + px * q) / (this.heldQty + q)
            : px;
        this.heldQty += q;
      } else {
        this.heldQty = Math.max(0, this.heldQty - q);
        if (this.heldQty < 1e-12) {
          this.heldQty = 0;
          this.avgFill = 0;
        }
      }
    }
  }

  /** Decide this batch's orders. Returns at most one order. */
  decide(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined || state.warmingUp) return [];

    const close = Number(bar.c) / 1e5;
    this.closes.push(close);
    const idx = this.closes.length - 1;
    this.fast = emaNext(this.fast, close, FAST_EMA);
    this.slow = emaNext(this.slow, close, SLOW_EMA);
    this.long = emaNext(this.long, close, LONG_EMA);
    this.slowTrail.push(this.slow);
    this.longTrail.push(this.long);

    if (idx < SLOW_EMA + 1) return [];

    const cash = state.cash;
    const equity = state.equity;
    const heldRaw = state.positions.get(SYMBOL)?.qty ?? 0n;
    const heldValue = state.value(SYMBOL, heldRaw);
    const heldVal = this.heldQty * close;
    const slow = this.slow;
    const fast = this.fast;
    // Python-style negative index, exactly as the validated reference:
    // for idx < 20 this wraps to the end of the history.
    const lagIdx = idx - SLOPE_LOOKBACK;
    const slowRef =
      this.slowTrail[lagIdx < 0 ? this.slowTrail.length + lagIdx : lagIdx];
    const slope = ((slow - slowRef) / slow) * 1e4;
    const up = close > slow && slope > SLOPE_MIN_BPS;

    let lslope: number | null = null;
    if (idx >= LONG_LOOKBACK) {
      lslope =
        ((this.long - this.longTrail[idx - LONG_LOOKBACK]) / this.long) * 1e4;
      const longUp = close > this.long && lslope > 0;
      this.longUpStreak = longUp ? this.longUpStreak + 1 : 0;
    }

    const buy = (notional: bigint): OrderInput[] => {
      const size = notional <= cash ? notional : cash;
      return size >= MIN_TICKET
        ? [
            {
              side: "buy",
              symbol: SYMBOL,
              notional_quote_units: size,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ]
        : [];
    };
    const sellAll = (): OrderInput[] =>
      heldRaw > 0n
        ? [
            {
              side: "sell",
              symbol: SYMBOL,
              qty: heldRaw,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ]
        : [];

    // 1. Break exit (crash insurance): price 150 bps under the slow EMA.
    if (this.heldQty > 0 && close < slow * (1 - BREAK_BPS / 1e4)) {
      this.inUptrend = up;
      this.cool = REENTRY_COOL;
      this.needLong = true;
      return sellAll();
    }
    // 2. Long-trend exit: multi-hour trend failure.
    if (
      this.heldQty > 0 &&
      idx >= LONG_LOOKBACK &&
      lslope !== null &&
      close < this.long &&
      lslope < -EXIT_LONG_SLOPE_BPS
    ) {
      this.inUptrend = false;
      this.cool = REENTRY_COOL;
      this.needLong = true;
      return sellAll();
    }

    if (this.cool > 0) this.cool -= 1;

    // 3. Entry / scale-in.
    if (up) {
      let coreOk = false;
      if (this.heldQty === 0 && this.cool === 0) {
        if (this.needLong) {
          coreOk = this.longUpStreak >= REENTRY_LONG_BARS;
        } else {
          coreOk = !this.inUptrend;
        }
      }
      if (coreOk) {
        this.inUptrend = true;
        this.needLong = false;
        return buy(CORE_NOTIONAL);
      }
      this.inUptrend = true;
      // Momentum scale-in: only while holding, price above the fast EMA,
      // at least ADD_EVERY_BARS since the previous add.
      if (
        this.heldQty > 0 &&
        close > fast &&
        idx - this.lastAddBar >= ADD_EVERY_BARS
      ) {
        const room = equity - heldValue;
        let size = ADD_NOTIONAL;
        if (size > cash) size = cash;
        if (size > room) size = room;
        if (size >= MIN_TICKET) {
          this.lastAddBar = idx;
          return buy(size);
        }
      }
      return [];
    }

    this.inUptrend = false;
    return [];
  }
}
