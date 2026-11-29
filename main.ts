import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

// Dip-buyer with a price-band exit, at most one position per symbol.
//
// Entry: once the warm-up is over, when a symbol we do not hold closes at least DIP_FRACTION below
// its close LOOKBACK bars earlier and at least COOLDOWN_BATCHES batches have passed since our last
// exit from it, spend STAKE_QUOTE_UNITS quote units on it, clamped to the weight-cap room, the cash
// on hand and the venue's minimum notional.
//
// Exit: sell the whole position when the latest close reaches TAKE_PROFIT times or falls to
// STOP_LOSS times the entry price, or when it has been held for MAX_HELD_BATCHES batches.
//
// The exit band is measured from the price the buy actually filled at, remembered from batch.fills,
// not from the position's cost in state.positions. fill.price is a per-unit price on the same scale
// as the bar closes, so the band compares like with like; position cost is a quote-denominated total
// with the fee folded in, and turning it into a per-unit basis would need a qty/scale division and
// would nudge the band by the fee. The recorded fill price is both simpler and the truer answer to
// "what did we pay per unit".

const STAKE_QUOTE_UNITS = 400_000_000n;
const LOOKBACK = 30;
const DIP_FRACTION = 0.005; // buy when the latest close is at least 0.50% below the close 30 bars earlier
const TAKE_PROFIT = 1.009; // sell when the latest close is at least 0.90% above the entry fill price
const STOP_LOSS = 0.996; // or at most -0.40% below it
const MAX_HELD_BATCHES = 300;
const COOLDOWN_BATCHES = 30;
const SLIPPAGE_BPS = 100;

interface SymbolState {
  closes: number[];
  entryFillPrice: number | null;
  heldSinceSeq: number;
  lastExitSeq: number | null;
}

const symbolStates = new Map<string, SymbolState>();

function stateFor(symbol: string): SymbolState {
  let sym = symbolStates.get(symbol);
  if (sym === undefined) {
    sym = { closes: [], entryFillPrice: null, heldSinceSeq: -1, lastExitSeq: null };
    symbolStates.set(symbol, sym);
  }
  return sym;
}

function shouldExit(sym: SymbolState, close: number | null, batchesHeld: number): boolean {
  const priceExit =
    sym.entryFillPrice !== null &&
    close !== null &&
    (close >= sym.entryFillPrice * TAKE_PROFIT || close <= sym.entryFillPrice * STOP_LOSS);
  return priceExit || batchesHeld >= MAX_HELD_BATCHES;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      const sym = stateFor(fill.symbol);
      if (fill.side === 'buy' && fill.status === 'filled') sym.entryFillPrice = Number(fill.price);
      if (fill.side === 'sell' && fill.status === 'filled') {
        sym.entryFillPrice = null;
        sym.lastExitSeq = batch.seq;
      }
    }
    for (const bar of batch.bars) stateFor(bar.symbol).closes.push(Number(BigInt(bar.c)));
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const sym = stateFor(symbol);
      const position = state.positions.get(symbol);
      const close = sym.closes.length > 0 ? sym.closes[sym.closes.length - 1]! : null;
      if (position !== undefined && position.qty > 0n) {
        if (sym.heldSinceSeq < 0) sym.heldSinceSeq = state.seq;
        const batchesHeld = state.seq - sym.heldSinceSeq + 1;
        if (shouldExit(sym, close, batchesHeld)) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      } else {
        sym.heldSinceSeq = -1;
        sym.entryFillPrice = null;
        if (
          close !== null &&
          sym.closes.length > LOOKBACK &&
          (sym.lastExitSeq === null || state.seq - sym.lastExitSeq >= COOLDOWN_BATCHES) &&
          close <= sym.closes[sym.closes.length - 1 - LOOKBACK]! * (1 - DIP_FRACTION)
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
