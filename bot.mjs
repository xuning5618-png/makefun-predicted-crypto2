// aurora-tide-quant — a low-frequency paper-trading bot for predicted.gg,
// written for the make.fun predicted-crypto-race-01 bounty.
//
// One run = one decision round. An external scheduler (cron) invokes this
// file every ~15 minutes; the bot itself never loops, so a crash can never
// turn into a runaway order storm. Scoring for the bounty is MPPM, which
// punishes volatility, so the whole design is deliberately boring:
//
//   * only BTC and ETH, only long, fixed $500 clips;
//   * a blended signal: short-horizon momentum confirms direction while a
//     mean-reversion term refuses to chase prices stretched above their
//     moving average (buy strength, but only on a shallow dip);
//   * a volatility brake: if the recent drift is violent either way, sit
//     the round out instead of chasing;
//   * a per-symbol position cap so exposure (and MPPM volatility) stays
//     bounded no matter how many dip signals fire;
//   * hard stop-loss and a modest take-profit per position;
//   * a minimum spacing between buys so turnover stays low, while still
//     producing a healthy count of tagged fills inside a 24h race;
//   * everything is flattened 30 minutes before the bounty deadline.
//
// Every order carries client_order_id "mf1.<commit8>.<n>" where commit8
// comes from the COMMIT8 environment variable and n is a counter persisted
// in state.json, so at least 80% of orders are attributable to this commit.
//
// Environment:
//   PREDICTED_KEY_FILE  path to JSON holding the agent API key
//                       (default: ../agent-secret.json next to this repo)
//   COMMIT8             first 8 chars of the submitted commit SHA
//   DRY_RUN=1           print intended orders, send nothing
//   PREDICTED_API       API base (default https://api.predicted.gg)
//   DEADLINE_ISO        bounty deadline (default 2026-12-23T20:00+08:00)
//   NOTIONAL_USD        USD clip size per buy (default 500)
//   SYMBOLS             comma list, default "BTC,ETH"
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const API = process.env.PREDICTED_API || 'https://api.predicted.gg';
const DRY_RUN = process.env.DRY_RUN === '1';
const COMMIT8 = (process.env.COMMIT8 || 'dryrun00').slice(0, 8);
const DEADLINE = Date.parse(process.env.DEADLINE_ISO || '2026-12-23T20:00:00+08:00');
const NOTIONAL = Number(process.env.NOTIONAL_USD || 500);
const SYMBOLS = (process.env.SYMBOLS || 'BTC,ETH').split(',').map((s) => s.trim()).filter(Boolean);
const STATE_PATH = join(HERE, 'state.json');
const UA = 'Mozilla/5.0 (aurora-tide-quant)';

const TUNING = {
  historyKeep: 96,          // price samples retained per symbol (~24h at 15m)
  smaWindow: 12,            // moving-average length in samples
  dipBand: 0.004,           // buy zone: at/below SMA * (1 + dipBand)
  momentumFloor: -0.002,    // recent drift must not be worse than -0.2%
  volatilityBrake: 0.015,   // |recent drift| above 1.5% = too violent to chase
  maxPositionUsd: 2000,     // per-symbol exposure cap
  stopLoss: 0.03,           // exit if down 3% from entry
  takeProfit: 0.015,        // exit if up 1.5% from entry
  minBuySpacingMs: 30 * 60 * 1000,
  flattenBeforeMs: 30 * 60 * 1000,
};

function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      return { n: 0, history: {}, entries: {}, lastBuyAt: {}, ...s };
    } catch { /* fall through to a fresh state */ }
  }
  return { n: 0, history: {}, entries: {}, lastBuyAt: {} };
}

function saveState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
}

function loadKey() {
  const path = process.env.PREDICTED_KEY_FILE || join(HERE, '..', 'agent-secret.json');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof raw === 'string') return raw;
  for (const field of ['api_key', 'key', 'token', 'agent_key', 'secret', 'bearer']) {
    if (typeof raw[field] === 'string' && raw[field].length >= 8) return raw[field];
  }
  const any = Object.values(raw).find((v) => typeof v === 'string' && v.length >= 16);
  if (!any) throw new Error('no API key string found in key file');
  return any;
}

async function apiJson(path, key, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${key}`,
      'User-Agent': UA,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return body;
}

// Public spot price: Coinbase first, Binance as fallback. Prices only gate
// decisions; the venue fills at its own price, so a public feed is enough.
async function spotPrice(symbol) {
  try {
    const r = await fetch(`https://api.coinbase.com/v2/prices/${symbol}-USD/spot`,
      { headers: { 'User-Agent': UA } });
    if (r.ok) {
      const j = await r.json();
      const p = Number(j?.data?.amount);
      if (p > 0) return p;
    }
  } catch { /* try fallback */ }
  const r = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}USDT`,
    { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`no public price for ${symbol} (binance ${r.status})`);
  const j = await r.json();
  const p = Number(j.price);
  if (!(p > 0)) throw new Error(`bad public price for ${symbol}`);
  return p;
}

function sma(values, window) {
  const tail = values.slice(-window);
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

// Blend: momentum says the tape is not falling; mean reversion says the
// price is not stretched; the volatility brake says the tape is not
// violent. All three must agree before we spend a clip.
function buySignal(history, price) {
  if (history.length < 4) return { ok: true, why: 'seeding: not enough history, starter clip' };
  const avg = sma(history, TUNING.smaWindow);
  const stretch = price / avg - 1;
  const drift = price / history[Math.max(0, history.length - 4)] - 1;
  if (Math.abs(drift) > TUNING.volatilityBrake) {
    return { ok: false, why: `volatility brake, drift ${(drift * 100).toFixed(2)}%` };
  }
  if (stretch > TUNING.dipBand) return { ok: false, why: `stretched ${(stretch * 100).toFixed(2)}% above SMA` };
  if (drift < TUNING.momentumFloor) return { ok: false, why: `falling tape, drift ${(drift * 100).toFixed(2)}%` };
  return { ok: true, why: `dip entry: stretch ${(stretch * 100).toFixed(2)}%, drift ${(drift * 100).toFixed(2)}%` };
}

function qtyString(notional, price) {
  return (notional / price).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
}

async function placeOrder(state, key, symbol, side, qty, why) {
  state.n += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.n}`;
  const order = {
    client_order_id: clientOrderId,
    symbol: `${symbol}-USD`,
    asset_class: 'crypto',
    side,
    qty: String(qty),
    type: 'market',
    time_in_force: 'day',
  };
  console.log(`[order] ${side} ${order.qty} ${symbol} id=${clientOrderId} (${why})`);
  if (DRY_RUN) {
    console.log('[dry-run] not sent:', JSON.stringify(order));
    return { dry_run: true };
  }
  const res = await apiJson('/v1/orders', key, { method: 'POST', body: JSON.stringify(order) });
  console.log('[order] accepted:', JSON.stringify(res).slice(0, 300));
  return res;
}

function normalizePositions(body) {
  const list = Array.isArray(body) ? body : (body.positions || body.data || []);
  const out = {};
  for (const p of list) {
    const symbol = String(p.symbol || '').toUpperCase().replace(/[-/].*$/, '');
    const qty = Number(p.qty ?? p.quantity ?? p.amount ?? 0);
    if (symbol && qty !== 0) out[symbol] = { qty, raw: p };
  }
  return out;
}

async function main() {
  const state = loadState();
  const now = Date.now();
  const flattening = now >= DEADLINE - TUNING.flattenBeforeMs;
  console.log(`[run] ${new Date(now).toISOString()} dry_run=${DRY_RUN} flattening=${flattening} commit8=${COMMIT8}`);

  let key = null;
  let positions = {};
  if (!DRY_RUN || process.env.PREDICTED_KEY_FILE) {
    key = loadKey();
    const account = await apiJson('/v1/account', key);
    console.log('[account]', JSON.stringify(account).slice(0, 300));
    positions = normalizePositions(await apiJson('/v1/positions', key));
    console.log('[positions]', JSON.stringify(positions));
  } else {
    console.log('[dry-run] no key file configured; skipping account/positions');
  }

  for (const symbol of SYMBOLS) {
    const price = await spotPrice(symbol);
    const history = state.history[symbol] || (state.history[symbol] = []);
    const held = positions[symbol];
    const entry = state.entries[symbol];
    const heldUsd = held ? held.qty * price : 0;
    console.log(`[${symbol}] spot=${price} held=${held ? held.qty : 0} (~$${heldUsd.toFixed(0)}) entry=${entry ?? '-'}`);

    if (held && held.qty > 0) {
      const pnl = entry ? price / entry - 1 : 0;
      if (flattening) {
        await placeOrder(state, key, symbol, 'sell', held.qty, 'deadline flatten');
        delete state.entries[symbol];
      } else if (entry && pnl <= -TUNING.stopLoss) {
        await placeOrder(state, key, symbol, 'sell', held.qty, `stop-loss ${(pnl * 100).toFixed(2)}%`);
        delete state.entries[symbol];
      } else if (entry && pnl >= TUNING.takeProfit) {
        await placeOrder(state, key, symbol, 'sell', held.qty, `take-profit ${(pnl * 100).toFixed(2)}%`);
        delete state.entries[symbol];
      } else {
        // Add another clip on a fresh dip signal (spacing- and cap-gated),
        // averaging the entry; this keeps the tagged fill count healthy.
        const spaced = now - (state.lastBuyAt[symbol] || 0) >= TUNING.minBuySpacingMs;
        const signal = buySignal(history, price);
        if (heldUsd + NOTIONAL > TUNING.maxPositionUsd) {
          console.log(`[${symbol}] position cap reached (~$${heldUsd.toFixed(0)}), holding`);
        } else if (spaced && signal.ok) {
          await placeOrder(state, key, symbol, 'buy', qtyString(NOTIONAL, price), `add clip: ${signal.why}`);
          const prevQty = held.qty;
          const addQty = NOTIONAL / price;
          state.entries[symbol] = entry
            ? (entry * prevQty + price * addQty) / (prevQty + addQty)
            : price;
          state.lastBuyAt[symbol] = now;
        } else {
          console.log(`[${symbol}] holding, pnl=${(pnl * 100).toFixed(2)}%`);
        }
      }
    } else if (!flattening) {
      const spaced = now - (state.lastBuyAt[symbol] || 0) >= TUNING.minBuySpacingMs;
      const signal = buySignal(history, price);
      if (!spaced) {
        console.log(`[${symbol}] buy spacing not met, waiting`);
      } else if (!signal.ok) {
        console.log(`[${symbol}] no buy: ${signal.why}`);
      } else {
        await placeOrder(state, key, symbol, 'buy', qtyString(NOTIONAL, price), signal.why);
        state.entries[symbol] = price;
        state.lastBuyAt[symbol] = now;
      }
    }

    history.push(price);
    if (history.length > TUNING.historyKeep) history.splice(0, history.length - TUNING.historyKeep);
  }

  saveState(state);
  console.log(`[done] orders tagged so far: ${state.n}`);
}

main().catch((err) => {
  console.error('[fatal]', err.message);
  process.exit(1);
});
