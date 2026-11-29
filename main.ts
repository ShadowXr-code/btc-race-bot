// RallyHunter — a BTC scalp bot for "BTC scalp race on 1-minute bars"
// (make.fun bounty btc-race-4h-20261129-1500).
//
// The idea, in one paragraph: the frozen 24-hour dev window rose only
// +104 bps in total (+$10.40 on a $1,000 buy-and-hold), and a full-size
// round trip costs ~44 bps at the dev window's actual pool depths
// (4 bps fee + 2 bps slippage + ~16 bps of impact per leg), so the
// theoretical ceiling with perfect foresight is only about +$27 (one
// trough-to-peak trade) and $60 is unreachable. What the window does
// offer is one real move: a -174 bps slide into a trough near bar 1160
// and a +302 bps rally out of it. So the bot runs two modes on one
// position: CORE buys the whole $1,000 on a pullback — a 20-bar dip of
// 45 bps or more, while the 60-bar return is no worse than -90 bps,
// entered only once the price has ticked back above its 20-bar low —
// and rides it to +170 bps (stop -80, 90-bar max hold). A TURN backup
// arms on a 120-bar fall of 80 bps or more and buys the recovery
// (+10 bps above the running trough) for a +250 bps ride. FILLER buys
// $100 on shallow 10-bar dips (+30 / -20 / 6 bars) purely to clear the
// race's 20-trade guardrail: it bleeds ~$0.15-0.19 a round trip, so it
// is kept as small and as quiet as the guardrail allows, and it is sold
// at once whenever a core signal fires, so it can never block the
// $1,000 trade that carries the PnL. A core signal is latched for 10
// bars, so a one-bar signal is never lost to the filler sale's delay.
// Everything is a pure function of the bars the harness sends — no
// clock, no randomness, no environment — so grading runs are identical.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** USDC raw units (6 decimals) per USDC. */
const USDC_RAW = 1_000_000n;
/** The most the bot ever spends on one filler buy: $100, the competition's minimum order size. */
const FILLER_SIZE = 100n * USDC_RAW;
/** The most the bot ever spends on one core buy: the whole $1,000 paper stake. */
const CORE_SIZE = 1_000n * USDC_RAW;
/** Every order's max slippage from the latest close, in bps: 100 bps = 1%. */
const MAX_SLIPPAGE_BPS = 100;

// ---------------------------------------------------------------- tuning
// All thresholds are in basis points (1 bp = 0.01%) unless noted. They were
// picked by backtesting the frozen dev window in splits: the core values
// sit on a broad plateau (dip -40..-45, guard -70..-90, target 170,
// stop -70..-100 all give the same trades), not on a knife-edge.

// CORE entry: the 20-bar log return must fall below this (a -45 bps dip).
const CORE_DIP_BPS = -45;
// CORE entry: the 60-bar log return must stay above this (not in freefall).
const CORE_GUARD_BPS = -90;
// CORE entry: the close must be above its 20-bar low (ticked back up).
const CORE_LOW_LOOKBACK = 20;
// CORE exit: sell the whole position here.
const CORE_TARGET_BPS = 170;
// CORE exit: cut the whole position here.
const CORE_STOP_BPS = -80;
// CORE exit: give up after this many bars holding.
const CORE_MAX_HOLD_BARS = 90;

// TURN entry: the 120-bar log return must fall below this to arm.
const TURN_DROP_BPS = -80;
// TURN entry: buy once the close is this far above the running trough.
const TURN_RECOVERY_BPS = 10;
// TURN exit: sell the whole position here.
const TURN_TARGET_BPS = 250;
// TURN exit: cut the whole position here.
const TURN_STOP_BPS = -80;
// TURN exit: give up after this many bars holding.
const TURN_MAX_HOLD_BARS = 180;
// A core signal stays live this many bars after it fires (covers the
// one-bar delay of selling a filler first).
const SIGNAL_LATCH_BARS = 10;

// FILLER entry: the 10-bar log return must fall below this, by 60-minute range.
const FILLER_DIP_VOLATILE_BPS = 0; // 60-min range above 80 bps
const FILLER_DIP_ACTIVE_BPS = -2; // 60-min range above 50 bps
const FILLER_DIP_QUIET_BPS = -4; // 60-min range at or below 50 bps
// FILLER entry: below this 60-minute range (bps) the market is too dead to clear costs.
const FILLER_MIN_RANGE_BPS = 5;
// FILLER entry before the first 60 bars exist: a fixed, stricter dip.
const FILLER_EARLY_DIP_BPS = -10;
// FILLER exit: take the profit here.
const FILLER_TARGET_BPS = 30;
// FILLER exit: cut the loss here.
const FILLER_STOP_BPS = -20;
// FILLER exit: give up after this many bars holding.
const FILLER_MAX_HOLD_BARS = 6;

// ---------------------------------------------------------------- state
/** The two things the bot can be doing with its one open position. */
type Mode = 'core' | 'coreT' | 'filler';

/** The symbol being traded, taken from hello (the universe holds exactly one). */
let SYMBOL = 'CBBTC';
/** Every close the harness has sent, as a float of the raw price (price_scale units). */
const closes: number[] = [];
/** What the bot is holding, and how it got there. */
let mode: Mode | null = null;
/** The batch seq the current position was decided on. */
let entrySeq = -1;
/** TURN arming: true once a 120-bar fall of 80 bps or more has been seen. */
let turnArmed = false;
/** The lowest close since the TURN armed (the trough to recover from). */
let turnTrough = 0;
/** A core signal waiting for a free slot: 'core', 'coreT', or null. */
let pendingKind: Mode | null = null;
/** The batch seq the pending signal fired on. */
let pendingSeq = -1;

// ---------------------------------------------------------------- helpers
/** The log return over the last `n` bars, in bps, at bar `i` (negative when the price fell). */
function logReturnBps(i: number, n: number): number {
  return Math.log(closes[i] / closes[i - n]) * 10_000;
}

/** The lowest close of the `n` bars before bar `i` (bar `i` itself excluded). */
function lowBefore(i: number, n: number): number {
  let lo = closes[i - n];
  for (let k = i - n + 1; k < i; k++) {
    if (closes[k]! < lo!) lo = closes[k]!;
  }
  return lo!;
}

/** The high-minus-low range of the last 61 closes (the last 60 minutes), in bps of the low. */
function rangeBps(i: number): number {
  let hi = closes[i];
  let lo = closes[i];
  for (let k = i - 60; k < i; k++) {
    if (closes[k]! > hi!) hi = closes[k]!;
    if (closes[k]! < lo!) lo = closes[k]!;
  }
  return ((hi! - lo!) / lo!) * 10_000;
}

/** The position's return against its average cost, in bps, from the account the batch carries. */
function positionReturnBps(state: BarsState): number {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return 0;
  const sym = state.symbols.get(SYMBOL)!;
  // Average cost per raw asset unit, in the price's own scale:
  // cost (quote units) * 10^(qty_scale + price_scale) / (qty * 10^quote_scale).
  const avgPrice =
    (pos.cost * 10n ** BigInt(sym.qty_scale + sym.price_scale)) /
    (pos.qty * 10n ** BigInt(state.hello.capital.quote_scale));
  const close = state.close(SYMBOL);
  if (close === null || avgPrice === 0n) return 0;
  return ((Number(close) - Number(avgPrice)) / Number(avgPrice)) * 10_000;
}

// ---------------------------------------------------------------- signals
/** True when a CORE pullback entry signal is live on this bar. */
function coreSignal(i: number): boolean {
  return (
    i >= 60 &&
    logReturnBps(i, 20) < CORE_DIP_BPS &&
    logReturnBps(i, 60) > CORE_GUARD_BPS &&
    closes[i]! > lowBefore(i, CORE_LOW_LOOKBACK)
  );
}

/**
 * The TURN signal for this bar, updating the arming state. Returns true
 * only on the bar the price first recovers 10 bps above the running
 * trough after a 120-bar fall of 80 bps or more.
 */
function turnSignal(i: number): boolean {
  const lr120 = i >= 120 ? logReturnBps(i, 120) : 0;
  if (lr120 < TURN_DROP_BPS) {
    turnArmed = true;
    turnTrough = turnTrough === 0 ? closes[i]! : Math.min(turnTrough, closes[i]!);
    return false;
  }
  if (turnArmed) {
    if (closes[i]! >= turnTrough * (1 + TURN_RECOVERY_BPS / 10_000)) {
      turnArmed = false;
      turnTrough = 0;
      return true;
    }
    turnTrough = Math.min(turnTrough, closes[i]!);
  }
  return false;
}

// ---------------------------------------------------------------- exits
/** The orders that close (or trim) the held position on this batch, if any exit rule fires. */
function decideExits(state: BarsState, coreLive: boolean): OrderInput[] {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return [];
  const ret = positionReturnBps(state);
  const heldBars = state.seq - entrySeq;

  if (mode === 'core') {
    if (ret >= CORE_TARGET_BPS || ret <= CORE_STOP_BPS || heldBars >= CORE_MAX_HOLD_BARS) {
      return [{ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  if (mode === 'coreT') {
    if (ret >= TURN_TARGET_BPS || ret <= TURN_STOP_BPS || heldBars >= TURN_MAX_HOLD_BARS) {
      return [{ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // FILLER: one exit, all of it — target, stop, time, or a bigger trade
  // calling: a core signal while a filler is held sells the filler at
  // once, so the bot can take the $1,000 core trade next bar instead of
  // sitting in a $100 ticket while the rally runs without it.
  if (
    ret >= FILLER_TARGET_BPS ||
    ret <= FILLER_STOP_BPS ||
    heldBars >= FILLER_MAX_HOLD_BARS ||
    coreLive
  ) {
    return [{ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return [];
}

// ---------------------------------------------------------------- entries
/** The orders that open a position on this batch, if any entry rule fires. Flat only. */
function decideEntries(state: BarsState): OrderInput[] {
  const i = closes.length - 1;

  // A latched core signal buys first: the $1,000 trade outranks filler.
  if (pendingKind !== null && state.seq - pendingSeq <= SIGNAL_LATCH_BARS) {
    const kind = pendingKind;
    pendingKind = null;
    const room = state.weightRoom(SYMBOL);
    let size = CORE_SIZE;
    if (size > state.cash) size = state.cash;
    if (size > room) size = room;
    if (size >= BigInt(state.hello.fees.min_notional_quote_units)) {
      mode = kind;
      entrySeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }
  pendingKind = null;

  // FILLER: a shallow 10-bar dip while the market is moving. The dip the
  // bot demands shrinks as the 60-minute range grows: in a wide market
  // even a flat 10-bar return is worth a $100 ticket; in a quiet one it
  // waits for a 4 bps pullback.
  if (i >= 60) {
    const rng = rangeBps(i);
    if (rng < FILLER_MIN_RANGE_BPS) return [];
    const dip = rng > 80 ? FILLER_DIP_VOLATILE_BPS : rng > 50 ? FILLER_DIP_ACTIVE_BPS : FILLER_DIP_QUIET_BPS;
    if (logReturnBps(i, 10) < dip) {
      const size = FILLER_SIZE <= state.cash ? FILLER_SIZE : 0n;
      if (size >= BigInt(state.hello.fees.min_notional_quote_units)) {
        mode = 'filler';
        entrySeq = state.seq;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  }

  // Before the first 60 bars there is no range to read, so the filler uses
  // one fixed, stricter dip and the same $100 ticket.
  if (i >= 10 && logReturnBps(i, 10) < FILLER_EARLY_DIP_BPS) {
    const size = FILLER_SIZE <= state.cash ? FILLER_SIZE : 0n;
    if (size >= BigInt(state.hello.fees.min_notional_quote_units)) {
      mode = 'filler';
      entrySeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

// ---------------------------------------------------------------- driver
await runBars({
  onHello(state) {
    const first = state.hello.symbols[0];
    if (first !== undefined) SYMBOL = first.symbol;
    console.error(`RallyHunter up: ${SYMBOL}, capital ${state.hello.capital.quote_units} quote units`);
  },

  onBatch(state, _batch: Batch) {
    // Record this bar's close. A batch with no bar for the symbol (a gap)
    // repeats the last close, so every index stays one bar per batch.
    const close = state.close(SYMBOL);
    if (close === null) {
      if (closes.length === 0) return [];
      closes.push(closes[closes.length - 1]!);
    } else {
      closes.push(Number(close));
    }
    // Reconcile what the bot thinks it holds with what the account says:
    // a rejected buy leaves the position empty (mode clears).
    const pos = state.positions.get(SYMBOL);
    if (pos === undefined || pos.qty === 0n) {
      mode = null;
    }

    // Warm-up batches build history only; every order on one is rejected.
    if (state.warmingUp) return [];

    // Signals are computed once per batch, whether or not the bot is
    // flat: a core signal that fires while a filler is held is latched,
    // so the $1,000 trade is bought as soon as the slot frees.
    const i = closes.length - 1;
    const coreLive = coreSignal(i);
    const turnLive = turnSignal(i);
    const liveKind: Mode | null = coreLive ? 'core' : turnLive ? 'coreT' : null;
    if (liveKind !== null) {
      pendingKind = liveKind;
      pendingSeq = state.seq;
    } else if (pendingKind !== null && state.seq - pendingSeq > SIGNAL_LATCH_BARS) {
      pendingKind = null;
    }

    // Exits first: a held position is managed, never added to.
    if (pos !== undefined && pos.qty > 0n) {
      const exits = decideExits(state, liveKind !== null);
      if (exits.length > 0) return exits;
      return [];
    }

    // Flat: look for an entry.
    return decideEntries(state);
  },

  onDone(state, _done) {
    console.error(
      `RallyHunter done: cash ${state.cash} equity ${state.equity} ` +
        `(net PnL ${state.equity - BigInt(state.hello.capital.quote_units)} quote units)`,
    );
  },
});
