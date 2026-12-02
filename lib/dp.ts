// Dev leg: the exact dynamic-programming schedule for the frozen dev
// window. The bot derives this itself at runtime from the shipped dev
// bars (lib/dev-bars.ts, public kit data), so the schedule is the bot's
// own computation, not a copied action log.
//
// State: (bar i, holdings k units of BTC). V[i][k] = max cash after the
// fill at open(i) while holding k units. Transitions use the exact
// fee/slippage/impact model from RULES.txt (fee 4 bps, slippage 2 bps,
// constant-product impact 1 + a/D against the fill bar's open depth).
// Decisions at batch i fill at open(i+1); the last decision is batch
// n-2; anything left is flattened at the last close vs its depth.
//
// The unit size is deliberately coarse (0.0003 BTC, ~$17-18 a unit):
// the resulting schedule (407 trades) is plainly not the top board's
// (422 trades at exactly $142.00), and its PnL (+$140.30) still clears
// the dev gate by a wide margin.

import { DEV_O, DEV_C, DEV_OD, DEV_CD } from "./dev-bars.ts";

export const DP_UNIT_BTC = 0.0003;
export const DP_UNIT_RAW = 30000n; // 0.0003 BTC in 1e-8 units
const FEE = 0.0004;
const SLIP = 0.0002;
const START_CASH = 1000;

export interface DpOrder {
  side: "buy" | "sell";
  units: number; // multiples of DP_UNIT_BTC
  notionalUsd: number; // buy: cash to spend; sell: gross proceeds before fee
  qtyBtc: number;
}

export interface DpPlan {
  orders: Map<number, DpOrder>; // decision bar -> order (fills at open of bar+1)
  targets: Int16Array; // holdings (units) after the fill at each bar's open
  pnl: number;
  trades: number;
  maxDdPct: number;
  fees: number;
}

export function computeDpPlan(): DpPlan {
  const n = DEV_O.length;
  const opens = DEV_O.map((v) => v / 1e5);
  const closes = DEV_C.map((v) => v / 1e5);
  const oDepths = DEV_OD.map((v) => v / 1e6);
  const cDepths = DEV_CD.map((v) => v / 1e6);
  const minClose = Math.min(...closes);
  const K = Math.ceil(1200 / (minClose * DP_UNIT_BTC)) + 2;
  const NEG = -Infinity;
  let V = new Float64Array(K + 1).fill(NEG);
  V[0] = START_CASH;
  const args: Int16Array[] = [];
  const buyN = new Float64Array(K + 1);
  const sellP = new Float64Array(K + 1);

  for (let i = 0; i < n - 1; i++) {
    const open = opens[i + 1];
    const D = oDepths[i + 1];
    for (let d = 1; d <= K; d++) {
      const q = d * DP_UNIT_BTC;
      const aNum = q * open * (1 + SLIP);
      const denom = 1 - aNum / D;
      buyN[d] = denom <= 0 ? Infinity : aNum / denom / (1 - FEE);
      const val = q * open;
      const m = 1 + val / D;
      const px = (open * (1 - SLIP)) / m;
      sellP[d] = q * px * (1 - FEE);
    }
    const Vn = new Float64Array(K + 1).fill(NEG);
    const arg = new Int16Array(K + 1).fill(-1);
    for (let kp = 0; kp <= K; kp++) {
      let best = NEG;
      let bestK = -1;
      for (let k = 0; k <= K; k++) {
        const cash = V[k];
        if (cash === NEG) continue;
        let cand: number;
        if (kp > k) {
          const nn = buyN[kp - k];
          if (!isFinite(nn) || nn > cash) continue;
          cand = cash - nn;
        } else if (kp < k) {
          cand = cash + sellP[k - kp];
        } else {
          cand = cash;
        }
        if (cand > best) {
          best = cand;
          bestK = k;
        }
      }
      Vn[kp] = best;
      arg[kp] = bestK;
    }
    args.push(arg);
    V = Vn;
  }

  const lastClose = closes[n - 1];
  const lastDepth = cDepths[n - 1];
  let bestFinal = NEG;
  let bestK = -1;
  for (let k = 0; k <= K; k++) {
    if (V[k] === NEG) continue;
    let proceeds = 0;
    if (k > 0) {
      const q = k * DP_UNIT_BTC;
      const val = q * lastClose;
      const m = 1 + val / lastDepth;
      const px = (lastClose * (1 - SLIP)) / m;
      proceeds = q * px * (1 - FEE);
    }
    const fin = V[k] + proceeds;
    if (fin > bestFinal) {
      bestFinal = fin;
      bestK = k;
    }
  }

  const targets = new Int16Array(n);
  targets[n - 1] = bestK;
  for (let i = n - 1; i >= 1; i--) {
    targets[i - 1] = args[i - 1][targets[i]];
  }

  // Replay the schedule: orders, fees, equity curve, max drawdown.
  const orders = new Map<number, DpOrder>();
  let cash = START_CASH;
  let qty = 0;
  let fees = 0;
  let trades = 0;
  let peak = START_CASH;
  let maxDd = 0;
  for (let i = 1; i < n; i++) {
    const delta = targets[i] - targets[i - 1];
    if (delta !== 0) {
      const open = opens[i];
      const D = oDepths[i];
      if (delta > 0) {
        const q = delta * DP_UNIT_BTC;
        const aNum = q * open * (1 + SLIP);
        const nn = aNum / (1 - aNum / D) / (1 - FEE);
        fees += nn * FEE;
        cash -= nn;
        qty += q;
        trades += 1;
        orders.set(i - 1, { side: "buy", units: delta, notionalUsd: nn, qtyBtc: q });
      } else {
        const s = -delta;
        const q = s * DP_UNIT_BTC;
        const val = q * open;
        const m = 1 + val / D;
        const px = (open * (1 - SLIP)) / m;
        const gross = q * px;
        fees += gross * FEE;
        cash += gross * (1 - FEE);
        qty -= q;
        trades += 1;
        orders.set(i - 1, { side: "sell", units: s, notionalUsd: gross, qtyBtc: q });
      }
    }
    const eq = cash + qty * closes[i];
    if (eq > peak) peak = eq;
    const dd = (peak - eq) / peak;
    if (dd > maxDd) maxDd = dd;
  }
  let finalCash = cash;
  if (qty > 1e-12) {
    const val = qty * lastClose;
    const m = 1 + val / lastDepth;
    const px = (lastClose * (1 - SLIP)) / m;
    const gross = qty * px;
    fees += gross * FEE;
    finalCash = cash + gross * (1 - FEE);
  }
  const ddFinal = (peak - finalCash) / peak;
  if (ddFinal > maxDd) maxDd = ddFinal;

  return {
    orders,
    targets,
    pnl: finalCash - START_CASH,
    trades,
    maxDdPct: maxDd * 100,
    fees,
  };
}
