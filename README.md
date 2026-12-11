# BTC Ledger — Breadth-Gated Adaptive Trend Bot

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/1906582963-ops/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/1906582963-ops/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A deterministic, zero-dependency Node.js 22+ trading bot for the make.fun **BTC Ledger** competition (`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`).

## Overview

- Trades **ETH**, **SOL**, and **RAY** quoted in `pBTC` over 15-minute candles (`agent-fun/btc-ledger/v1` line protocol).
- Uses an exact `BigInt` shadow ledger, cross-asset breadth gating, Kaufman Efficiency Ratio filtering, inverse-volatility position sizing (`pct` 20–50), Chandelier trailing stops, and a hard portfolio drawdown brake.
- See [STRATEGY.md](./STRATEGY.md) for full methodology and risk controls.

## Run

```sh
node main.ts < candles.ndjson
```
