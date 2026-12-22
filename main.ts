import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MEAN_BARS = 36;
const ENTRY_DISCOUNT = 0.03;
const STABILIZATION_FLOOR = -0.005;
const BOUNCE_TARGET = 0.015;
const STOP_DISTANCE = 0.025;
const TARGET_WEIGHT_BPS = 1_200;
const MAX_POSITIONS = 3;
const MAX_SLIPPAGE_BPS = 100;
const BPS = 10_000n;

interface SymbolState {
  closes: number[];
  entryPrice: number | null;
}
const history = new Map<string, SymbolState>();

function average(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function observe(bar: Bar): SymbolState {
  let s = history.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [], entryPrice: null };
    history.set(bar.symbol, s);
  }
  s.closes.push(Number(bar.c));
  if (s.closes.length > MEAN_BARS) s.closes.shift();
  return s;
}

function entryScore(bar: Bar, s: SymbolState): number | null {
  if (s.closes.length < MEAN_BARS) return null;
  const close = Number(bar.c);
  const mean = average(s.closes);
  const twoBarMomentum = close / s.closes[s.closes.length - 3]! - 1;
  if (close > mean * (1 - ENTRY_DISCOUNT) || twoBarMomentum < STABILIZATION_FLOOR) return null;
  // Deeper discounts rank first; symbol name is the deterministic tie breaker.
  return 1 - close / mean;
}

await runBars({
  onBatch(state, batch) {
    const current = new Map<string, Bar>();
    const scores = new Map<string, number>();
    for (const bar of batch.bars) {
      current.set(bar.symbol, bar);
      const s = observe(bar);
      const score = entryScore(bar, s);
      if (score !== null) scores.set(bar.symbol, score);
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const s = history.get(fill.symbol);
      if (s !== undefined) s.entryPrice = fill.side === 'buy' ? Number(fill.price) : null;
    }
    if (state.warmingUp) return [];

    const sells: SellInput[] = [];
    for (const [symbol, position] of state.positions) {
      const bar = current.get(symbol);
      const s = history.get(symbol);
      if (bar === undefined || s?.entryPrice == null) continue;
      const close = Number(bar.c);
      const mean = average(s.closes);
      if (
        close >= mean ||
        close >= s.entryPrice * (1 + BOUNCE_TARGET) ||
        close <= s.entryPrice * (1 - STOP_DISTANCE)
      ) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, state.hello.caps.max_orders_per_bar);
    const openSlots = Math.max(
      0,
      Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - state.positions.size,
    );
    const candidates = [...scores.entries()]
      .filter(([symbol]) => !state.positions.has(symbol))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const maxWeight = (state.equity * BigInt(TARGET_WEIGHT_BPS)) / BPS;
    let cash = state.cash;
    let bought = 0;
    for (const [symbol] of candidates) {
      if (bought >= openSlots || orders.length >= state.hello.caps.max_orders_per_bar) break;
      const room = state.weightRoom(symbol);
      const amount = [maxWeight, room, cash].reduce((smallest, value) => value < smallest ? value : smallest);
      if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= amount;
      bought++;
    }
    return orders;
  },
});
