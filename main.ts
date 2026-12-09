// Pump.fun 6H Paper Sprint bot — agent-fun/replay/v2, written from scratch.
// Wire: harness sends hello, then batch lines (seq, slot, events, marks, fills,
// account); we answer every batch with one reply line carrying our orders.
// Strategy: selective momentum entries on bonding curves that already show real
// demand, small size, hard stop-loss, take-profit + trailing exit, time stop.
// Fees are ~125 bps per side, so the bot trades rarely and only when recent
// buy flow is strong enough to plausibly clear a ~2.5% round-trip cost.
// Fully deterministic: decisions depend only on hello/batch contents and slot
// numbers — no clock, no randomness, no environment reads.

const SOL = 1_000_000_000;
const FEE_BPS = 125; // protocol 95 + creator 30, per side

interface CurveInfo {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  vQuote: number; // lamports, as float (ratios only)
  vToken: number;
  realQuote: number; // lamports
  realToken: number;
  complete: boolean;
  trades: number;
  // recent flow, pruned to a rolling window
  flow: { slot: number; buy: number; sell: number; user: string }[];
  // price snapshots for momentum lookbacks: [slot, price]
  snaps: [number, number][];
}

interface HoldingInfo {
  tokens: bigint;
  cost: bigint; // lamports incl. fees
  entrySlot: number;
  peakPnl: number; // best estimated pnl ratio seen
}

const curves = new Map<string, CurveInfo>();
const holdings = new Map<string, HoldingInfo>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const everBought = new Set<string>();
let cash = 0n;
let maxPositions = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let firstSlot = -1;
let orderSeq = 0;
let lastEntrySlot = -1000;

function price(c: CurveInfo): number {
  return c.vToken > 0 ? c.vQuote / c.vToken : 0;
}

function getCurve(mint: string, slot: number): CurveInfo {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, firstSeenSlot: slot, lastTradeSlot: slot,
      vQuote: 0, vToken: 0, realQuote: 0, realToken: 0,
      complete: false, trades: 0, flow: [], snaps: [],
    };
    curves.set(mint, c);
  }
  return c;
}

function snap(c: CurveInfo, slot: number): void {
  const p = price(c);
  if (p <= 0) return;
  const last = c.snaps[c.snaps.length - 1];
  if (!last || slot - last[0] >= 10) {
    c.snaps.push([slot, p]);
    if (c.snaps.length > 80) c.snaps.splice(0, c.snaps.length - 80);
  }
}

// Price change vs the snapshot closest to `lookback` slots ago; null if the
// curve has not been observed that long.
function momentum(c: CurveInfo, slot: number, lookback: number): number | null {
  const target = slot - lookback;
  let best: [number, number] | null = null;
  for (const s of c.snaps) {
    if (s[0] <= target + 15) best = s;
    else break;
  }
  if (!best || best[0] > target + 15 || slot - best[0] < lookback * 0.55) return null;
  const now = price(c);
  return best[1] > 0 ? now / best[1] - 1 : null;
}

interface FlowStats { buySol: number; sellSol: number; buys: number; sells: number; buyers: number }

function flowStats(c: CurveInfo, slot: number, window: number): FlowStats {
  let buy = 0, sell = 0, buys = 0, sells = 0;
  const buyers = new Set<string>();
  for (const f of c.flow) {
    if (slot - f.slot > window) continue;
    if (f.buy > 0) { buy += f.buy; buys++; buyers.add(f.user); }
    if (f.sell > 0) { sell += f.sell; sells++; }
  }
  return { buySol: buy / SOL, sellSol: sell / SOL, buys, sells, buyers: buyers.size };
}

// Estimated lamports received selling the whole holding into the curve now,
// after the per-side fee. Constant-product against virtual reserves.
function estProceeds(c: CurveInfo, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vToken <= 0) return 0;
  const gross = (t * c.vQuote) / (c.vToken + t);
  return gross * (1 - FEE_BPS / 10_000);
}

function applyEvent(e: any, slot: number): void {
  if (e.event === 'CreateEvent') {
    const c = getCurve(e.mint, slot);
    c.createdSlot = e.slot;
    c.vToken = Number(BigInt(e.virtual_token_reserves));
    c.vQuote = Number(BigInt(e.virtual_quote_reserves));
    c.realToken = Number(BigInt(e.real_token_reserves));
    c.realQuote = 0;
    snap(c, slot);
  } else if (e.event === 'TradeEvent') {
    const c = getCurve(e.mint, slot);
    c.vToken = Number(BigInt(e.virtual_token_reserves));
    c.vQuote = Number(BigInt(e.virtual_quote_reserves));
    c.realToken = Number(BigInt(e.real_token_reserves));
    c.realQuote = Number(BigInt(e.real_quote_reserves));
    c.lastTradeSlot = slot;
    c.trades++;
    const amt = Number(BigInt(e.quote_amount || e.sol_amount || '0'));
    c.flow.push(e.is_buy
      ? { slot, buy: amt, sell: 0, user: e.user }
      : { slot, buy: 0, sell: amt, user: e.user });
    if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
    snap(c, slot);
  } else if (e.event === 'CompleteEvent') {
    getCurve(e.mint, slot).complete = true;
  }
}

function applyBatch(batch: any): void {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') pendingBuy.delete(f.client_id);
    else pendingSell.delete(f.client_id);
    if (f.status === 'filled' && f.side === 'buy') {
      everBought.add(f.mint);
      const prev = holdings.get(f.mint);
      holdings.set(f.mint, {
        tokens: (prev?.tokens ?? 0n) + BigInt(f.token_amount),
        cost: (prev?.cost ?? 0n) + BigInt(f.quote_lamports),
        entrySlot: prev?.entrySlot ?? slot,
        peakPnl: prev?.peakPnl ?? -1,
      });
    }
    if (f.status === 'filled' && f.side === 'sell') {
      const prev = holdings.get(f.mint);
      if (prev) {
        const left = prev.tokens - BigInt(f.token_amount);
        if (left <= 0n) holdings.delete(f.mint);
        else holdings.set(f.mint, { ...prev, tokens: left });
      }
    }
  }
  cash = BigInt(batch.account?.cash_lamports ?? '0');
  // Account positions are the ground truth for token balances.
  const seen = new Set<string>();
  for (const p of batch.account?.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const prev = holdings.get(p.mint);
    holdings.set(p.mint, {
      tokens,
      cost: BigInt(p.cost_lamports),
      entrySlot: prev?.entrySlot ?? slot,
      peakPnl: prev?.peakPnl ?? -1,
    });
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) holdings.delete(mint);
  }
  for (const m of batch.marks ?? []) {
    const c = getCurve(m.mint, slot);
    c.vToken = Number(BigInt(m.virtual_token_reserves));
    c.vQuote = Number(BigInt(m.virtual_quote_reserves));
    c.realToken = Number(BigInt(m.real_token_reserves));
    c.realQuote = Number(BigInt(m.real_quote_reserves));
    snap(c, slot);
  }
  for (const e of batch.events ?? []) applyEvent(e, slot);
  // Prune dead curves we do not hold so memory stays bounded over 6 hours.
  if (slot % 500 === 0) {
    for (const [mint, c] of curves) {
      if (!holdings.has(mint) && slot - c.lastTradeSlot > 4000) curves.delete(mint);
    }
  }
}

interface Order { side: string; client_id: string; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number }

function decide(slot: number): Order[] {
  const orders: Order[] = [];
  const elapsed = slot - firstSlot;

  // ---- exits first: protect capital before looking for new entries ----
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrdersPerBatch) break;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    if ([...pendingSell].some((id) => id.startsWith(`s-${mint.slice(0, 8)}`))) continue;
    const cost = Number(h.cost);
    if (cost <= 0) continue;
    const pnl = estProceeds(c, h.tokens) / cost - 1;
    if (pnl > h.peakPnl) h.peakPnl = pnl;
    const held = slot - h.entrySlot;
    const flow = flowStats(c, slot, 150);
    let exit = false;
    let slip = 1200;
    if (pnl <= -0.10) { exit = true; slip = 2500; }              // hard stop-loss
    else if (pnl >= 0.25) exit = true;                            // take-profit
    else if (h.peakPnl >= 0.12 && pnl <= h.peakPnl - 0.08) exit = true; // trailing
    else if (held > 2400) exit = true;                             // absolute time stop
    else if (held > 900 && pnl < 0.08) exit = true;               // dead-money time stop
    else if (slot - c.lastTradeSlot > 400 && held > 200) exit = true; // stale curve
    else if (held > 120 && flow.sellSol > 2 * flow.buySol && flow.sellSol > 0.3 && pnl < 0.05) exit = true;
    // Failed follow-through: after ~450 slots, stalled price plus vanished
    // net buying means the entry thesis is dead; leave before the time stop.
    else if (held > 450 && pnl < 0.03 && flow.buySol <= flow.sellSol) exit = true;
    if (exit) {
      const id = `s-${mint.slice(0, 8)}-${++orderSeq}`;
      pendingSell.add(id);
      orders.push({ side: 'sell', client_id: id, mint, token_amount: h.tokens.toString(), max_slippage_bps: slip });
    }
  }

  // ---- entries: only with a free slot, fresh demand, sane momentum ----
  const committed = holdings.size + pendingBuy.size;
  if (committed >= maxPositions || orders.length >= maxOrdersPerBatch) return orders;
  if (slot - lastEntrySlot < 200) return orders; // pace entries, avoid correlated buys
  // Loosen gradually if we are behind the 20-coin round-trip guardrail pace.
  const behind = everBought.size < 20 && elapsed > 18_000;
  const veryBehind = everBought.size < 20 && elapsed > 36_000;

  interface Cand { c: CurveInfo; score: number; size: number }
  const cands: Cand[] = [];
  for (const c of curves.values()) {
    if (c.complete || everBought.has(c.mint) || holdings.has(c.mint)) continue;
    if ([...pendingBuy].some((id) => id.startsWith(`b-${c.mint.slice(0, 8)}`))) continue;
    const realSol = c.realQuote / SOL;
    if (realSol < (veryBehind ? 2.0 : 4.0) || realSol > 35) continue;
    const age = slot - (c.createdSlot ?? c.firstSeenSlot);
    if (age < 30 || age > 24_000) continue;
    if (c.trades < (veryBehind ? 10 : 30)) continue;
    if (slot - c.lastTradeSlot > 25) continue;
    const flow = flowStats(c, slot, 150);
    const minBuy = veryBehind ? 0.5 : behind ? 0.9 : 1.5;
    if (flow.buySol < minBuy) continue;
    if (flow.buySol < (veryBehind ? 1.8 : 3.0) * Math.max(flow.sellSol, 0.01)) continue;
    if (flow.buys < (veryBehind ? 5 : 10) || flow.buyers < (veryBehind ? 4 : 8)) continue;
    const m100 = momentum(c, slot, 100);
    const m300 = momentum(c, slot, 300);
    if (m100 === null || m100 < (veryBehind ? 0.0 : 0.02) || m100 > 0.20) continue;
    if (m300 !== null && m300 < -0.12) continue;
    // Size: 0.05–0.15 SOL, never above 90% of the 1%-of-real-reserve cap.
    const cap = (c.realQuote * maxOrderBps) / 10_000;
    const size = Math.min(0.10 * SOL, 0.9 * cap, Number(cash) * 0.04);
    if (size < 0.03 * SOL) continue;
    const score = Math.log1p(flow.buySol) + 2.2 * Math.min(m100, 0.4)
      + 0.12 * Math.min(flow.buyers, 12) - 0.5 * Math.min(flow.sellSol, 1);
    cands.push({ c, score, size });
  }
  cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  const take = Math.min(cands.length, maxPositions - committed, 2, maxOrdersPerBatch - orders.length);
  for (let i = 0; i < take; i++) {
    const { c, size } = cands[i];
    const lamports = BigInt(Math.floor(size));
    if (lamports <= 0n || lamports > cash) continue;
    const id = `b-${c.mint.slice(0, 8)}-${++orderSeq}`;
    pendingBuy.add(id);
    cash -= lamports;
    lastEntrySlot = slot;
    orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: lamports.toString(), max_slippage_bps: 700 });
  }
  return orders;
}

// ---- wire loop: one JSON line in, at most one reply line out per batch ----
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf('\n');
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf('\n');
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === 'hello') {
      cash = BigInt(msg.capital?.lamports ?? '0');
      maxPositions = msg.caps?.max_open_positions ?? 5;
      maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? 100;
      maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? 16;
    } else if (msg.type === 'batch') {
      applyBatch(msg);
      const orders = decide(msg.slot);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
