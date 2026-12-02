// Slow-trend stocks bot for make.fun's stocks-race-24h-20261202-0400.
//
// Idea: one-minute moves in these xStock pools are mostly noise (a few bps),
// while a full round trip costs about 42 bps in fees, slippage and impact.
// So this bot only trades multi-hour trends and holds them for hours:
//   - Entry: the close is above its 90-bar EMA, the 60-bar EMA is above the
//     90-bar EMA, and the trailing 240-bar return is above +55 bps, all held
//     for 3 consecutive bars. It buys 33% of equity.
//   - Pyramid: once per position, if the 240-bar return strengthens past
//     +115 bps, it adds half the position's value (never above 50% of equity).
//   - Take profit: once per position, at +200 bps unrealised it sells half.
//   - Exit: the whole position goes on a -120 bps stop from cost, or when
//     the close falls below the 90-bar EMA, or the 240-bar return falls
//     below -55 bps (either held 3 bars).
//   - Re-entry: after an exit the trend has already failed once on that
//     symbol, so getting back in needs stronger momentum (+75 bps, not
//     +55). Weak re-entries into fading trends were the dev window's
//     losing trades; the stricter bar keeps the good ones and skips them.
// No clock, no randomness, no environment: every decision is a pure function
// of the bars and the account, so two runs agree byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const FAST_PERIOD = 60;
const SLOW_PERIOD = 90;
const MOMENTUM_BARS = 240;
const ENTRY_MOMENTUM_BPS = 55;
const REENTRY_MOMENTUM_BPS = 75; // stronger confirmation to re-enter after an exit
const ADD_MOMENTUM_BPS = 115;
const STOP_BPS = 120;
const TAKE_PROFIT_BPS = 200;
const CONFIRM_BARS = 3;
const POSITION_BPS = 3300; // 33% of equity per new position
const MAX_SLIPPAGE_BPS = 200;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units (10^-6 USDC)

interface Asset {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  upRun: number;
  dnRun: number;
  added: boolean;
  tpDone: boolean;
  exited: boolean; // true once this symbol has had a full exit
}

const assets = new Map<string, Asset>();
for (const s of SYMBOLS) {
  assets.set(s, {
    closes: [],
    emaFast: null,
    emaSlow: null,
    upRun: 0,
    dnRun: 0,
    added: false,
    tpDone: false,
    exited: false,
  });
}

function emaUpdate(prev: number | null, close: number, period: number): number {
  if (prev === null) return close;
  const k = 2 / (period + 1);
  return close * k + prev * (1 - k);
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    // Fold this batch's closes into each asset's history. A symbol missing
    // from this minute's batch carries its last close forward, so every
    // asset's series stays aligned by bar.
    for (const symbol of SYMBOLS) {
      const a = assets.get(symbol)!;
      const bar = state.latest.get(symbol);
      const scale = state.symbols.get(symbol)?.price_scale ?? 7;
      let close: number;
      if (bar !== undefined) {
        close = Number(bar.c) / 10 ** scale;
      } else if (a.closes.length > 0) {
        close = a.closes[a.closes.length - 1];
      } else {
        continue;
      }
      a.closes.push(close);
      a.emaFast = emaUpdate(a.emaFast, close, FAST_PERIOD);
      a.emaSlow = emaUpdate(a.emaSlow, close, SLOW_PERIOD);
    }

    // Warm-up bars build history only; no order placed on one may fill.
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    for (const symbol of SYMBOLS) {
      const a = assets.get(symbol)!;
      const n = a.closes.length;
      if (n === 0 || a.emaFast === null || a.emaSlow === null) continue;
      const close = a.closes[n - 1];
      const mom =
        n > MOMENTUM_BARS ? (close / a.closes[n - 1 - MOMENTUM_BARS] - 1) * 10000 : 0;
      // After an exit, demand stronger momentum before re-entering.
      const entryMom = a.exited ? REENTRY_MOMENTUM_BPS : ENTRY_MOMENTUM_BPS;
      const up =
        close > a.emaSlow && a.emaFast > a.emaSlow && mom > entryMom;
      const dn = close < a.emaSlow || mom < -ENTRY_MOMENTUM_BPS;
      a.upRun = up ? a.upRun + 1 : 0;
      a.dnRun = dn ? a.dnRun + 1 : 0;

      const held = state.positions.get(symbol);
      const qty = held?.qty ?? 0n;
      if (qty <= 0n) {
        // Flat: enter on a confirmed uptrend.
        if (a.upRun >= CONFIRM_BARS) {
          let spend = (state.equity * BigInt(POSITION_BPS)) / 10000n;
          if (spend > state.cash) spend = state.cash;
          const room = state.weightRoom(symbol);
          if (spend > room) spend = room;
          if (spend >= MIN_NOTIONAL) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: spend,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            a.upRun = 0;
            a.added = false;
            a.tpDone = false;
          }
        }
      } else {
        const value = state.value(symbol, qty);
        const cost = held!.cost;
        const pnlBps = cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;
        if (!a.tpDone && pnlBps >= TAKE_PROFIT_BPS) {
          // Bank half of a strong winner.
          const halfQty = qty / 2n;
          if (halfQty > 0n && state.value(symbol, halfQty) >= MIN_NOTIONAL) {
            orders.push({
              side: 'sell',
              symbol,
              qty: halfQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            a.tpDone = true;
          }
        } else if (!a.added && mom > ADD_MOMENTUM_BPS && value < state.equity / 2n) {
          // Trend strengthening: add half the position's value.
          let add = value / 2n;
          if (add > state.cash) add = state.cash;
          const room = state.weightRoom(symbol);
          if (add > room) add = room;
          if (add >= MIN_NOTIONAL) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: add,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            a.added = true;
          }
        } else if (pnlBps < -STOP_BPS || a.dnRun >= CONFIRM_BARS) {
          // Stop out, or the trend has turned.
          orders.push({
            side: 'sell',
            symbol,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          a.dnRun = 0;
          a.exited = true;
        }
      }
    }
    return orders;
  },
});
