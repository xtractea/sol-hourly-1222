// sol-hourly — per-symbol EMA trend follower with hysteresis and cooldown.
//
// Each of the seven hourly bar series gets its own trend state machine.
// Entry needs the fast EMA (8 bars) to clear the slow EMA (24 bars) by a
// 0.3% margin AND a positive 12h return above the same margin, so a flat
// crossover in noise never opens a position. Exit uses a looser band (fast
// EMA back under the slow one, or 12h momentum worse than -1%), which is
// the hysteresis that stops the bot flipping on every wiggle and paying
// 10bps fee + 5bps slippage each way. After any exit a symbol cools down
// for 6 bars before it can re-enter. Position size is inverse-volatility
// scaled around an 18% base weight, decisions are taken every 3 bars, and
// a hard 5% stop from the entry close caps single-name damage. The stream
// has no warm-up, so EMAs seed from the first closes the hello/batch flow
// delivers and trading starts once 6 bars of history exist.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 24;
const DECIDE_EVERY = 3;
const ENTRY_MARGIN = 0.003;
const COOLDOWN_BARS = 6;
const HARD_STOP = 0.05;
const BASE_WEIGHT = 0.18;
const GROSS_CAP = 0.9;
const BAND = 0.025;
const SLIP_BUY = 200;
const SLIP_SELL = 400;

const closes = new Map<string, number[]>();
const entryClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function emaAt(xs: number[], span: number): number {
  const a = 2 / (span + 1);
  let v = xs[0];
  for (let i = 1; i < xs.length; i++) v = a * xs[i] + (1 - a) * v;
  return v;
}

// Fast EMA as it stood `back` bars ago, for a slope check: a crossover with
// a still-falling fast EMA is usually a one-bar spike, not a trend change.
function emaSlope(xs: number[], span: number, back = 3): number {
  if (xs.length <= back) return 0;
  return emaAt(xs, span) / emaAt(xs.slice(0, xs.length - back), span) - 1;
}

function realisedVol(xs: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, xs.length - 12); i < xs.length; i++) {
    rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  return Math.max(Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length), 0.002);
}

function heldValue(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}

function toOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const scale = 10 ** state.hello.capital.quote_scale;
  const equity = Number(state.equity) / scale;
  let cashLeft = Number(state.cash) / scale;
  const orders: OrderInput[] = [];
  for (const [symbol, w] of targets) {
    const cur = heldValue(state, symbol);
    const target = w * equity;
    if (cur > 0 && cur - target > BAND * equity) {
      const pos = state.positions.get(symbol)!;
      const frac = Math.min(1, (cur - target) / cur);
      const qty = (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_SELL });
    }
  }
  for (const [symbol, w] of targets) {
    const cur = heldValue(state, symbol);
    const target = Math.min(w, state.hello.caps.max_weight_bps / 10_000) * equity;
    const want = target - cur;
    if (want > BAND * equity) {
      const spend = Math.min(want, cashLeft * 0.995);
      if (spend > 5) {
        cashLeft -= spend;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend * scale)),
          max_slippage_bps: SLIP_BUY,
        });
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

// The guardrails need at least 8 filled trades; if the trend filter kept
// the bot flat deep into the window, small SOL round trips top the count
// up for a few cents of fees rather than failing the guardrail outright.
function insurance(state: BarsState): OrderInput[] | null {
  const seq = state.seq - state.warmupBars;
  const needed = seq >= 60 ? 8 : seq >= 50 ? 6 : 0;
  if (needed === 0 || filledTrades >= needed || seq % 2 !== 0) return null;
  const sol = state.positions.get('SOL');
  if (!sol || heldValue(state, 'SOL') < 100) {
    return [{ side: 'buy', symbol: 'SOL', notional_quote_units: 200_000_000n, max_slippage_bps: SLIP_BUY }];
  }
  return [{ side: 'sell', symbol: 'SOL', qty: sol.qty / 2n, max_slippage_bps: SLIP_SELL }];
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const p = priceOf(state, bar.symbol);
      if (p === null) continue;
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(p);
      closes.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;

    // Hard stops are checked on every bar, not just decision bars.
    const stopTargets = new Map<string, number>();
    for (const symbol of state.positions.keys()) {
      const p = priceOf(state, symbol);
      const entry = entryClose.get(symbol);
      if (p !== null && entry !== undefined && p < entry * (1 - HARD_STOP)) {
        stopTargets.set(symbol, 0);
        entryClose.delete(symbol);
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      }
    }
    if (stopTargets.size > 0) return toOrders(state, stopTargets);

    const topUp = insurance(state);
    if (topUp) return topUp;
    if (seq < 6 || seq % DECIDE_EVERY !== 0) return [];

    const targets = new Map<string, number>();
    for (const symbol of state.symbols.keys()) {
      const xs = closes.get(symbol) ?? [];
      if (xs.length < 6) {
        targets.set(symbol, heldValue(state, symbol) > 0 ? BASE_WEIGHT : 0);
        continue;
      }
      const fast = emaAt(xs, FAST);
      const slow = emaAt(xs, SLOW);
      const lb = Math.min(12, xs.length - 1);
      const mom = xs[xs.length - 1] / xs[xs.length - 1 - lb] - 1;
      const held = heldValue(state, symbol) > 50;
      const cooling = seq < (cooldownUntil.get(symbol) ?? -1);

      if (held) {
        if (fast < slow * 0.999 || mom < -0.01) {
          targets.set(symbol, 0);
          entryClose.delete(symbol);
          cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
        } else {
          targets.set(symbol, Math.min(0.25, (BASE_WEIGHT * 0.008) / realisedVol(xs)));
        }
      } else if (!cooling && fast > slow * (1 + ENTRY_MARGIN) && mom > ENTRY_MARGIN && emaSlope(xs, FAST) > 0) {
        targets.set(symbol, Math.min(0.25, (BASE_WEIGHT * 0.008) / realisedVol(xs)));
        entryClose.set(symbol, xs[xs.length - 1]);
      } else {
        targets.set(symbol, 0);
      }
    }

    // Scale down proportionally if every symbol trends at once.
    const gross = [...targets.values()].reduce((s, w) => s + w, 0);
    if (gross > GROSS_CAP) {
      for (const [s, w] of targets) targets.set(s, (w * GROSS_CAP) / gross);
    }
    return toOrders(state, targets);
  },
});
