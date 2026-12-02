// main.ts: volatility-scaled burst rider for the tokenized-stocks 24h race.
//
// Measured design (offline scan of the dev window, then verified by
// grade-local): per-symbol burst rider. Enter when the 30-bar return
// clears 1.0 sigma of the 60-bar 1-minute volatility (floored at 2 bps)
// and is at least 10 bps, with the close above its 120-bar EMA.
// Size 15% of equity, pyramid up to three 15% adds at +40/+80/+120 bps
// from entry. Exit everything on a 90 bps trailing stop from the peak
// close, minimum hold 3 bars. No take-profit, no max hold: on this window
// the money sits in a few multi-hour trends, and selling winners early
// or churning the quiet symbols loses more than it saves.
// Deterministic: bigint money math, plain arithmetic on bar closes for
// signals, no clock, no randomness, no environment reads.
import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const LOOKBACK = 30; // burst window, bars
const VOL_WINDOW = 60; // volatility window, bars
const VOL_FLOOR = 0.0002; // 2 bps per-minute stdev floor
const Z_MIN = 1.0; // entry z-score
const MIN_RET = 0.001; // 10 bps raw 30-bar return floor
const EMA_LEN = 120;
const SIZE_BPS = 1500; // 15% of equity per entry and per add
const ADD_STEP_BPS = 40; // adds at +40/+80/+120 bps from entry (gain is in bps)
const MAX_ADDS = 3;
const TRAIL_BPS = 90; // trailing stop from peak close, bps
const MIN_HOLD = 3; // bars before any exit
const COOLDOWN = 3; // bars after an exit before re-entry
const MAX_SLIPPAGE_BPS = 10000; // wide open, same as the baselines
const BPS = 10000n;

interface SymState {
  closes: number[]; // closes as plain price units, for signal math
  ema: number; // EMA120 of closes
  bar: number; // bars seen for this symbol
  inPosition: boolean; // bot-side belief, reconciled with state.positions
  entryBar: number; // bar index of the entry decision
  entryClose: number; // close at the entry decision bar
  peakClose: number; // max close since entry
  adds: number; // pyramid adds taken on this position
  lastExitBar: number; // bar index of the last exit, for cooldown
}

function newSymState(): SymState {
  return {
    closes: [],
    ema: 0,
    bar: -1,
    inPosition: false,
    entryBar: -1,
    entryClose: 0,
    peakClose: 0,
    adds: 0,
    lastExitBar: -1000,
  };
}

// Population stdev of the simple 1-minute returns over the last
// VOL_WINDOW bars, floored so quiet symbols never divide by ~zero.
function rollingVol(closes: number[]): number {
  const n = closes.length;
  const start = Math.max(1, n - VOL_WINDOW);
  const count = n - start;
  if (count < 10) return VOL_FLOOR;
  let mean = 0;
  for (let i = start; i < n; i++) mean += closes[i] / closes[i - 1] - 1;
  mean /= count;
  let acc = 0;
  for (let i = start; i < n; i++) {
    const r = closes[i] / closes[i - 1] - 1 - mean;
    acc += r * r;
  }
  const vol = Math.sqrt(acc / count);
  return vol > VOL_FLOOR ? vol : VOL_FLOOR;
}

function emaUpdate(prev: number, close: number): number {
  const alpha = 2 / (EMA_LEN + 1);
  return prev === 0 ? close : alpha * close + (1 - alpha) * prev;
}

// True when the burst signal fires on the latest close.
function burstFires(s: SymState): boolean {
  const n = s.closes.length;
  if (n < VOL_WINDOW + 1) return false;
  const close = s.closes[n - 1];
  const ret30 = close / s.closes[n - 1 - LOOKBACK] - 1;
  if (ret30 < MIN_RET) return false;
  const z = ret30 / (rollingVol(s.closes) * Math.sqrt(LOOKBACK));
  if (z < Z_MIN) return false;
  if (close < s.ema) return false;
  return true;
}

const states = new Map<string, SymState>();

function symState(symbol: string): SymState {
  let s = states.get(symbol);
  if (s === undefined) {
    s = newSymState();
    states.set(symbol, s);
  }
  return s;
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  if (state.warmingUp) return [];
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  // Fold the new closes in and reconcile bot-side beliefs with the
  // harness account (a rejected buy must not leave a phantom position).
  for (const symbol of state.symbols.keys()) {
    const closeRaw = state.close(symbol);
    if (closeRaw === null) continue;
    const s = symState(symbol);
    const meta = state.symbols.get(symbol);
    const scale = meta === undefined ? 7 : meta.price_scale;
    const close = Number(closeRaw) / 10 ** scale;
    s.closes.push(close);
    s.ema = emaUpdate(s.ema, close);
    s.bar += 1;
    const held = state.positions.get(symbol)?.qty ?? 0n;
    if (held > 0n && !s.inPosition) {
      s.inPosition = true;
      s.entryBar = s.bar;
      s.entryClose = close;
      s.peakClose = close;
      s.adds = 0;
    } else if (held === 0n && s.inPosition) {
      s.inPosition = false;
      s.lastExitBar = s.bar;
    }
  }

  // Exits: trailing stop from the peak close, after the minimum hold.
  for (const symbol of state.symbols.keys()) {
    const s = states.get(symbol);
    if (s === undefined || !s.inPosition) continue;
    const close = s.closes[s.closes.length - 1];
    if (close > s.peakClose) s.peakClose = close;
    const held = state.positions.get(symbol)?.qty ?? 0n;
    if (held === 0n) continue;
    const heldBars = s.bar - s.entryBar;
    const trailPrice = s.peakClose * (1 - TRAIL_BPS / 10000);
    if (heldBars >= MIN_HOLD && close <= trailPrice) {
      orders.push({ side: "sell", symbol, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS });
      s.inPosition = false;
      s.lastExitBar = s.bar;
    }
  }

  // Pyramid adds: one more 15% slice each time the gain from entry
  // clears the next +40 bps step, up to three adds, capped by the
  // per-position weight room and the cash left in this reply.
  for (const symbol of state.symbols.keys()) {
    const s = states.get(symbol);
    if (s === undefined || !s.inPosition) continue;
    const close = s.closes[s.closes.length - 1];
    if (s.adds >= MAX_ADDS) continue;
    const gainBps = (close / s.entryClose - 1) * 10000;
    if (gainBps < (s.adds + 1) * ADD_STEP_BPS) continue;
    const want = (state.equity * BigInt(SIZE_BPS)) / BPS;
    const room = state.weightRoom(symbol);
    const notional = want < room ? want : room;
    const spend = notional < cashLeft ? notional : cashLeft;
    if (spend < minNotional) continue;
    orders.push({ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= spend;
    s.adds += 1;
  }

  // Entries: flat symbols, past cooldown, burst signal firing.
  for (const symbol of state.symbols.keys()) {
    const s = states.get(symbol);
    if (s === undefined || s.inPosition) continue;
    if (s.bar - s.lastExitBar < COOLDOWN) continue;
    if (!burstFires(s)) continue;
    const want = (state.equity * BigInt(SIZE_BPS)) / BPS;
    const room = state.weightRoom(symbol);
    const notional = want < room ? want : room;
    const spend = notional < cashLeft ? notional : cashLeft;
    if (spend < minNotional) continue;
    orders.push({ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= spend;
    const close = s.closes[s.closes.length - 1];
    s.inPosition = true;
    s.entryBar = s.bar;
    s.entryClose = close;
    s.peakClose = close;
    s.adds = 0;
  }

  return orders;
}

function onHello(state: BarsState): void {
  const symbols = [...state.symbols.keys()].join(",");
  console.error(
    `hello symbols=${symbols} capital=${state.hello.capital.quote_units} ` +
      `max_positions=${state.hello.caps.max_open_positions} max_weight_bps=${state.hello.caps.max_weight_bps} ` +
      `warmup=${state.warmupBars} fee_bps=${state.hello.fees.fee_bps}`,
  );
}

function onDone(state: BarsState): void {
  console.error(
    `done batches=${state.seq + 1} equity=${state.equity} cash=${state.cash} ` +
      `positions=${[...state.positions.entries()].map(([s, p]) => `${s}:${p.qty}`).join(",")}`,
  );
}

await runBars({ onHello, onBatch, onDone });
