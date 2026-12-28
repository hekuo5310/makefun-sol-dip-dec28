// Dip And Done — hourly SOL/USDC paper bot.
// Bounty: u-luna-dev-hourly-sol-usdc-paper-99f57764
//
// A mean-reversion temperament: buy an oversold hour, then leave on
// schedule rather than falling in love with the trade. A symbol
// qualifies after dropping at least 1.2% across 6 bars while its
// price still sits above 98% of the 48-bar average close, which
// frames the move as a pullback rather than a breakdown. No more
// than two holdings at once. Every exit is mechanical — +3% above
// cost, -4% below cost, or 18 bars held, whichever comes first —
// and being flat is the normal state.
//
// Every decision derives from the bars — no clock, no dice.
import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PULLBACK_BARS = 6;
const PULLBACK_BPS = 120; // at least 1.2% down across the pullback
const TREND_BARS = 48;
const MAX_POSITIONS = 2;
const LONGEST_HOLD = 18;
const PROFIT_BPS = 300n;
const LOSS_BPS = 400n;
const SLIPPAGE = 10_000;

const closeHistory = new Map<string, (bigint | null)[]>();
const entryBar = new Map<string, number>();

function closeAtBar(symbol: string, seq: number): bigint | null {
  return closeHistory.get(symbol)?.[seq] ?? null;
}

function meanClose(symbol: string, seq: number, span: number): number | null {
  let total = 0;
  let counted = 0;
  for (let i = seq - span + 1; i <= seq; i++) {
    const value = closeAtBar(symbol, i);
    if (value !== null) { total += Number(value); counted++; }
  }
  return counted >= span / 2 ? total / counted : null;
}

function dipCandidates(state: BarsState, seq: number): string[] {
  const rows: { symbol: string; drop: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.positions.has(symbol)) continue;
    const latest = closeAtBar(symbol, seq);
    const earlier = closeAtBar(symbol, seq - PULLBACK_BARS);
    const trend = meanClose(symbol, seq, TREND_BARS);
    if (latest === null || earlier === null || trend === null || earlier === 0n) continue;
    const drop = Number(latest) / Number(earlier) - 1;
    if (drop <= -PULLBACK_BPS / 10_000 && Number(latest) > trend * 0.98) {
      rows.push({ symbol, drop });
    }
  }
  rows.sort((a, b) => a.drop - b.drop); // steepest pullback first
  return rows.map((row) => row.symbol);
}

await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) closeHistory.set(symbol, []);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const history = closeHistory.get(symbol)!;
      while (history.length < batch.seq) history.push(history[history.length - 1] ?? null);
      history[batch.seq] = state.close(symbol);
    }
    if (state.warmingUp || batch.seq < TREND_BARS) return [];

    const orders: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const value = state.value(symbol, position.qty);
      const heldFor = batch.seq - (entryBar.get(symbol) ?? batch.seq);
      const profitHit = position.cost > 0n && value * BPS >= position.cost * (BPS + PROFIT_BPS);
      const lossHit = position.cost > 0n && value * BPS <= position.cost * (BPS - LOSS_BPS);
      if (profitHit || lossHit || heldFor >= LONGEST_HOLD) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE });
        entryBar.delete(symbol);
      }
    }
    if (orders.length > 0) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    const slots = MAX_POSITIONS - state.positions.size;
    if (slots <= 0) return [];
    const chosen = dipCandidates(state, batch.seq).slice(0, slots);
    const share = (state.cash * 90n) / 100n / BigInt(Math.max(1, chosen.length));
    for (const symbol of chosen) {
      const room = state.weightRoom(symbol);
      const amount = share < room ? share : room;
      if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE });
      entryBar.set(symbol, batch.seq);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
