// Early-breakout momentum bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea, from the dev window's own tape (24h, 2-3 Nov 2026, 1222 universe coins):
//   * a coin that pumps 1.5x off its create price keeps drifting up for ~10 slots
//     (median +3.9% ten slots after the first 1.5x print, 48% of them +5% or more,
//     mean +15% — a fat right tail of runners), then mean-reverts hard
//     (median -24% two hundred slots later). So: enter fast on a confirmed early
//     breakout, exit fast, never ride the reversion.
//   * the house sniper loses ~1.4k lamports per coin because its buys are tiny
//     (the 1%-of-real-reserve cap on a fresh curve only allows ~0.003 SOL),
//     so the fixed 105k-lamport tx fee is ~3.5% of the buy. This bot only buys
//     once the curve holds enough real SOL for the 1% cap to allow a real size,
//     and sizes each buy so the tx fee is a small share of the trade.
//   * round-trip cost at 0.05 SOL is ~2.5% curve fees + ~2% own market impact
//     + ~0.4% tx fees, so exits are convex: a tight stop (-6%) against a wide
//     take-profit (+20%) plus a trailing stop once the trade is working.
//   * the creator selling, a single large sell, or net flow turning negative
//     ends the trade at once: most curves dump back to their create price
//     (the last trade of a drained curve prints exactly the create price).
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest / oldest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** SOL to put into one position in total (each buy still capped at 1% of real SOL). */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRqSol: number;
  maxRqSol: number;
  /** Price now over the create price: entry window. */
  minRunup: number;
  maxRunup: number;
  /** Entry flow window (slots) and what it must show. */
  window: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it. */
  maxBigSellBps: number;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Exit when the position is worth this much over / under its cost (bps). */
  tpBps: number;
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Add-on: buy more while the price is this far above the last buy's decision price (bps). */
  addStepBps: number;
  /** Add-on: the position must be worth at least cost * (1 + addIfUpBps) to add. */
  addIfUpBps: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 40,
  stakeSol: 0.45,
  initialSol: 0.15,
  addSol: 0.15,
  minBuySol: 0.01,
  minRqSol: 1,
  maxRqSol: 40,
  minRunup: 1.1,
  maxRunup: 1.4,
  window: 30,
  minNetSol: 0.5,
  minBuys: 3,
  minBuyers: 6,
  maxBuyerShare: 0.6,
  skipDevSold: true,
  maxBigSellBps: 5000,
  buySlipBps: 1000,
  tpBps: 100000,
  slBps: 1500,
  trailArmBps: 800,
  trailBps: 300,
  maxHold: 200,
  fadeWindow: 10,
  fadeNetSol: 0.3,
  exitOnDevSell: true,
  staleSlots: 200,
  addStepBps: 500,
  addIfUpBps: 0,
  cooldown: 100,
  maxEntries: 1,
  maxMain: 5,
  maxExposureSol: 4.5,
};

const LAMPORTS = 1e9;
const BPS = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string;
  price0: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  bigSellBps: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  txPaid: number;
}

/** What selling `tokens` against (vq, vt) pays after curve fees (95 + 30 bps fallback). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = Number((tokens * vq) / (vt + tokens));
  return (q / LAMPORTS) * (1 - 0.0125);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: '',
        price0: 0,
        trades: [],
        entries: 0,
        lastExit: -1e12,
        devSold: false,
        bigSellBps: 0,
        lastTradeSlot: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net SOL (buys minus sells) over the last `w` slots, plus buy-side stats. */
  const flow = (t: Tape, now: number, w: number): { net: number; buys: number; buyers: number; buySol: number; topShare: number } => {
    const from = now - w;
    let net = 0;
    let buys = 0;
    let buySol = 0;
    const byUser = new Map<string, number>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= from) break;
      if (tr.buy) {
        net += tr.sol;
        buys++;
        buySol += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        net -= tr.sol;
      }
    }
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return { net, buys, buyers: byUser.size, buySol, topShare: buySol > 0 ? top / buySol : 0 };
  };

  const entrySignal = (t: Tape, now: number, rqSol: number, price: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge || now - t.created > p.maxAge) return false;
    if (t.price0 <= 0) return false;
    const runup = price / t.price0;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    if (p.skipDevSold && t.devSold) return false;
    if (t.bigSellBps > p.maxBigSellBps) return false;
    const f = flow(t, now, p.window);
    if (f.net < p.minNetSol) return false;
    if (f.buys < p.minBuys || f.buyers < p.minBuyers) return false;
    if (f.topShare > p.maxBuyerShare) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.price0 = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (!e.is_buy) {
            if (e.user === t.creator) t.devSold = true;
            const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
            if (rqBefore > 0) {
              const bps = (sol / rqBefore) * BPS;
              if (bps > t.bigSellBps) t.bigSellBps = bps;
            }
          }
        } else {
          // CompleteEvent: the replay closes the position itself.
          const t = tapes.get(e.mint);
          if (t !== undefined) t.lastExit = now;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      // Tx fees paid on this position's fills so far.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += Number(f.tx_fee_lamports) / LAMPORTS;
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS + h.txPaid;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && cost > 0 && value >= cost * (1 + p.tpBps / BPS)) exit = true;
        if (!exit && cost > 0 && value <= cost * (1 - p.slBps / BPS)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArmBps / BPS) && value <= h.peakValue * (1 - p.trailBps / BPS)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow).net < -p.fadeNetSol) exit = true;
        if (!exit && p.exitOnDevSell && t.devSold) exit = true;
        if (!exit && now - t.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(
        p.maxMain - held.size,
        state.hello.caps.max_open_positions - state.committedPositionCount(),
      );
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol, price)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStepBps / BPS)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS + h.txPaid) * (1 + p.addIfUpBps / BPS)) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
            txPaid: 0,
          });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }
      return orders;
    },
  };
}
