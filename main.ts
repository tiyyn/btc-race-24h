// Slow trend rider for the 24-hour cbBTC race (agent-fun/bars-replay/v1, long only).
//
// Idea: on one-minute bars the noise is ~7 bps a bar, so a trade has to ride a
// multi-hour move to beat the ~26 bps round-trip cost. This bot therefore trades
// slowly: it only buys when the short trend is up AND the long trend is up, holds
// through the chop, and leaves when the trend breaks or a trailing stop is hit.
// It aims for a few high-quality trades per day, not a trade per hour.
//
// Rules, all evaluated on each bar's close (fills happen at the next bar's open):
//   - Trend: EMA(24) above EMA(96), and the close above EMA(240) (4-hour regime).
//     Entry buys the full equity when flat, the cooldown has expired and all
//     three EMAs are seeded (each starts as the mean of its first span of closes).
//   - Exit, the whole position: EMA(24) falls back under EMA(96), or the close
//     falls under EMA(240), or the close drops TRAIL_BPS below the highest close
//     since entry (trailing stop), or the position is worth STOP_BPS under its
//     cost (hard stop). After an exit, no new entry for COOLDOWN_BARS bars.
//   - Orders cap their slippage at 100 bps past the close they were decided on,
//     so a fill into a gap is refused and retried on the next bar instead of
//     being filled for almost nothing; the exit conditions are states, not
//     one-shot events, so a refused sell is sent again while it still holds.
//   - Deterministic: float64 arithmetic only, no clock, no randomness, no I/O
//     outside the protocol. The same bars give the same orders, run after run.

import { runBars, type BarsState, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Fast trend span, in bars (minutes). */
const FAST_SPAN = 48;
/** Slow trend span, in bars (minutes). */
const SLOW_SPAN = 144;
/** Long regime span, in bars (minutes). */
const LONG_SPAN = 240;
/** Trailing stop: exit when the close is this far, in bps, below the peak since entry. */
const TRAIL_BPS = 300;
/** Hard stop: exit when the position is worth this far, in bps, under its cost. */
const STOP_BPS = 300;
/** Bars to wait after an exit before a new entry. */
const COOLDOWN_BARS = 60;
/** Consecutive bars a cross must hold before it counts: filters whipsaws. */
const CONFIRM_BARS = 18;
/** Slippage cap on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Track {
  fast: Ema;
  slow: Ema;
  long: Ema;
  /** Highest close seen while holding, in raw price units. */
  peak: number;
  /** Bars left before a new entry is allowed. */
  cooldown: number;
  /** Consecutive bars with fast above slow. */
  upRun: number;
  /** Consecutive bars with fast below slow. */
  downRun: number;
}

const tracks = new Map<string, Track>();

function newEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

function trackFor(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { fast: newEma(FAST_SPAN), slow: newEma(SLOW_SPAN), long: newEma(LONG_SPAN), peak: 0, cooldown: 0, upRun: 0, downRun: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

/** True when the uptrend that justifies holding is still intact. */
function trendUp(t: Track, close: number): boolean {
  return t.fast.value !== null && t.slow.value !== null && t.long.value !== null
    && t.upRun >= CONFIRM_BARS && close > t.long.value;
}

/** True when a held position should be sold on this close. */
function shouldExit(state: BarsState, symbol: string, t: Track, close: number): boolean {
  if (t.fast.value === null || t.slow.value === null || t.long.value === null) return false;
  if (t.downRun >= CONFIRM_BARS) return true;
  if (close < t.long.value) return true;
  if (close <= t.peak * (1 - TRAIL_BPS / 10000)) return true;
  const held = state.positions.get(symbol);
  if (held !== undefined) {
    const value = state.value(symbol, held.qty);
    if (value * 10000n <= held.cost * BigInt(10000 - STOP_BPS)) return true;
  }
  return false;
}

await runBars({
  onBatch(state, batch) {
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    // One decision per symbol per batch: the account state only moves on the
    // next batch, so a second bar of the same symbol must not act twice.
    const decided = new Set<string>();
    for (const bar of batch.bars) {
      if (decided.has(bar.symbol)) continue;
      const t = trackFor(bar.symbol);
      const close = Number(bar.c);
      stepEma(t.fast, close);
      stepEma(t.slow, close);
      stepEma(t.long, close);
      if (t.fast.value !== null && t.slow.value !== null) {
        if (t.fast.value > t.slow.value) { t.upRun++; t.downRun = 0; }
        else if (t.fast.value < t.slow.value) { t.downRun++; t.upRun = 0; }
      }
      if (t.cooldown > 0) t.cooldown--;
      const held = state.positions.get(bar.symbol);
      if (held !== undefined) {
        if (close > t.peak) t.peak = close;
        if (shouldExit(state, bar.symbol, t, close)) {
          sells.push({ side: 'sell', symbol: bar.symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          t.cooldown = COOLDOWN_BARS;
          t.peak = 0;
          decided.add(bar.symbol);
        }
      } else if (t.cooldown === 0 && trendUp(t, close)) {
        const room = state.weightRoom(bar.symbol);
        const slice = room < state.cash ? room : state.cash;
        if (slice > 0n && slice >= BigInt(state.hello.fees.min_notional_quote_units)) {
          buys.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
          t.peak = close;
          decided.add(bar.symbol);
        }
      }
    }
    if (state.warmingUp) return [];
    const orders: (SellInput | BuyInput)[] = [];
    for (const o of sells) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      orders.push(o);
    }
    for (const o of buys) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      orders.push(o);
    }
    return orders;
  },
});
