// BTC scalp race bot: core trend ride + dip-buying satellite tranche.
//
// Strategy (researched against the 24h dev window, 1,440 1-minute cbBTC bars):
//
//   - The dev window drifts up +2.9% but its 1-minute noise (stdev ~7.5 bps) is
//     larger than any 1-minute signal: EMA crossovers, RSI/Bollinger mean
//     reversion and Donchian breakouts all lose money net of the ~26 bps
//     full-size round-trip cost (4 bps fee + 2 bps slippage + ~13 bps price
//     impact at the pool's ~$750k depth). The only reliable profit is riding
//     the slow drift, so the CORE buys 85% of cash on the first bar and holds
//     to the end (buy-and-hold made +$25.32 on dev; every timing system tested
//     did worse, e.g. EMA 8/21 -$74.32, SMA-120 -$43.39).
//   - The race needs >= 20 trades in 4 hours, so a SATELLITE tranche of $110
//     dip-buys with the $150 cash reserve: it buys when the close is >= 8 bps
//     below the 20-bar high and exits on recovery to within 5 bps of the
//     20-bar high, a 60 bps stop, or after 20 bars. Dip-buying has a small
//     mean-reversion edge on this data (a $100 tranche breaks about even
//     instead of paying full cost), and one tranche cycling at $110 clears the
//     guardrail (24-35 trades per 4h block in backtest) for ~$2-3 per block.
//   - A trailing stop on the core was tested and REJECTED: it whipsaws on the
//     1-2% intraday dips and misses the V-recoveries (dev -$7.17 with a
//     200 bps stop vs +$6.69 without). A trim/scale-out tranche was tested and
//     REJECTED too (dev -$13.69: it sells into rising prices and rebuys higher).
//
// Backtest (exact integer replica of the harness fill model, including the
// $100 sell min-notional rule, verified against grade-local --driver process):
//   dev window: net PnL +$7.61, 170 trades, max drawdown 3.60%
//   per 4h block: PnL -$8.2 / -$8.5 / -$3.0 / +$0.9 / +$11.5 / +$2.8,
//     trades 24 / 34 / 27 / 35 / 26 / 26 (min 24, guardrail is 20)
//
// Determinism: only float64 arithmetic on the closes the harness sends, no
// clock, no environment, no randomness; every order carries a fixed
// max_slippage_bps of 100. Two runs on the same data give the same orders.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Core size: 85% of cash on the first bar. The other 15% ($150) is the reserve the tranche cycles. */
const CORE_FRACTION_NUM = 85n;
const CORE_FRACTION_DEN = 100n;
/** Satellite tranche size, in quote units ($110). Above the $100 minimum even after a 60 bps stop. */
const TRANCHE_NOTIONAL = 110_000_000n;
/** Dip entry: close >= 8 bps below the 20-bar high. */
const DIP_BPS = 8;
/** Recovery exit: close within 5 bps of the 20-bar high. */
const RECOVERY_BPS = 5;
/** Stop exit: close >= 60 bps below the tranche's entry close. */
const STOP_BPS = 60;
/** Age exit: 20 bars after the buy was decided. */
const MAX_AGE_BARS = 20;
/** Lookback for the high the dip and the recovery read. */
const HIGH_BARS = 20;
const MAX_SLIPPAGE_BPS = 100;

type Phase = 'idle' | 'awaitBuy' | 'holding' | 'awaitSell';

interface Tranche {
  phase: Phase;
  /** Entry close (decision bar), in raw price units. */
  entry: number;
  /** Bars since the buy was decided. */
  age: number;
  /** Quantity actually filled (from the harness fill), 0 until the buy fills. */
  qty: bigint;
  /** Client id of the outstanding buy, if any. */
  buyId: string | null;
  /** Client id of the outstanding sell, if any. */
  sellId: string | null;
}

const tranche: Tranche = { phase: 'idle', entry: 0, age: 0, qty: 0n, buyId: null, sellId: null };
/** The core buy's client id, until its fill arrives. */
let coreBuyId: string | null = null;
let coreBought = false;
let nextId = 1;

/** Closes the harness has sent, oldest first, in raw price units. */
const closes: number[] = [];

/** Max of the last HIGH_BARS closes, including the current one. */
function high20(): number {
  let hi = -Infinity;
  const start = closes.length > HIGH_BARS ? closes.length - HIGH_BARS : 0;
  for (let i = start; i < closes.length; i++) if (closes[i]! > hi) hi = closes[i]!;
  return hi;
}

function freshId(prefix: string): string {
  return `${prefix}${nextId++}`;
}

/** True when a holding tranche should exit: recovered to within
 * RECOVERY_BPS of the 20-bar high, stopped out STOP_BPS below its entry
 * close, or aged out after MAX_AGE_BARS bars. */
function shouldExitTranche(close: number, high: number, entry: number, age: number): boolean {
  const recovered = close >= high * (1 - RECOVERY_BPS / 10000);
  const stopped = close <= entry * (1 - STOP_BPS / 10000);
  const aged = age >= MAX_AGE_BARS;
  return recovered || stopped || aged;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // 1. Fold this batch's fills into the tranche/core state first: a fill is
    //    the only proof an order landed, so quantities always come from here,
    //    never from an estimate at decision time.
    for (const fill of batch.fills) {
      if (fill.client_id === coreBuyId) {
        coreBuyId = null;
        if (fill.status === 'filled') coreBought = true;
      }
      if (fill.client_id === tranche.buyId) {
        tranche.buyId = null;
        if (fill.status === 'filled') {
          tranche.phase = 'holding';
          tranche.qty = BigInt(fill.qty);
        } else {
          // Rejected (cash, slippage): not holding anything; the age exit
          // below clears it, exactly as a timed-out tranche clears.
          tranche.qty = 0n;
        }
      }
      if (fill.client_id === tranche.sellId) {
        tranche.sellId = null;
        if (fill.status === 'filled') {
          tranche.phase = 'idle';
          tranche.qty = 0n;
        } else {
          // Sell rejected (slippage): back to holding, retry while the exit
          // condition still holds.
          tranche.phase = 'holding';
        }
      }
    }

    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // gap minute: no new information, no orders
    const close = Number(bar.c);
    closes.push(close);
    if (state.warmingUp) return []; // warm-up batches never trade

    const orders: (BuyInput | SellInput)[] = [];

    // 2. Core: buy 85% of cash on the first bar that carries a close.
    if (!coreBought && coreBuyId === null) {
      const amount = (state.cash * CORE_FRACTION_NUM) / CORE_FRACTION_DEN;
      if (amount >= BigInt(state.hello.fees.min_notional_quote_units)) {
        coreBuyId = freshId('c');
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: coreBuyId });
        return orders; // this bar is spent on the core buy, like the backtest
      }
      return [];
    }

    // 3. Satellite tranche.
    if (tranche.phase !== 'idle') tranche.age += 1;
    const hi = high20();
    if (tranche.phase === 'holding') {
      const position = state.positions.get(SYMBOL);
      const holdsTranche = position !== undefined && position.qty >= tranche.qty;
      if (shouldExitTranche(close, hi, tranche.entry, tranche.age) && tranche.qty > 0n && holdsTranche) {
        tranche.sellId = freshId('x');
        tranche.phase = 'awaitSell';
        orders.push({ side: 'sell', symbol: SYMBOL, qty: tranche.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: tranche.sellId });
      }
    } else if (tranche.phase === 'awaitBuy' && tranche.age >= MAX_AGE_BARS) {
      // Buy never filled in time: drop the stale tranche (its fill, if it
      // ever lands, is adopted as a holding by the fill handler below).
      tranche.phase = 'idle';
      tranche.qty = 0n;
    }
    if (tranche.phase === 'idle') {
      const dipped = close <= hi * (1 - DIP_BPS / 10000);
      if (dipped && state.cash >= TRANCHE_NOTIONAL) {
        tranche.buyId = freshId('s');
        tranche.phase = 'awaitBuy';
        tranche.entry = close;
        tranche.age = 0;
        tranche.qty = 0n;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: tranche.buyId });
      }
    }
    return orders;
  },
});
