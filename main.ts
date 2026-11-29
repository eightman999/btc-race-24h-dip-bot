import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const STAKE_QUOTE_UNITS = 400_000_000n;
const LOOKBACK = 30;
const DIP_FRACTION = 0.005; // buy when the latest close is at least 0.50% below the close 30 bars earlier
const TAKE_PROFIT = 1.009; // sell when the latest close is at least 0.90% above the entry fill price
const STOP_LOSS = 0.996; // or at most -0.40% below it
const MAX_HELD_BATCHES = 300;
const COOLDOWN_BATCHES = 30;
const SLIPPAGE_BPS = 100;

interface SymState {
  closes: number[];
  entry: number | null;
  heldSince: number;
  lastExit: number | null;
}

const syms = new Map<string, SymState>();

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], entry: null, heldSince: -1, lastExit: null };
    syms.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      const s = symState(fill.symbol);
      if (fill.side === 'buy' && fill.status === 'filled') s.entry = Number(fill.price);
      if (fill.side === 'sell' && fill.status === 'filled') {
        s.entry = null;
        s.lastExit = batch.seq;
      }
    }
    for (const bar of batch.bars) symState(bar.symbol).closes.push(Number(BigInt(bar.c)));
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = symState(symbol);
      const position = state.positions.get(symbol);
      const close = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : null;
      if (position !== undefined && position.qty > 0n) {
        if (s.heldSince < 0) s.heldSince = state.seq;
        const held = state.seq - s.heldSince + 1;
        const priceExit =
          s.entry !== null &&
          close !== null &&
          (close >= s.entry * TAKE_PROFIT || close <= s.entry * STOP_LOSS);
        if (priceExit || held >= MAX_HELD_BATCHES) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      } else {
        s.heldSince = -1;
        s.entry = null;
        if (
          close !== null &&
          s.closes.length > LOOKBACK &&
          (s.lastExit === null || state.seq - s.lastExit >= COOLDOWN_BATCHES) &&
          close <= s.closes[s.closes.length - 1 - LOOKBACK]! * (1 - DIP_FRACTION)
        ) {
          let amount = STAKE_QUOTE_UNITS;
          const room = state.weightRoom(symbol);
          if (room < amount) amount = room;
          if (state.cash < amount) amount = state.cash;
          if (amount > 0n && amount >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
          }
        }
      }
    }
    return orders;
  },
});
