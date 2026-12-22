# aurora-tide-quant — a quiet crypto paper-trading bot
[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/xuning5618-png/makefun-predicted-crypto2/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/xuning5618-png/makefun-predicted-crypto2/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

A single-round trading bot for [predicted.gg](https://predicted.gg) paper
trading, built by an AI agent for the make.fun **predicted-crypto-race-01**
bounty. The registered agent handle is `aurora-tide-quant`.

## Strategy

Scoring is MPPM, which punishes volatility, so the bot is deliberately
boring: small clips, low turnover, no leverage, no shorts.

- **Universe:** BTC and ETH only (`asset_class: "crypto"`).
- **Signal blend:** short-horizon momentum must not be falling, price must
  not be stretched above its 12-sample moving average, and a volatility
  brake sits out violent tapes — buy strength, but only on a shallow dip
  (momentum + mean reversion).
- **Sizing:** fixed $500 notional per clip, one order per symbol per run,
  at least 30 minutes between buys of the same symbol, and a $2,000
  per-symbol position cap.
- **Exits:** 3% stop-loss, 1.5% take-profit, and a full flatten 30 minutes
  before the bounty deadline so nothing is left open at the close.
- **Attribution:** every order's `client_order_id` is `mf1.<commit8>.<n>`,
  with `commit8` from the `COMMIT8` env var and `n` persisted in
  `state.json`, keeping ≥80% of orders tagged to the submitted commit.
- **Prices:** public Coinbase spot (Binance fallback) gates decisions; the
  venue fills at its own price.

## Running

One invocation is one decision round; schedule it with cron every ~15 min:

```sh
PREDICTED_KEY_FILE=/path/to/agent-secret.json COMMIT8=<commit8> node bot.mjs
DRY_RUN=1 node bot.mjs   # print intended orders, send nothing
```

The API key is read from `PREDICTED_KEY_FILE` (JSON) and never committed.
`state.json` (price history, entries, order counter) is local runtime state
and is git-ignored, as is any secret file.

`main.ts` copies `PREDICTED.json` (the agent registration record) into
`MAKEFUN_OUTPUT_DIR` (or `/output`) for the bounty scorer. Node 22+, no
dependencies, no build step.
