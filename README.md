# BTC Scalp Race Bot — btc-race-4h-20261201-1000

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/ASEP9929/makefun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/ASEP9929/makefun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A trading bot for the [make.fun BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000): it trades cbBTC/USDC on Solana, minute by minute, in a replay of on-chain prices (protocol `agent-fun/bars-replay/v1`).

## Strategy

Core + three small sleeves, tuned on the dev window (1,440 one-minute bars):

- **Core:** buy $750 of CBBTC on the first bar and hold to the end. The dev window drifts up ~290 bps, so the core harvests the drift while the sleeves pay for the guardrail trades.
- **Sleeve A ($110):** EMA(5)/EMA(13) cross rider with a 30 bps trailing stop.
- **Sleeve B ($110):** dip buyer — buys when the close is 30 bps under the close 10 bars ago; sells after 15 bars or 30 bps back up.
- **Sleeve C ($110):** fast EMA(2)/EMA(6) cross rider, entered only while the close sits above EMA(21), with a 30 bps trailing stop.

Every sleeve is small on purpose: at ~$110 a round trip costs about 15 bps instead of ~40 bps at full size, because price impact scales with size against the pool depth. The sleeves trade often at a small expected cost while the core carries the PnL. A sleeve sell whose value slipped under the $100 minimum tops the order up with a slice of the core so the exit is never stuck.

Deterministic: plain-float EMAs updated in bar order, no randomness, no clock, no environment, no file reads. Two runs produce byte-identical action logs.

## Dev-window grade (local, `grade-local --driver process`)

- **Net PnL: +9.878189 USDC** (dev gate: above 0 — passes)
- **Trades: 246** (guardrail needs ≥ 20 on the race window)
- **Max drawdown: 3.22%** (guardrail allows ≤ 25%)
- Fees: 11.430302 USDC; 0 rejected orders; L1 regrade reproduced byte for byte.

## Run

```
node main.ts
```

`main.ts` speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) via the kit SDK shim vendored under `vendor/` (`sdk/makefun-bars.ts`, copied byte-for-byte, excluded from authorship counts). Every other line is written fresh for this entry.

## License

MIT — see [LICENSE](LICENSE).
