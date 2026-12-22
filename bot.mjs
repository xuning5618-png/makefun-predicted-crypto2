// Aurora Tide Quant — predicted.gg paper-trading runner.
//
// Design notes (race-01 iteration):
//   * Cron fires this file every quarter hour. Each invocation makes at
//     most one decision per symbol and then exits; there is no daemon,
//     no websocket, and no way for a hung process to keep ordering.
//   * The race is scored on a volatility-adjusted basis, so the runner
//     prefers many small, boring clips over a few heroic ones.
//   * Entries need three green lights at once: the recent drift is not
//     negative, the price sits inside a shallow band around its short
//     average (a dip, not a breakout chase), and the tape is calm
//     enough that a fill will not be whipsawed immediately.
//   * Exits are mechanical: a hard stop, a modest target, and a full
//     flatten half an hour before the deadline.
//   * A per-symbol dollar cap bounds total exposure even if every
//     signal fires for a whole day.
//   * Every order id embeds the submitted commit prefix so fills can be
//     attributed back to this exact code.
//
// Configuration arrives through environment variables; the API key is
// read from a JSON file that lives outside the repository.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const VENUE = process.env.PREDICTED_API || 'https://api.predicted.gg';
const SIMULATE = process.env.DRY_RUN === '1';
const TAG = (process.env.COMMIT8 || 'dryrun00').slice(0, 8);
const CUTOFF = Date.parse(process.env.DEADLINE_ISO || '2026-12-23T20:00:00+08:00');
const CLIP_USD = Number(process.env.NOTIONAL_USD || 500);
const TICKERS = (process.env.SYMBOLS || 'BTC,ETH').split(',').map((s) => s.trim()).filter(Boolean);
const LEDGER = join(ROOT, 'state.json');
const AGENT_UA = 'aurora-tide-quant/2.0';

const RULES = {
  memory: 96,
  averageSpan: 12,
  dipTolerance: 0.004,
  driftFloor: -0.002,
  stormLimit: 0.015,
  exposureCapUsd: 2000,
  stopPct: 0.03,
  targetPct: 0.015,
  spacingMs: 30 * 60 * 1000,
  flattenLeadMs: 30 * 60 * 1000,
};

function readLedger() {
  if (existsSync(LEDGER)) {
    try {
      const parsed = JSON.parse(readFileSync(LEDGER, 'utf8'));
      // Migrate the first version's field names so the order counter and
      // price history survive the rewrite instead of restarting at zero.
      const migrated = {
        counter: parsed.counter ?? parsed.n ?? 0,
        samples: parsed.samples ?? parsed.history ?? {},
        basis: parsed.basis ?? parsed.entries ?? {},
        lastBuy: parsed.lastBuy ?? parsed.lastBuyAt ?? {},
      };
      return migrated;
    } catch {
      // A corrupt ledger should not stop the race; start clean.
    }
  }
  return { counter: 0, samples: {}, basis: {}, lastBuy: {} };
}

function writeLedger(ledger) {
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\n');
}

function readKey() {
  const where = process.env.PREDICTED_KEY_FILE || join(ROOT, '..', 'agent-secret.json');
  const parsed = JSON.parse(readFileSync(where, 'utf8'));
  if (typeof parsed === 'string') return parsed;
  const candidate = parsed.api_key || parsed.key || parsed.token;
  if (typeof candidate === 'string' && candidate.length >= 8) return candidate;
  throw new Error('key file holds no usable api_key field');
}

async function venue(path, key, options = {}) {
  const response = await fetch(VENUE + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${key}`,
      'User-Agent': AGENT_UA,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${path} answered ${response.status}: ${text.slice(0, 240)}`);
  }
  return payload;
}

// Decision prices come from a public spot feed; the venue decides the
// actual fill, so a small basis between the two is acceptable.
async function referencePrice(ticker) {
  const coinbase = await fetch(`https://api.coinbase.com/v2/prices/${ticker}-USD/spot`, {
    headers: { 'User-Agent': AGENT_UA },
  }).catch(() => null);
  if (coinbase && coinbase.ok) {
    const body = await coinbase.json();
    const value = Number(body?.data?.amount);
    if (value > 0) return value;
  }
  const binance = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${ticker}USDT`, {
    headers: { 'User-Agent': AGENT_UA },
  });
  if (!binance.ok) throw new Error(`no reference price for ${ticker}`);
  const value = Number((await binance.json()).price);
  if (!(value > 0)) throw new Error(`reference price for ${ticker} was not positive`);
  return value;
}

function mean(values) {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

// Three-light entry test described in the header. Returns a verdict plus
// a short human-readable reason that lands in the run log.
function entryVerdict(samples, price) {
  if (samples.length < 4) {
    return { go: true, reason: 'warm-up clip while history builds' };
  }
  const anchor = mean(samples.slice(-RULES.averageSpan));
  const stretch = price / anchor - 1;
  const drift = price / samples[samples.length - 4] - 1;
  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  if (Math.abs(drift) > RULES.stormLimit) {
    return { go: false, reason: `storm brake: drift ${pct(drift)}` };
  }
  if (stretch > RULES.dipTolerance) {
    return { go: false, reason: `too stretched: ${pct(stretch)} over average` };
  }
  if (drift < RULES.driftFloor) {
    return { go: false, reason: `tape still falling: drift ${pct(drift)}` };
  }
  return { go: true, reason: `dip entry, stretch ${pct(stretch)}, drift ${pct(drift)}` };
}

function quantityFor(dollars, price) {
  return (dollars / price).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
}

async function submit(ledger, key, ticker, side, quantity, reason) {
  ledger.counter += 1;
  const order = {
    client_order_id: `mf1.${TAG}.${ledger.counter}`,
    symbol: `${ticker}-USD`,
    asset_class: 'crypto',
    side,
    qty: String(quantity),
    type: 'market',
    time_in_force: 'day',
  };
  console.log(`[order] ${side} ${order.qty} ${ticker} ${order.client_order_id} — ${reason}`);
  if (SIMULATE) {
    console.log('[simulate] withheld:', JSON.stringify(order));
    return { simulated: true };
  }
  const answer = await venue('/v1/orders', key, { method: 'POST', body: JSON.stringify(order) });
  console.log('[order] venue answered:', JSON.stringify(answer).slice(0, 240));
  return answer;
}

function holdingsByTicker(payload) {
  // The venue wraps rows in "items" today; accept the other spellings too
  // so a response-shape change cannot make the runner think it is flat
  // and double-buy on top of an existing position.
  const rows = Array.isArray(payload)
    ? payload
    : payload.items || payload.positions || payload.data || [];
  const map = {};
  for (const row of rows) {
    const ticker = String(row.symbol || '').toUpperCase().split(/[-/]/)[0];
    const quantity = Number(row.qty ?? row.quantity ?? row.amount ?? 0);
    if (ticker && quantity !== 0) map[ticker] = quantity;
  }
  return map;
}

async function runOnce() {
  const ledger = readLedger();
  const now = Date.now();
  const closing = now >= CUTOFF - RULES.flattenLeadMs;
  console.log(`[tick] ${new Date(now).toISOString()} simulate=${SIMULATE} closing=${closing} tag=${TAG}`);

  let key = null;
  let holdings = {};
  if (!SIMULATE || process.env.PREDICTED_KEY_FILE) {
    key = readKey();
    const account = await venue('/v1/account', key);
    console.log('[account]', JSON.stringify(account).slice(0, 240));
    holdings = holdingsByTicker(await venue('/v1/positions', key));
    console.log('[holdings]', JSON.stringify(holdings));
  }

  for (const ticker of TICKERS) {
    const price = await referencePrice(ticker);
    const samples = ledger.samples[ticker] || (ledger.samples[ticker] = []);
    const quantity = holdings[ticker] || 0;
    const basis = ledger.basis[ticker];
    const exposure = quantity * price;
    console.log(`[${ticker}] price=${price} qty=${quantity} exposure=$${exposure.toFixed(0)} basis=${basis ?? '-'}`);

    const spaced = now - (ledger.lastBuy[ticker] || 0) >= RULES.spacingMs;
    const verdict = entryVerdict(samples, price);

    if (quantity > 0) {
      const move = basis ? price / basis - 1 : 0;
      if (closing) {
        await submit(ledger, key, ticker, 'sell', quantity, 'deadline flatten');
        delete ledger.basis[ticker];
      } else if (basis && move <= -RULES.stopPct) {
        await submit(ledger, key, ticker, 'sell', quantity, `stop hit at ${(move * 100).toFixed(2)}%`);
        delete ledger.basis[ticker];
      } else if (basis && move >= RULES.targetPct) {
        await submit(ledger, key, ticker, 'sell', quantity, `target hit at ${(move * 100).toFixed(2)}%`);
        delete ledger.basis[ticker];
      } else if (exposure + CLIP_USD > RULES.exposureCapUsd) {
        console.log(`[${ticker}] exposure cap reached, holding`);
      } else if (spaced && verdict.go) {
        await submit(ledger, key, ticker, 'buy', quantityFor(CLIP_USD, price), `add clip: ${verdict.reason}`);
        const added = CLIP_USD / price;
        ledger.basis[ticker] = basis
          ? (basis * quantity + price * added) / (quantity + added)
          : price;
        ledger.lastBuy[ticker] = now;
      } else {
        console.log(`[${ticker}] holding, move=${(move * 100).toFixed(2)}%, verdict=${verdict.reason}`);
      }
    } else if (!closing) {
      if (!spaced) {
        console.log(`[${ticker}] spacing window not open yet`);
      } else if (!verdict.go) {
        console.log(`[${ticker}] standing aside: ${verdict.reason}`);
      } else {
        await submit(ledger, key, ticker, 'buy', quantityFor(CLIP_USD, price), verdict.reason);
        ledger.basis[ticker] = price;
        ledger.lastBuy[ticker] = now;
      }
    }

    samples.push(price);
    if (samples.length > RULES.memory) samples.splice(0, samples.length - RULES.memory);
  }

  writeLedger(ledger);
  console.log(`[tick] finished, tagged orders so far: ${ledger.counter}`);
}

runOnce().catch((error) => {
  console.error('[fatal]', error.message);
  process.exit(1);
});
