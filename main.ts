// Pump.fun Paper Sprint — make.fun entry.
//
// Strategy: momentum with fast exits, sized for a 10 SOL book with at
// most 5 open positions and a per-batch buy cap of 1% of a curve's real
// SOL reserve. Most pump.fun coins die within minutes; the ones that
// pay are the ones where many distinct buyers pile in early and keep
// coming. So the bot only buys a coin once the crowd has shown up —
// real reserve already meaningful, buy flow dominating sell flow, many
// distinct buyers — then builds the position over successive batches
// (the 1% cap makes one-shot sizing impossible anyway) while momentum
// holds. Exits are mechanical: bank half at 2.5x, trail the rest 35%
// under the peak, cut at -45%, and free the slot after ~30 minutes if
// the coin has not paid. Slots are the scarce resource, not cash.
//
// Prices come from the curve's virtual reserves (lamports per token
// unit); a position's average cost comes from the account's cost basis,
// fees included, so multiples below are net of entry fees.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry gates.
const MIN_RESERVE_SOL = 4; // crowd already here, cap allows real size
const MAX_RESERVE_SOL = 20; // past this the easy multiple is gone
const MAX_AGE_SLOTS = 1800; // ~12 min at 400ms slots: early or never
const MIN_BUYERS = 20; // distinct buyers seen
const MIN_BUY_SHARE = 0.85; // buy SOL / (buy + sell SOL), recent window
const MAX_RUNUP = 3; // price vs first seen: do not chase verticals

// Sizing and exits.
const TARGET_SOL = 0.02; // one buy per coin, never averaged down
const TAKE_PROFIT_X = 1.5; // bank half here
const TRAIL_DROP = 0.15; // sell the rest 15% under the peak price
const STOP_X = 0.75; // cut at -25% of average cost
const TIME_STOP_SLOTS = 1200; // ~8 min without paying: free the slot
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;

interface Coin {
  firstPrice: number;
  buyers: Set<string>;
  recent: { slot: number; buySol: number; sellSol: number }[];
  decided: boolean; // entered or passed for good
}

interface Held {
  entrySlot: number;
  peakPrice: number;
  banked: boolean; // took the 2.5x half already
  spentSol: number; // buys sent (filled or not) toward TARGET_SOL
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const orders: OrderInput[] = [];

    // Fold this batch's trades into the per-coin crowd statistics.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            firstPrice: priceOf(
              BigInt(e.virtual_quote_reserves),
              BigInt(e.virtual_token_reserves),
            ),
            buyers: new Set(),
            recent: [],
            decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          coin = {
            firstPrice: priceOf(
              BigInt(e.virtual_quote_reserves),
              BigInt(e.virtual_token_reserves),
            ),
            buyers: new Set(),
            recent: [],
            decided: false,
          };
          coins.set(e.mint, coin);
        }
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        if (e.is_buy) coin.buyers.add(e.user);
        coin.recent.push({
          slot: e.slot,
          buySol: e.is_buy ? sol : 0,
          sellSol: e.is_buy ? 0 : sol,
        });
        if (coin.recent.length > 120) coin.recent.shift();
      }
    }

    // Orders already in flight: never stack a second exit or entry on
    // the same coin while the first is still resolving.
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
    }

    // --- Exits first: they free slots and cash for entries. ---
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      const multiple = avgCost > 0 ? price / avgCost : 0;

      let h = held.get(mint);
      if (h === undefined) {
        h = { entrySlot: batch.slot, peakPrice: price, banked: false, spentSol: 0 };
        held.set(mint, h);
      }
      if (price > h.peakPrice) h.peakPrice = price;

      const sellAll = (why: string) => {
        if (orders.length >= caps.max_orders_per_batch) return;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        held.delete(mint);
        const coin = coins.get(mint);
        if (coin !== undefined) coin.decided = true;
        void why;
      };

      if (multiple <= STOP_X) {
        sellAll('stop');
      } else if (h.banked && price <= h.peakPrice * (1 - TRAIL_DROP)) {
        sellAll('trail');
      } else if (
        batch.slot - h.entrySlot > TIME_STOP_SLOTS &&
        multiple < 1.2
      ) {
        sellAll('time');
      } else if (!h.banked && multiple >= TAKE_PROFIT_X) {
        // Bank half; the rest rides the trailing stop.
        if (orders.length < caps.max_orders_per_batch) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount / 2n,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          h.banked = true;
        }
      }
    }

    // --- Entries and adds. ---
    // Capital guard: once free cash is nearly gone the book has already
    // told its story; stop opening new coins and let exits finish it,
    // which also keeps the drawdown guardrail out of reach.
    if (free < LAMPORTS_PER_SOL / 2n) return orders;
    let slots = caps.max_open_positions - state.committedPositionCount();
    // Coins we are selling in full this batch free their slot next batch,
    // not this one, so do not count them here.
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const mint = e.mint;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || curve === undefined || curve.complete) continue;

      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;

      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const isHeld = state.positions.has(mint) || held.has(mint);
      if (!isHeld) {
        if (coin.decided || slots <= 0) continue;
        const age =
          curve.created_slot === null ? 0 : batch.slot - curve.created_slot;
        if (age > MAX_AGE_SLOTS) {
          coin.decided = true;
          continue;
        }
        if (reserveSol < MIN_RESERVE_SOL) continue;
        if (reserveSol > MAX_RESERVE_SOL) {
          coin.decided = true;
          continue;
        }
        if (coin.buyers.size < MIN_BUYERS) continue;
        let buySol = 0;
        let sellSol = 0;
        for (const r of coin.recent) {
          if (batch.slot - r.slot <= 750) {
            buySol += r.buySol;
            sellSol += r.sellSol;
          }
        }
        if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < MIN_BUY_SHARE) {
          continue;
        }
        if (coin.firstPrice > 0 && price / coin.firstPrice > MAX_RUNUP) {
          coin.decided = true;
          continue;
        }
      }

      // Size: build toward TARGET_SOL, never past this batch's cap.
      let h = held.get(mint);
      if (h === undefined) {
        h = { entrySlot: batch.slot, peakPrice: price, banked: false, spentSol: 0 };
        held.set(mint, h);
        if (!isHeld) slots -= 1;
      }
      if (h.banked || h.spentSol > 0) continue; // one buy per coin, never add
      const remaining = TARGET_SOL - h.spentSol;
      if (remaining <= 0.01) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap <= 0n) continue;
      const want = BigInt(Math.floor(remaining * SOL));
      const amount = cap < want ? cap : want;
      if (amount < LAMPORTS_PER_SOL / 200n) continue; // under 0.005 SOL: dust
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      h.spentSol += Number(amount) / SOL;
      free -= amount + tx;
    }

    return orders;
  },
});
