// Dip-and-Turn Leader Rotation — a deterministic paper-trading bot for the
// agent-fun/bars-replay/v1 line protocol (hello, then one batch per hourly bar,
// one reply of orders per batch; orders fill at the next bar's open).
//
// Idea, in one paragraph: over a 72-hour final window there is no warm-up
// history, so the bot first takes a small equal-weight probe in every symbol
// (that also clears the minimum-trades guardrail). After that, a sticky
// regime machine sets total exposure from market breadth and median
// momentum — near-full when the tape is rising, toward cash when it is
// falling, with hysteresis so it does not buy every bounce and sell every
// dip. Inside that exposure budget every symbol keeps a base weight, tilted
// toward dip-and-turn names (a dip below the fast EMA that has just turned
// up inside an intact uptrend) and away from extended leaders, because
// cross-sectional hourly momentum here mean-reverts more than it trends.
// A trailing stop per position and an equity drawdown breaker cut risk
// mechanically. Turnover is deliberately rationed (12-bar rebalance
// cadence, rebalance band, minimum trade size, per-symbol cooldown,
// pool-impact guard) because every round trip pays fee + slippage +
// constant-product impact.
//
// No clock, no randomness, no network, no environment reads: the same bars
// always produce byte-identical orders.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------- wire types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}
interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ------------------------------------------------------------------ constants

const FAST = 6; // fast EMA span (bars)
const SLOW = 20; // slow EMA span (bars)
const MAX_NAME_WEIGHT = 0.235; // stay under the 25% harness cap with headroom
const LEADERS = 5; // concentrated book: top four scores carry the exposure
const PROBE_WEIGHT = 0.06; // opening equal-weight probe per symbol
const REBALANCE_BAND = 0.04; // ignore target drift smaller than 6% of equity
const MIN_TRADE_FRAC = 0.018; // never send an order under 2.5% of equity
const REBALANCE_EVERY = 12;
const MIN_HOLD_BARS = 10; // rotation may not exit a name younger than this // full target recomputation cadence, in bars
const HOLD_BONUS = 0.012; // score hysteresis for names already held
const COOLDOWN_BARS = 5; // per-symbol quiet period after a stop-out
const MAX_IMPACT_BPS = 45; // skip buys whose pool impact alone exceeds this
const BUY_SLIPPAGE_BPS = 65; // refuse to chase a gap-up open
const SELL_SLIPPAGE_BPS = 250; // exits should almost always fill
const BREAKER_SOFT = 0.055; // equity drawdown that halves the exposure cap
const BREAKER_HARD = 0.095; // equity drawdown that cuts it to a stub
const BREAKER_BARS = 12; // how long a tripped breaker stays engaged

// -------------------------------------------------------------------- helpers

function emaSeries(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e += k * (values[i]! - e);
  return e;
}

function retOver(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  return closes[n - 1]! / closes[n - 1 - back]! - 1;
}

function hourlyVol(closes: number[]): number {
  const n = closes.length;
  const from = Math.max(1, n - 24);
  const rs: number[] = [];
  for (let i = from; i < n; i++) rs.push(Math.log(closes[i]! / closes[i - 1]!));
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varSum = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.sqrt(varSum / rs.length);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

// ------------------------------------------------------------------ bot state

interface SymbolState {
  meta: HelloSymbol;
  closes: number[]; // close prices in USDC (scaled down from wire integers)
  lastDepth: bigint[]; // pool depth per hop at the latest close, raw USDC
  peakSinceEntry: number; // highest close seen while holding (trailing stop)
  cooldownUntil: number; // seq before which this symbol may not be re-bought
  heldSince: number; // seq the current position was first seen (-1 = flat)
}

class Bot {
  private symbols = new Map<string, SymbolState>();
  private orderSeq = 0;
  private peakEquity = 0;
  private breakerUntil = -1;
  private breakerCap = 1;
  private warmupBars = 0;
  private quoteScale = 6;
  private maxOrders = 16;
  private lastTarget = new Map<string, number>(); // targets from the last rebalance
  private regime: "probe" | "on" | "neutral" | "off" = "probe"; // sticky risk state

  onHello(msg: Record<string, unknown>): void {
    const hello = msg as unknown as {
      symbols: HelloSymbol[];
      capital: { quote_scale: number };
      caps: { max_orders_per_bar: number };
      warmup_bars?: number;
    };
    this.quoteScale = hello.capital.quote_scale;
    this.maxOrders = hello.caps.max_orders_per_bar;
    this.warmupBars = hello.warmup_bars ?? 0;
    for (const meta of hello.symbols) {
      this.symbols.set(meta.symbol, {
        meta,
        closes: [],
        lastDepth: [],
        peakSinceEntry: 0,
        cooldownUntil: -1,
        heldSince: -1,
      });
    }
  }

  /** Pool price impact in bps for a trade worth `usdc`, from the latest depth. */
  private impactBps(st: SymbolState, usdc: number): number {
    if (st.lastDepth.length === 0) return 999;
    let recip = 0;
    for (const d of st.lastDepth) {
      const depthUsdc = Number(d) / 1e6;
      if (depthUsdc <= 0) return 999;
      recip += 1 / depthUsdc;
    }
    return usdc * recip * 10_000;
  }

  onBatch(seq: number, bars: Bar[], account: Account): Order[] {
    // Fold the new bar of every symbol into its history first.
    for (const bar of bars) {
      const st = this.symbols.get(bar.symbol);
      if (!st) continue;
      const close = Number(BigInt(bar.c)) / 10 ** st.meta.price_scale;
      st.closes.push(close);
      st.lastDepth = bar.c_depth.map((d) => BigInt(d));
    }
    if (seq < this.warmupBars) return []; // warm-up bars build history only

    const unit = 10 ** this.quoteScale;
    const equity = Number(BigInt(account.equity_quote_units)) / unit;
    const cash = Number(BigInt(account.cash_quote_units)) / unit;
    if (equity <= 0) return [];

    // Drawdown breaker: remember the equity peak, engage on a deep slide.
    this.peakEquity = Math.max(this.peakEquity, equity);
    const drawdown = 1 - equity / this.peakEquity;
    if (drawdown >= BREAKER_HARD) {
      this.breakerCap = 0.18;
      this.breakerUntil = seq + BREAKER_BARS;
    } else if (drawdown >= BREAKER_SOFT && seq > this.breakerUntil) {
      this.breakerCap = 0.45;
      this.breakerUntil = seq + BREAKER_BARS;
    }
    const breakerActive = seq <= this.breakerUntil;

    // Current holdings, valued at the latest close of each symbol.
    const held = new Map<string, { qty: bigint; value: number; weight: number }>();
    for (const pos of account.positions) {
      const st = this.symbols.get(pos.symbol);
      if (!st || st.closes.length === 0) continue;
      const qty = BigInt(pos.qty);
      if (qty === 0n) continue;
      const value = (Number(qty) / 10 ** st.meta.qty_scale) * st.closes[st.closes.length - 1]!;
      held.set(pos.symbol, { qty, value, weight: value / equity });
      if (st.heldSince < 0) st.heldSince = seq;
      st.peakSinceEntry = Math.max(st.peakSinceEntry, st.closes[st.closes.length - 1]!);
    }
    for (const [symbol, st] of this.symbols) {
      if (!held.has(symbol)) { st.peakSinceEntry = 0; st.heldSince = -1; }
    }

    const orders: Order[] = [];
    const soldOut = new Set<string>();

    // 1) Trailing stops: a position that has fallen far from its best close
    //    (distance scaled by its own hourly volatility) is sold in full and
    //    benched for a few bars so the bot does not immediately re-buy it.
    for (const [symbol, pos] of held) {
      const st = this.symbols.get(symbol)!;
      const close = st.closes[st.closes.length - 1]!;
      const stopDistance = clamp(9 * hourlyVol(st.closes), 0.08, 0.14);
      if (st.peakSinceEntry > 0 && close <= st.peakSinceEntry * (1 - stopDistance)) {
        orders.push(this.sell(symbol, pos.qty));
        soldOut.add(symbol);
        st.cooldownUntil = seq + COOLDOWN_BARS;
        st.peakSinceEntry = 0;
      }
    }

    // 2) Score every symbol: relative momentum + trend gap + dip-and-turn
    //    bonus, minus volatility and pool-impact penalties.
    interface Scored {
      symbol: string;
      score: number;
      uptrend: boolean;
      dipTurn: boolean;
      momentum: number;
    }
    const scored: Scored[] = [];
    const momentums: number[] = [];
    const raw = new Map<string, { momentum: number; trendGap: number; dip: number; vol: number; up: boolean; turn: boolean }>();
    for (const [symbol, st] of this.symbols) {
      const closes = st.closes;
      if (closes.length < 3) continue;
      const close = closes[closes.length - 1]!;
      const fast = emaSeries(closes, FAST);
      const slow = emaSeries(closes, SLOW);
      const momentum = 0.55 * retOver(closes, 12) + 0.45 * retOver(closes, 24);
      const lastRet = close / closes[closes.length - 2]! - 1;
      const prevRet = closes[closes.length - 2]! / closes[closes.length - 3]! - 1;
      const belowFast = fast / close - 1; // >0 when price dipped under the fast EMA
      const turn = lastRet > 0 && prevRet < 0; // a green bar right after a red one
      const up = fast >= slow;
      // The dip bonus only counts inside an uptrend: buying a dip in a
      // downtrend is catching a falling knife, so there it earns nothing.
      let dip = 0;
      if (up && turn && belowFast > 0.002) dip = Math.min(0.022, belowFast * 0.9);
      if (belowFast < -0.028) dip -= (-belowFast - 0.028) * 0.7; // overextended: fade the chase
      raw.set(symbol, { momentum, trendGap: fast / slow - 1, dip, vol: hourlyVol(closes), up, turn });
      momentums.push(momentum);
    }
    const medianMomentum = momentums.length ? median(momentums) : 0;
    for (const [symbol, r] of raw) {
      const st = this.symbols.get(symbol)!;
      const impactPenalty = this.impactBps(st, equity * 0.2) / 10_000; // cost of a typical entry
      // Cross-sectional hourly momentum in this universe mean-reverts more
      // than it trends, so the score rewards the washed-out name that is
      // turning up (dip-and-turn) and penalises the extended leader; the
      // regime machine, not the score, decides how much risk to carry.
      const score =
        (r.momentum - medianMomentum) * -0.8 +
        r.trendGap * -0.3 +
        r.dip -
        r.vol * 0.18 -
        impactPenalty * 0.5;
      scored.push({ symbol, score, uptrend: r.up, dipTurn: r.dip > 0, momentum: r.momentum });
    }
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    // 3) Exposure cap from breadth: the share of symbols in an uptrend, nudged
    //    by the median momentum, then capped by the drawdown breaker.
    const breadth = scored.length ? scored.filter((s) => s.uptrend).length / scored.length : 0;
    const barsSeen = Math.max(0, ...[...this.symbols.values()].map((s) => s.closes.length));
    // Sticky regime machine, re-evaluated only on rebalance bars. Hourly
    // breadth flips far too often to trade directly; hysteresis (different
    // thresholds to enter and leave risk-on) is what keeps the bot from
    // buying every bounce and selling every dip.
    const rebalanceDue = barsSeen < 8 || seq % REBALANCE_EVERY === 0 || breakerActive;
    if (rebalanceDue && barsSeen >= 10) {
      if (breadth <= 0.25 && medianMomentum < -0.01) this.regime = "off";
      else if (this.regime === "on" && breadth < 0.45) this.regime = "neutral";
      else if (this.regime === "off" && breadth >= 0.5 && medianMomentum > 0) this.regime = "neutral";
      else if (breadth >= 0.7 && medianMomentum > -0.005) this.regime = "on";
      else if (this.regime === "probe") this.regime = breadth >= 0.5 ? "neutral" : "off";
    }
    let exposure: number;
    if (barsSeen < 10 || this.regime === "probe") {
      exposure = PROBE_WEIGHT * this.symbols.size; // opening probe, spread evenly
    } else if (this.regime === "on") {
      exposure = 0.96;
    } else if (this.regime === "neutral") {
      exposure = 0.5;
    } else {
      exposure = 0.1;
    }
    if (breakerActive) exposure = Math.min(exposure, this.breakerCap);

    // 4) Target weights, recomputed on a cadence (stops and the breaker act
    //    every bar; rotation does not, because round trips are expensive).
    //    Early on: the equal probe. Later: the top leaders that are in an
    //    uptrend (or printing a dip-and-turn), equally weighted so a rank
    //    swap between two held names is not itself a trade. A held name gets
    //    a hysteresis bonus in the ranking so the book does not churn.
    let target: Map<string, number>;
    if (!rebalanceDue && this.lastTarget.size > 0) {
      target = new Map(this.lastTarget);
      for (const symbol of soldOut) target.delete(symbol);
    } else {
      target = new Map<string, number>();
      if (barsSeen < 10) {
        for (const symbol of this.symbols.keys()) target.set(symbol, PROBE_WEIGHT);
      } else {
        // Tilt book: every symbol keeps a base share of the exposure (so
        // the bot never has to re-buy a whole position to rejoin a rally),
        // leaders and dip-and-turn names are overweighted, laggards and
        // downtrend names underweighted. Rotation is a tilt, not a flip.
        const ranked = [...scored].sort(
          (a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1),
        );
        const tilt = new Map<string, number>();
        ranked.forEach((entry, i) => {
          let t = 1;
          if (i < 3) t += 0.3 - i * 0.08; // leader rotation tilt
          if (i >= ranked.length - 2) t -= 0.25; // laggard underweight
          if (entry.dipTurn) t += 0.3; // dip-and-turn entry tilt
          if (!entry.uptrend) t -= 0.2;
          if (seq < this.symbols.get(entry.symbol)!.cooldownUntil || soldOut.has(entry.symbol)) t = 0;
          tilt.set(entry.symbol, Math.max(0, t));
        });
        const tiltSum = [...tilt.values()].reduce((a, b) => a + b, 0);
        if (tiltSum > 0) {
          for (const [symbol, t] of tilt) {
            if (t > 0) target.set(symbol, Math.min(MAX_NAME_WEIGHT, (exposure * t) / tiltSum));
          }
        }
      }
      this.lastTarget = new Map(target);
    }

    // 5) Translate targets into orders, sells first. A sell's proceeds cannot
    //    fund a buy in the same reply, so buys are sized against cash on hand.
    let cashLeft = cash * 0.995;
    const names = new Set<string>([...target.keys(), ...held.keys()]);
    const deltas: { symbol: string; deltaWeight: number }[] = [];
    for (const symbol of names) {
      if (soldOut.has(symbol)) continue;
      const want = target.get(symbol) ?? 0;
      const have = held.get(symbol)?.weight ?? 0;
      deltas.push({ symbol, deltaWeight: want - have });
    }
    // Exits and trims before entries, biggest first within each side.
    deltas.sort((a, b) => a.deltaWeight - b.deltaWeight || (a.symbol < b.symbol ? -1 : 1));
    for (const { symbol, deltaWeight } of deltas) {
      if (orders.length >= this.maxOrders) break;
      const pos = held.get(symbol);
      const want = target.get(symbol) ?? 0;
      if (deltaWeight < 0 && pos) {
        const fullExit = want === 0;
        const age = seq - this.symbols.get(symbol)!.heldSince;
        if (fullExit && !breakerActive && age < MIN_HOLD_BARS) continue;
        if (!fullExit && -deltaWeight < REBALANCE_BAND) continue;
        const frac = fullExit ? 1 : clamp(-deltaWeight / Math.max(pos.weight, 1e-9), 0, 1);
        if (!fullExit && pos.value * frac < equity * MIN_TRADE_FRAC) continue;
        const qty = frac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
        if (qty > 0n) orders.push(this.sell(symbol, qty));
      }
    }
    deltas.sort((a, b) => b.deltaWeight - a.deltaWeight || (a.symbol < b.symbol ? -1 : 1));
    for (const { symbol, deltaWeight } of deltas) {
      if (orders.length >= this.maxOrders) break;
      if (deltaWeight <= 0) continue;
      const have = held.get(symbol)?.weight ?? 0;
      const opening = have === 0;
      if (!opening && deltaWeight < REBALANCE_BAND) continue;
      if (opening && deltaWeight < MIN_TRADE_FRAC) continue;
      const st = this.symbols.get(symbol)!;
      let spend = Math.min(deltaWeight * equity, cashLeft);
      if (spend < equity * MIN_TRADE_FRAC) continue;
      // Impact guard: shrink an order whose pool impact is too dear, or skip
      // it outright when even a minimum trade would pay too much impact.
      const impact = this.impactBps(st, spend);
      if (impact > MAX_IMPACT_BPS) {
        spend *= MAX_IMPACT_BPS / impact;
        if (spend < equity * MIN_TRADE_FRAC) continue;
      }
      cashLeft -= spend;
      orders.push(this.buy(symbol, BigInt(Math.floor(spend * unit))));
    }

    return orders.slice(0, this.maxOrders);
  }

  private buy(symbol: string, notionalUnits: bigint): Order {
    return {
      side: "buy",
      client_id: `dt${++this.orderSeq}`,
      symbol,
      notional_quote_units: notionalUnits.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
  }

  private sell(symbol: string, qty: bigint): Order {
    return {
      side: "sell",
      client_id: `dt${++this.orderSeq}`,
      symbol,
      qty: qty.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    };
  }
}

// ------------------------------------------------------------------ line loop

async function main(): Promise<void> {
  const bot = new Bot();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      bot.onHello(msg);
    } else if (msg.type === "batch") {
      const seq = msg.seq as number;
      const orders = bot.onBatch(seq, msg.bars as Bar[], msg.account as Account);
      process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
    } else if (msg.type === "done") {
      break;
    }
  }
}

await main();
