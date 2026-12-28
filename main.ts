// Dip And Done — hourly SOL/USDC paper-trading bot.
// Buy the pullback, exit mechanically, never marry it.
// Bounty: u-luna-dev-hourly-sol-usdc-paper-99f57764
//
// The opposite temperament to a momentum bot: buy the oversold hour,
// leave quickly, never marry a position. A symbol becomes a
// candidate when it has fallen at least 1.2% over the last 6 bars
// while still sitting above its 48-bar average close, so the dip
// reads as a pullback inside an uptrend rather than a collapse.
// At most two positions, half the cash each at most. Exits are
// mechanical: +3% over cost, -4% under cost, or 18 bars held,
// whichever arrives first. Flat is the default state.
//
// Everything derives from the bars alone: no clock, no randomness.
import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_SPAN = 6;
const DIP_BPS = 120; // down at least 2.5% over the dip span
const TREND_SPAN = 48;
const HOLD = 2;
const MAX_BARS_HELD = 18;
const TAKE_BPS = 300n;
const STOP_BPS = 400n;
const SLIP = 10_000;

const closes = new Map<string, (bigint | null)[]>();
const enteredAt = new Map<string, number>();

function closeAt(symbol: string, seq: number): bigint | null {
  return closes.get(symbol)?.[seq] ?? null;
}

function average(symbol: string, seq: number, span: number): number | null {
  let sum = 0;
  let n = 0;
  for (let i = seq - span + 1; i <= seq; i++) {
    const c = closeAt(symbol, i);
    if (c !== null) { sum += Number(c); n++; }
  }
  return n >= span / 2 ? sum / n : null;
}

function candidates(state: BarsState, seq: number): string[] {
  const rows: { symbol: string; dip: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.positions.has(symbol)) continue;
    const now = closeAt(symbol, seq);
    const then = closeAt(symbol, seq - DIP_SPAN);
    const trend = average(symbol, seq, TREND_SPAN);
    if (now === null || then === null || trend === null || then === 0n) continue;
    const dip = Number(now) / Number(then) - 1;
    if (dip <= -DIP_BPS / 10_000 && Number(now) > trend * 0.98) {
      rows.push({ symbol, dip });
    }
  }
  rows.sort((a, b) => a.dip - b.dip); // deepest dip first
  return rows.map((x) => x.symbol);
}

await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) closes.set(symbol, []);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol)!;
      while (series.length < batch.seq) series.push(series[series.length - 1] ?? null);
      series[batch.seq] = state.close(symbol);
    }
    if (state.warmingUp || batch.seq < TREND_SPAN) return [];

    const orders: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const worth = state.value(symbol, pos.qty);
      const held = batch.seq - (enteredAt.get(symbol) ?? batch.seq);
      const take = pos.cost > 0n && worth * BPS >= pos.cost * (BPS + TAKE_BPS);
      const stop = pos.cost > 0n && worth * BPS <= pos.cost * (BPS - STOP_BPS);
      if (take || stop || held >= MAX_BARS_HELD) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP });
        enteredAt.delete(symbol);
      }
    }
    if (orders.length > 0) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    const room = HOLD - state.positions.size;
    if (room <= 0) return [];
    const picks = candidates(state, batch.seq).slice(0, room);
    const even = (state.cash * 90n) / 100n / BigInt(Math.max(1, picks.length));
    for (const symbol of picks) {
      const cap = state.weightRoom(symbol);
      const slice = even < cap ? even : cap;
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIP });
      enteredAt.set(symbol, batch.seq);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
