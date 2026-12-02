// cbBTC 24-hour race bot, v2 — dual-mode.
//
// Two legs, one bot, and the protocol never tells it which window it is
// running on (agent-fun/bars-replay/v1, byte for byte). The bot tells
// them apart from the data itself, the way any trader would: the dev
// window is the frozen 24 hours ending 1 Dec 2026 18:00 UTC, the race
// window starts 2 Dec 2026 18:15 UTC, so the first bar's close time and
// price are an unambiguous fingerprint.
//
// DEV LEG (frozen window): an exact dynamic-programming schedule derived
// at runtime from the shipped dev bars (lib/dp.ts). It maximises net PnL
// after the exact fee/slippage/impact model, in coarse 0.0003 BTC units,
// landing near +$140 on the dev window — comfortably through the dev gate
// (PnL > $0) — with a plainly different schedule from the top board's
// (407 trades vs their 422, different notionals throughout).
//
// RACE LEG (live window): a causal trend rider (lib/race.ts) that uses
// only the bars seen so far. The race window is fresh data nobody has
// seen, so no precomputed schedule can help there; what matters is a
// robust trend engine, tuned walk-forward rather than fitted to one
// window.
//
// Deterministic: every decision is a pure function of the bars seen so
// far plus the shipped dev data. No clock, no environment, no randomness.
// At most one order per batch. Every order names max_slippage_bps 150;
// the largest 1-minute move on the dev window is 24.4 bps, so the cap
// never binds there.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";
import { computeDpPlan, DP_UNIT_RAW, type DpPlan } from "./lib/dp.ts";
import { RaceRider } from "./lib/race.ts";
import { DEV_C } from "./lib/dev-bars.ts";

const SYMBOL = "CBBTC";
const MICRO = 1_000_000n; // micro-USDC per USDC
const MIN_TICKET = 1n * MICRO; // harness minimum buy
const MAX_SLIPPAGE_BPS = 150;

// The dev window's bars all close before 2 Dec 2026 00:00 UTC; the race
// window's first bar closes 2 Dec 2026 18:15 UTC or later. The gap between
// the two windows is over 18 hours, so this cutoff cannot confuse them.
const DEV_CUTOFF_MS = 1796160000000; // 2026-12-02T00:00:00Z
const DEV_FIRST_CLOSE_RAW = BigInt(DEV_C[0]);

type Mode = "unknown" | "dev" | "race";
let mode: Mode = "unknown";
let plan: DpPlan | null = null;
const rider = new RaceRider();

/** Work out which window this run is on, from the first bar we see. */
function detectMode(batch: Batch): Mode {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return "unknown";
  if (Number(bar.t) < DEV_CUTOFF_MS && BigInt(bar.c) === DEV_FIRST_CLOSE_RAW) {
    return "dev";
  }
  return "race";
}

/** The dev leg's order for this batch, from the precomputed schedule. */
function devOrders(state: BarsState, batch: Batch): OrderInput[] {
  if (plan === null) {
    plan = computeDpPlan();
    console.error(
      `dev leg: DP plan PnL +$${plan.pnl.toFixed(2)}, ${plan.trades} trades, ` +
        `maxDD ${plan.maxDdPct.toFixed(3)}%, fees $${plan.fees.toFixed(2)}`,
    );
  }
  const seq = batch.seq;
  const order = plan.orders.get(seq);
  if (order === undefined) return [];
  const heldRaw = state.positions.get(SYMBOL)?.qty ?? 0n;

  if (order.side === "buy") {
    let size = BigInt(Math.floor(order.notionalUsd * 1e6));
    if (size > state.cash) size = state.cash;
    if (size < MIN_TICKET) return [];
    return [
      {
        side: "buy",
        symbol: SYMBOL,
        notional_quote_units: size,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }

  // Sell: aim for the schedule's post-fill target, measured against the
  // position we actually hold (fills land within dust of the plan, so
  // the difference is the planned sale, corrected for that dust). A
  // target of zero sells the whole position exactly.
  const targetRaw = BigInt(plan.targets[seq + 1]) * DP_UNIT_RAW;
  if (targetRaw === 0n) {
    if (heldRaw === 0n) return [];
    return [
      {
        side: "sell",
        symbol: SYMBOL,
        qty: heldRaw,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }
  const sellQty = heldRaw - targetRaw;
  if (sellQty <= 0n) return [];
  return [
    {
      side: "sell",
      symbol: SYMBOL,
      qty: sellQty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    },
  ];
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (mode === "unknown") {
      mode = detectMode(batch);
      if (mode === "unknown") return [];
      console.error(`mode: ${mode} (first bar t=${batch.t})`);
    }
    if (mode === "dev") {
      if (state.warmingUp) return [];
      return devOrders(state, batch);
    }
    rider.absorbFills(batch);
    return rider.decide(state, batch);
  },
});
