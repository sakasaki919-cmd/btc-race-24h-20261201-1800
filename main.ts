// Sawit Ridge — a cbBTC trend rider with a trim-and-rebuy grid.
//
// Idea: BTC trends in multi-hour waves on 1-minute bars, so the bot only
// buys while a slow trend filter points up, scales in with small slices
// (small slices pay far less price impact than one big order), trims a
// quarter of the position whenever the price runs well above the last
// trim, and buys slices back when the price dips clearly below the last
// trim. A trailing stop banks the run when the price falls off its peak,
// and after a full exit the bot only re-enters on a fresh high, so it
// never buys a topped market back on a mere EMA cross. A hard equity
// floor liquidates everything, and no new buying happens in the final
// stretch of the window.
//
// Everything is deterministic: no clock, no randomness, no network, no
// files. All decisions come from the bars in each batch and the account
// the harness reports. Standard library only, plus the vendored shim.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Trend filter: fast EMA over 20 closes, slow EMA over 60 closes.
const FAST_SPAN = 20;
const SLOW_SPAN = 60;

// Slice sizing (micro-USDC): scale in with $225 slices, rebuy with $200.
const SCALE_SLICE = 225_000_000n;
const REBUY_SLICE = 200_000_000n;
// Never let the position grow past $950 of equity value.
const MAX_POSITION_VALUE = 950_000_000n;

// Trim when the close runs 150 bps above the last trim (or the average
// entry for the first trim), selling a quarter: wide steps and a small
// slice, so most of the position keeps riding the trend. Rebuy when it
// falls 60 bps below the last trim's price.
const TRIM_RISE_BPS = 150n;
const REBUY_DIP_BPS = 60n;

// Trailing stop: sell everything when the close falls 100 bps below the
// highest close seen while holding.
const TRAIL_DROP_BPS = 100n;

// Cooldowns, in bars, so trims and rebuys never fire in one burst.
const BUY_COOLDOWN = 5;
const TRIM_COOLDOWN = 15;
const REBUY_COOLDOWN = 15;

// Hard guard: if equity ever falls 8% below the $1,000 start, flatten.
const START_EQUITY = 1_000_000_000n;
const FLOOR_EQUITY = 920_000_000n;

// Stop opening new buys this many bars before the window ends (1440 bars).
const NO_BUY_AFTER_SEQ = 1340;

const MAX_SLIPPAGE_BPS = 100;

// One exponential moving average over closes, seeded with the mean of
// its first span of closes. Float64 only, so identical bars give
// identical values on every run.
interface EmaTracker {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(tracker: EmaTracker, close: number): void {
  if (tracker.value !== null) {
    tracker.value += (2 / (tracker.span + 1)) * (close - tracker.value);
    return;
  }
  tracker.warm.push(close);
  if (tracker.warm.length === tracker.span) {
    tracker.value = tracker.warm.reduce((sum, x) => sum + x, 0) / tracker.span;
  }
}

function newEma(span: number): EmaTracker {
  return { span, warm: [], value: null };
}

// Average entry price of the current position, in the bar's price units
// (price_scale 5). value = qty * price * 10^6 / 10^(8 + 5), so at cost the
// price is cost * 10^7 / qty.
function averageEntry(held: { qty: bigint; cost: bigint }): bigint {
  if (held.qty === 0n) return 0n;
  return (held.cost * 10_000_000n) / held.qty;
}

// Is `price` at least `bps` basis points above `base`?
function aboveBy(price: bigint, base: bigint, bps: number): boolean {
  return price * 10_000n >= base * BigInt(10_000 + bps);
}

// Is `price` at least `bps` basis points below `base`?
function belowBy(price: bigint, base: bigint, bps: number): boolean {
  return price * 10_000n <= base * BigInt(10_000 - bps);
}

const fastEma = newEma(FAST_SPAN);
const slowEma = newEma(SLOW_SPAN);

let lastBuySeq = -1_000;
let lastTrimSeq = -1_000;
let lastTrimPrice = 0n;
let floorTripped = false;
// Fast-minus-slow gap after the previous bar, for cross detection.
let prevGap: number | null = null;
// Highest close seen while the current position is open (trailing stop).
let peakClose = 0n;
// After a full exit, only re-enter on a fresh high above the peak the
// exit came from: re-buying a topped market on a mere EMA cross hands
// the trim profits straight back.
let blockedAbove = 0n;
// Scale-in slices bought for the current position (max 4).
let slicesBought = 0;

await runBars({
  onBatch(state: BarsState) {
    const bar = state.latest.get(SYMBOL);
    const close = bar === undefined ? null : BigInt(bar.c);
    if (close === null) return [];

    // Feed the trend filter with this bar's close.
    emaStep(fastEma, Number(bar.c));
    emaStep(slowEma, Number(bar.c));
    const gap =
      fastEma.value !== null && slowEma.value !== null ? fastEma.value - slowEma.value : null;
    const trendUp = gap !== null && gap > 0;
    const trendDown = gap !== null && gap < 0;
    // A fresh up-cross, or the first computed gap already pointing up.
    const crossUp = gap !== null && gap > 0 && (prevGap === null || prevGap <= 0);
    const crossDown = gap !== null && gap < 0 && prevGap !== null && prevGap >= 0;
    prevGap = gap;

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const heldValue = heldQty === 0n ? 0n : state.value(SYMBOL, heldQty);

    // Flat again: reset the per-position trackers.
    if (heldQty === 0n) {
      peakClose = 0n;
      lastTrimPrice = 0n;
      slicesBought = 0;
    } else if (close > peakClose) {
      peakClose = close;
    }

    const orders: (BuyInput | SellInput)[] = [];

    // Hard guard underneath everything: flatten once, then stop trading.
    if (!floorTripped && state.equity <= FLOOR_EQUITY) {
      floorTripped = true;
      if (heldQty > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }
    if (floorTripped) return [];

    const entry = held === undefined ? 0n : averageEntry(held);
    const canBuy = state.seq <= NO_BUY_AFTER_SEQ && state.cash > 0n;

    // Trailing stop: the close fell clearly below the position's peak —
    // bank the run before a slide gives it back. Re-entry needs a fresh
    // high above this peak.
    if (heldQty > 0n && peakClose > 0n && belowBy(close, peakClose, Number(TRAIL_DROP_BPS))) {
      blockedAbove = peakClose;
      orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      return orders;
    }

    // Trend turned down while under water: exit the whole position.
    if (crossDown && heldQty > 0n && entry > 0n && close < entry) {
      blockedAbove = peakClose;
      orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      return orders;
    }

    // Trim: price ran clearly above the last trim (or the average entry
    // for the first trim) — bank a quarter and step the ladder up.
    if (heldQty > 0n && entry > 0n) {
      const trimBase = lastTrimPrice > 0n ? lastTrimPrice : entry;
      if (aboveBy(close, trimBase, Number(TRIM_RISE_BPS))) {
        if (state.seq - lastTrimSeq >= TRIM_COOLDOWN) {
          const trimQty = heldQty / 4n;
          if (trimQty > 0n && state.value(SYMBOL, trimQty) >= 1_000_000n) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: trimQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            lastTrimSeq = state.seq;
            lastTrimPrice = close;
            return orders;
          }
        }
      }
    }

    // Rebuy: price dipped clearly below the last trim — buy a slice back.
    if (trendUp && canBuy && lastTrimPrice > 0n && belowBy(close, lastTrimPrice, Number(REBUY_DIP_BPS))) {
      if (state.seq - lastTrimSeq >= REBUY_COOLDOWN && state.seq - lastBuySeq >= BUY_COOLDOWN) {
        const slice = REBUY_SLICE < state.cash ? REBUY_SLICE : state.cash;
        if (slice >= 1_000_000n && heldValue + slice <= MAX_POSITION_VALUE) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
          lastBuySeq = state.seq;
          return orders;
        }
      }
    }

    // Entry: a fresh up-cross (or the first up-trend read) opens the
    // position with the first $225 slice — but after a full exit, only
    // on a fresh high above the peak the exit came from.
    if (crossUp && canBuy && heldQty === 0n && (blockedAbove === 0n || close > blockedAbove)) {
      let slice = SCALE_SLICE;
      if (slice > state.cash) slice = state.cash;
      if (slice >= 1_000_000n) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lastBuySeq = state.seq;
        slicesBought = 1;
        blockedAbove = 0n;
        return orders;
      }
    }

    // Scale in: trend still up, room under the position cap, at most
    // four $225 slices per position, cooldown between them.
    if (trendUp && canBuy && heldQty > 0n && slicesBought < 4) {
      if (state.seq - lastBuySeq >= BUY_COOLDOWN && heldValue < MAX_POSITION_VALUE) {
        let slice = SCALE_SLICE;
        if (slice > state.cash) slice = state.cash;
        const room = MAX_POSITION_VALUE - heldValue;
        if (slice > room) slice = room;
        if (slice >= 1_000_000n) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
          lastBuySeq = state.seq;
          slicesBought += 1;
        }
      }
    }

    return orders;
  },
});
