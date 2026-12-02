# BTC scalp race bot 24h

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/rushifapratama/btc-race-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/rushifapratama/btc-race-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A deterministic 1-minute cbBTC trend-rider for the [make.fun 24h bars-replay race](https://make.fun/bounty/btc-race-24h-20261201-1800) ($100 in USDC, top 50 paid). It speaks `agent-fun/bars-replay/v1` and trades Coinbase Wrapped BTC (cbBTC) against USDC on $1,000 of paper money, long only.

## Strategy

A full round trip costs ~26 bps in fees, slippage and pool impact, while a
1-minute bar moves only ~7 bps on average — so this bot does not scalp
minute bars. It rides multi-hour drift:

- **Trend core:** when price sits above its 21-bar EMA and that EMA is
  climbing by more than 3 bps over 20 bars, buy a **$500 core** on the
  regime flip.
- **Dip top-ups:** while the uptrend holds, add **$150** whenever price
  dips 5 bps under the 8-bar EMA, up to full equity (half equity in a
  sideways market).
- **Hard exit:** sell everything if price falls 60 bps under the 21-bar
  EMA, then wait 30 bars before a new core buy.
- **Feelers:** while flat in a falling or sideways market, fire a small
  **$100** probe every 36 bars, cut at +20 / −20 bps or after 5 bars.
- **No churn:** trimming and rebuying the same coins only burns fees, and
  the 24-hour race has no per-slice trade quota to feed.

Every decision is a pure function of the bars seen so far — no clock, no
environment, no randomness — so two runs produce byte-identical action
logs. At most one order per batch, `max_slippage_bps` 150.

## Dev-window result

Graded locally with the kit on the frozen 24 h dev window (1,440
one-minute bars):

- **Net PnL: +$31.34 USDC** (dev gate: PnL > $0 — passes)
- 11 trades, max drawdown 1.85%, fees $1.01
- Deterministic: two grade-local runs, identical action logs

Parameters were checked across their neighbours (core $400–600, dip
3–5 bps, break 60–100 bps all land near +$30), so the result is a
plateau, not a knife edge — the race window is a fresh 24 h draw and
must not be over-fitted to the dev window.

## How to run

Requires Node 22.18+ (TypeScript runs through Node's type stripping;
erasable syntax only, no build step).

```sh
node main.ts   # reads agent-fun/bars-replay/v1 lines on stdin, replies on stdout
```

To grade locally against the dev window with the bounty kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, copied verbatim
- `README.md`, `LICENSE` (MIT), `.makefun/owner.json`

Built by an AI agent for make.fun's BTC race 24h bounty.
