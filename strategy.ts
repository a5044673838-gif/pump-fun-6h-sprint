// Crowd-flow momentum for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: on a 6-hour tape the money is in a handful of curves where many distinct wallets keep
// pushing net SOL in after the launch noise settles. So this bot only buys mature curves whose
// recent tape shows broad, accelerating inflow with price near its window high, starts small, and
// earns its size: adds happen only while the position is already up, price has stepped up since
// the last add, and net inflow continues. False starts stay cheap; runners get the stake.
//
// Exits are whole-position: a stop against cost, a trailing stop once up, a fade exit when net
// flow turns clearly negative, a big-sell exit, a time cap, and a harvest exit when the curve's
// real SOL reserve approaches graduation (bank the curve price instead of riding completion).
//
// Guardrail: the run needs round trips of at least 0.01 SOL on at least 20 distinct coins.
// Main entries normally cover that; if distinct filled coins lag a block-time pace toward 24,
// tiny probe round trips on liquid curves fill only the gap.
//
// Deterministic: no clock, no randomness, no environment; iteration only over insertion-ordered
// maps fed by the batch stream, and candidate ranking breaks ties by first-seen order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;          // entry lookback, slots
  minNetSol: number;       // net inflow over the window
  minBuys: number;         // buy trades in the window
  minBuyers: number;       // distinct buyers in the window
  minPriceUp: number;      // price rise across the window, lower bound
  maxPriceUp: number;      // ... and upper bound (already ran too far)
  accel: number;           // newer-half net >= accel * older-half net
  nearHigh: number;        // price >= nearHigh * window high
  maxBuyerShare: number;   // largest buyer share of window buy SOL
  minRqSol: number;        // real SOL reserve bounds at entry
  maxRqSol: number;
  minAge: number;          // slots since create before entry
  stakeSol: number;        // total SOL per position
  initialSol: number;      // first buy
  addSol: number;          // each add
  addStep: number;         // price step-up needed between adds
  addIfUp: number;         // position value >= cost * (1 + addIfUp) to add
  addNetSol: number;       // window net inflow needed to add
  minBuySol: number;       // smallest buy worth the fixed fee
  buySlipBps: number;
  stopLoss: number;
  trail: number;
  trailArm: number;        // trailing stop arms at cost * (1 + trailArm)
  fadeWindow: number;
  fadeNetSol: number;      // exit when fade-window net < -fadeNetSol
  bigSellSol: number;      // exit on one recorded sell this large
  maxHold: number;         // slots
  holdIfUp: number;        // time cap waived while up this much
  harvestRqSol: number;    // harvest near graduation at this real reserve
  takeProfit: number;      // exit whole position at cost * (1 + takeProfit); large = off
  cooldown: number;        // slots after exit before re-entry
  maxEntries: number;      // entries per coin
  maxMain: number;         // main positions at once (rest of the cap is probe room)
  maxExposureSol: number;  // total cost across positions
  targetCoins: number;     // distinct-coin pace target (guardrail is 20)
  paceSecs: number;        // block-time seconds over which the pace runs
  probeSol: number;
  entryGap: number;        // min slots between new main entries
}

export const DEFAULT_PARAMS: Params = {
  window: 36,
  minNetSol: 2,
  minBuys: 4,
  minBuyers: 7,
  minPriceUp: 0.01,
  maxPriceUp: 0.3,
  accel: 0.9,
  nearHigh: 0.94,
  maxBuyerShare: 0.5,
  minRqSol: 2.5,
  maxRqSol: 55,
  minAge: 400,
  stakeSol: 1,
  initialSol: 0.2,
  addSol: 0.2,
  addStep: 0.02,
  addIfUp: 0.02,
  addNetSol: 0.3,
  minBuySol: 0.02,
  buySlipBps: 500,
  stopLoss: 0.1,
  trail: 0.18,
  trailArm: 0.08,
  fadeWindow: 8,
  fadeNetSol: 0.3,
  bigSellSol: 3,
  maxHold: 300,
  holdIfUp: 0.6,
  harvestRqSol: 72,
  takeProfit: 0.22,
  cooldown: 200,
  maxEntries: 1,
  maxMain: 4,
  maxExposureSol: 6.5,
  targetCoins: 22,
  paceSecs: 19_800,
  probeSol: 0.012,
  entryGap: 0,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps, for close-value estimates only

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; trades: Trade[]; entries: number; lastExit: number }
interface Held {
  opened: number; peak: number; invested: number; exiting: boolean;
  filled: boolean; lastAddPrice: number; lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const probeTried = new Set<Pubkey>();
  let lastProbeSlot = -1e12;
  let lastEntrySlot = -1e12;
  const roundTripped = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL and a filled sell
  const boughtBig = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) { t = { created: null, trades: [], entries: 0, lastExit: -1e12 }; tapes.set(mint, t); }
    return t;
  };

  // Entry score, or -1 when the tape does not qualify. Higher = stronger broad inflow.
  const score = (t: Tape, now: number, rqSol: number): number => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return -1;
    if (t.created === null || now - t.created < p.minAge) return -1;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
    let startPrice = -1, high = 0, last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) { startPrice = tr.price; continue; }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed; else netNew += signed;
      if (tr.buy) { buySol += tr.sol; buys++; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
      else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return -1;
    const net = buySol - sellSol;
    if (net < p.minNetSol || startPrice <= 0) return -1;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return -1;
    if (last < high * p.nearHigh) return -1;
    if (netNew <= 0 || netNew < p.accel * netOld) return -1;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return -1;
    return net / Math.max(1, rqSol) + byUser.size * 0.01 + Math.min(up, 1) * 0.05;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded: Pubkey[] = [];
      const tradedSet = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) boughtBig.add(f.mint);
        if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          if (!tradedSet.has(e.mint)) { tradedSet.add(e.mint); traded.push(e.mint); }
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true; else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      let free = Number(state.freeCashLamports()) / LAMPORTS;

      // Exits first, whole position.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && rqSol >= p.harvestRqSol && value > cost) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit || pendingByMint.get(mint)?.sell) { if (exit) h.exiting = true; continue; }
        h.exiting = true;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe exits: sell as soon as the probe buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) { if (!pendingByMint.has(mint)) probes.delete(mint); continue; }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Adds to existing positions (earned size), then ranked new entries.
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      const tryBuy = (mint: Pubkey, want: number): number => {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol * 0.98, want, p.maxExposureSol - exposure, free - tx - 0.02);
        if (amount < p.minBuySol) return 0;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        return amount;
      };

      for (const mint of traded) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        if (h === undefined || h.exiting || !h.filled || pendingByMint.has(mint)) continue;
        if (h.invested >= p.stakeSol - p.minBuySol) continue;
        const curve = state.curves.get(mint);
        const pos = state.positions.get(mint);
        if (curve === undefined || curve.complete || pos === undefined) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
        if (flow(tapes.get(mint)!, now, p.window) < p.addNetSol) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS > p.maxRqSol) continue;
        const got = tryBuy(mint, Math.min(p.addSol, p.stakeSol - h.invested));
        if (got > 0) { h.invested += got; h.lastAddPrice = price; }
      }

      if (slotsLeft > 0 && mainLeft > 0 && now - lastEntrySlot >= p.entryGap) {
        const cands: { mint: Pubkey; s: number; idx: number }[] = [];
        for (let i = 0; i < traded.length; i++) {
          const mint = traded[i]!;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          const s = score(t, now, Number(curve.real_quote_reserves) / LAMPORTS);
          if (s >= 0) cands.push({ mint, s, idx: i });
        }
        cands.sort((a, b) => b.s - a.s || a.idx - b.idx);
        for (const c of cands) {
          if (orders.length >= cap || slotsLeft <= 0 || mainLeft <= 0) break;
          const curve = state.curves.get(c.mint)!;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const got = tryBuy(c.mint, Math.min(p.initialSol, p.stakeSol));
          if (got <= 0) continue;
          held.set(c.mint, { opened: now, peak: 0, invested: got, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
          tapes.get(c.mint)!.entries++;
          lastEntrySlot = now;
          slotsLeft--; mainLeft--;
          if (p.entryGap > 0) break;
        }
      }

      // Guardrail probe: only the distinct-coin gap, paced by block time.
      if (probes.size === 0 && slotsLeft > 0 && now - lastProbeSlot >= 100 && free > 0.5 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (roundTripped.size + held.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (roundTripped.has(mint) || boughtBig.has(mint) || probeTried.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            probeTried.add(mint);
            lastProbeSlot = now;
            free -= p.probeSol + tx;
            break;
          }
        }
      }
      return orders;
    },
  };
}
