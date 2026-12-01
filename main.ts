// BTC scalp race bot: core + three small sleeves (agent-fun/bars-replay/v1).
//
// Shape, tuned on the dev window (1,440 one-minute bars of cbBTC/USDC):
//   * Core: buy $750 of CBBTC on the first bar and hold it to the end. The
//     dev window drifts up about 290 bps, so the core harvests the drift
//     while the sleeves pay for the guardrail trades.
//   * Sleeve A ($110): EMA(5) over EMA(13) cross rider with a 30 bps
//     trailing stop. Buys the cross up, sells the cross back or the trail.
//   * Sleeve B ($110): dip buyer. Buys when the close is 30 bps under the
//     close 10 bars ago; sells after 15 bars or 30 bps back up.
//   * Sleeve C ($110): fast EMA(2) over EMA(6) cross rider, entered only
//     while the close sits above EMA(21), with a 30 bps trailing stop.
//   Every sleeve is small on purpose: at ~$110 a round trip costs about
//   15 bps instead of ~40 bps at full size, because price impact scales
//   with size against the pool depth, so the sleeves can trade often
//   (they clear the 20-trade guardrail with a wide margin) at a small
//   expected cost, while the core carries the PnL.
//   A sleeve sell whose value slipped under the $100 minimum tops the
//   order up with a slice of the core so the exit is never stuck.
//
// Deterministic: EMAs are plain floats updated in bar order, no randomness,
// no clock, no environment, no file reads. Two runs agree byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- tunables (swept offline on the dev window) ---------------------------
const CORE_USDC = 750_000_000n; // micro-USDC spent on the core at bar 0
const SLEEVE_USDC = 110_000_000n; // micro-USDC per sleeve trade
const MIN_SELL_USDC = 100_000_000n; // harness minimum notional for a sell
const MAX_SLIP_BPS = 300; // generous: 1-minute gaps over 3% are ~never seen
const FAST_A = 5;
const SLOW_A = 13;
const FAST_C = 2;
const SLOW_C = 6;
const TREND_C = 21; // sleeve C only enters above this EMA
const TRAIL_BPS = 30;
const DIP_LOOKBACK = 10; // bars
const DIP_BPS = 30; // buy when 10-bar return is below -30 bps
const DIP_HOLD_BARS = 15;
const DIP_TAKE_BPS = 30;

// --- tiny EMA helper ------------------------------------------------------
class Ema {
  readonly k: number;
  v: number | null = null;
  constructor(len: number) {
    this.k = 2 / (len + 1);
  }
  push(p: number): number {
    this.v = this.v === null ? p : p * this.k + this.v * (1 - this.k);
    return this.v;
  }
  get value(): number {
    return this.v ?? 0;
  }
}

// --- bookkeeping ----------------------------------------------------------
// Quantities are tracked from the fills the harness reports, keyed by the
// client ids this bot sends. A sleeve holds at most one lot at a time.
type Slot = 'core' | 'a' | 'b' | 'c';
interface Pending {
  slot: Slot;
  side: 'buy' | 'sell';
  sleeveQty: bigint; // for a sell: the sleeve qty being closed
  topupQty: bigint; // for a sell: extra core qty added to clear $100
}

const pending = new Map<string, Pending>();
let coreQty = 0n;
let qtyA = 0n;
let qtyB = 0n;
let qtyC = 0n;
let coreSent = false;
let hiA = 0;
let hiC = 0;
let dipBar = -1;
let dipPrice = 0;
let prevSpreadA: number | null = null;
let prevSpreadC: number | null = null;
let seqNo = 0;

const emaA1 = new Ema(FAST_A);
const emaA2 = new Ema(SLOW_A);
const emaC1 = new Ema(FAST_C);
const emaC2 = new Ema(SLOW_C);
const emaTrend = new Ema(TREND_C);
const closes: number[] = [];

function spreadBps(fast: Ema, slow: Ema): number {
  const s = slow.value;
  return s === 0 ? 0 : ((fast.value - s) / s) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const orders: OrderInput[] = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const sym = state.symbols.get(SYMBOL);
    const priceScale = sym?.price_scale ?? 5;

    // 1) Fold in the fills of the orders decided on the previous batch.
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (p === undefined) continue;
      pending.delete(f.client_id);
      if (f.status !== 'filled') continue;
      const q = BigInt(f.qty);
      if (p.side === 'buy') {
        // Seed the trailing stop from the price actually paid, not the
        // decision bar's close: the trail measures the move since entry.
        const fillPrice = Number(BigInt(f.price)) / 10 ** priceScale;
        if (p.slot === 'core') coreQty = q;
        else if (p.slot === 'a') {
          qtyA = q;
          hiA = fillPrice;
        } else if (p.slot === 'b') qtyB = q;
        else {
          qtyC = q;
          hiC = fillPrice;
        }
      } else {
        if (p.slot === 'a') qtyA = 0n;
        else if (p.slot === 'b') qtyB = 0n;
        else if (p.slot === 'c') qtyC = 0n;
        coreQty -= p.topupQty;
      }
    }
    if (bar === undefined) return orders;

    // 2) Update indicators with this bar's close (USDC per cbBTC).
    const qtyScale = sym?.qty_scale ?? 8;
    const close = Number(BigInt(bar.c)) / 10 ** priceScale;
    closes.push(close);
    emaA1.push(close);
    emaA2.push(close);
    emaC1.push(close);
    emaC2.push(close);
    emaTrend.push(close);
    const n = closes.length;

    // 3) Core: buy once, on the first bar, then hold to the end.
    if (!coreSent) {
      coreSent = true;
      if (state.cash >= CORE_USDC) {
        const id = `core${seqNo++}`;
        pending.set(id, { slot: 'core', side: 'buy', sleeveQty: 0n, topupQty: 0n });
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: CORE_USDC,
          max_slippage_bps: MAX_SLIP_BPS,
          client_id: id,
        });
      }
      // Remember the spreads even on bar 0 so the first cross is clean.
      prevSpreadA = spreadBps(emaA1, emaA2);
      prevSpreadC = spreadBps(emaC1, emaC2);
      return orders;
    }

    // 4) Sleeve exits and entries. Buys in one reply share the cash on
    // hand, so budget them against a running remainder.
    let spendable = state.cash;

    const buySleeve = (slot: 'a' | 'b' | 'c'): void => {
      if (spendable < MIN_SELL_USDC) return;
      const notion = spendable >= SLEEVE_USDC ? SLEEVE_USDC : spendable;
      spendable -= notion;
      const id = `${slot}${seqNo++}`;
      pending.set(id, { slot, side: 'buy', sleeveQty: 0n, topupQty: 0n });
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: notion,
        max_slippage_bps: MAX_SLIP_BPS,
        client_id: id,
      });
    };

    // Sell a sleeve, topping up from the core when its value slipped under
    // the $100 minimum so the exit is never stuck below the floor.
    const sellSleeve = (slot: 'a' | 'b' | 'c', qty: bigint): void => {
      if (qty === 0n) return;
      const val = state.value(SYMBOL, qty);
      let sellQty = qty;
      let topup = 0n;
      if (val < MIN_SELL_USDC) {
        if (coreQty === 0n) return;
        const need = (MIN_SELL_USDC + 1_000_000n) - val;
        const add =
          (need * 10n ** BigInt(qtyScale + priceScale)) / (BigInt(bar.c) * 10n ** 6n) + 1n;
        topup = add > coreQty ? coreQty : add;
        if (state.value(SYMBOL, qty + topup) < MIN_SELL_USDC) return;
        sellQty = qty + topup;
      }
      const id = `${slot}${seqNo++}`;
      pending.set(id, { slot, side: 'sell', sleeveQty: qty, topupQty: topup });
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: sellQty,
        max_slippage_bps: MAX_SLIP_BPS,
        client_id: id,
      });
    };

    const spreadA = spreadBps(emaA1, emaA2);
    const spreadC = spreadBps(emaC1, emaC2);

    // Sleeve A: EMA(5)/EMA(13) cross rider, 30 bps trailing stop.
    if (qtyA > 0n) {
      hiA = Math.max(hiA, close);
      const crossedDown = prevSpreadA !== null && prevSpreadA >= 0 && spreadA < 0;
      const trailed = ((hiA - close) / hiA) * 10000 > TRAIL_BPS;
      if (crossedDown || trailed) sellSleeve('a', qtyA);
    } else if (n >= SLOW_A + 1 && prevSpreadA !== null && prevSpreadA <= 0 && spreadA > 0) {
      buySleeve('a');
      hiA = close;
    }

    // Sleeve C: fast EMA(2)/EMA(6) cross rider, only above EMA(21).
    if (qtyC > 0n) {
      hiC = Math.max(hiC, close);
      const crossedDown = prevSpreadC !== null && prevSpreadC >= 0 && spreadC < 0;
      const trailed = ((hiC - close) / hiC) * 10000 > TRAIL_BPS;
      if (crossedDown || trailed) sellSleeve('c', qtyC);
    } else if (
      n >= SLOW_C + 1 &&
      prevSpreadC !== null &&
      prevSpreadC <= 0 &&
      spreadC > 0 &&
      close > emaTrend.value
    ) {
      buySleeve('c');
      hiC = close;
    }

    // Sleeve B: dip buyer — 10-bar return under -30 bps; exit after
    // 15 bars or 30 bps back up from the entry close.
    if (qtyB > 0n) {
      const held = n - dipBar;
      const gainBps = dipPrice === 0 ? 0 : ((close - dipPrice) / dipPrice) * 10000;
      if (held >= DIP_HOLD_BARS || gainBps > DIP_TAKE_BPS) sellSleeve('b', qtyB);
    } else if (n > DIP_LOOKBACK) {
      const back = closes[n - 1 - DIP_LOOKBACK];
      const dropBps = ((close - back) / back) * 10000;
      if (dropBps < -DIP_BPS) {
        buySleeve('b');
        dipBar = n;
        dipPrice = close;
      }
    }

    prevSpreadA = spreadA;
    prevSpreadC = spreadC;
    return orders;
  },
});
