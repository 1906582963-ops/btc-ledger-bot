# BTC Ledger Trading Strategy — Breadth-Gated Adaptive Trend & Drawdown Control

## Core Philosophy

This strategy trades **ETH**, **SOL**, and **RAY** quoted in BTC over unseen 72-hour (288 × 15-minute `candle`) windows under a **0.3% per-side fee** (0.6% round-trip), a **20% minimum order size (`pct`)**, and the competition score formula:

$$\text{Score} = \lfloor F \times (1 - D) \rfloor$$

Because worst drawdown $D$ directly multiplies final BTC $F$, high turnover and whipsaw entries are doubly penalized. In Alt/BTC pairs, isolated single-asset spikes frequently revert during BTC dominance surges, whereas genuine multi-asset expansions occur when ETH, SOL, and RAY strengthen against BTC together.

The default action on every candle is **`hold`** (preserving 1.0 BTC cash). Capital is deployed only when cross-asset trend breadth, directional efficiency, and risk limits align.

## Key Components

1. **Exact `BigInt` Shadow Ledger & Cross-Asset Order Lock**:
   - Mirrors the competition's exact `pBTC` (`10^-12 BTC`) integer accounting, pending next-open fills, 0.3% fees, reserved cash, cost basis, peak equity, and real-time drawdown.
   - Keeps pending `buy` reservations locked across steps until every prior-step order is confirmed filled (at exact `ord.timestamp + 900_000 === timestamp`) or explicitly expired by a missing candle.
   - Pauses new `buy` orders while any prior-step cross-asset order remains unconfirmed, limits new `buy` emissions to at most one per timestamp, and includes pending buys in total risk exposure so the shadow ledger never drifts or submits `insufficient_btc` orders.

2. **Cross-Asset Breadth & Directional Quality Gate**:
   - Tracks dual EMAs (`fast = 10`, `slow = 34` bars), 28-bar return momentum, slow-EMA slope, and 24-bar **Kaufman Efficiency Ratio (ER)** for each asset.
   - Requires **all three assets (`ETH`, `SOL`, `RAY`)** to trade above their slow EMA with positive momentum, at least two clearing the strong-trend hurdle (`+1.5%`), and the target asset showing high directional efficiency (`ER >= 0.38`) without being statistically overextended (`z <= 2.0`).

3. **Inverse-Volatility Position Sizing (`pct` 20–50)**:
   - Allocates `pct` inversely proportional to realized 36-bar log-return volatility, capped at `50%` for ETH/SOL, `30%` for higher-beta RAY, and `85%` total non-BTC exposure.
   - Automatically cuts position sizing by 35% whenever portfolio drawdown exceeds `0.8%`.

4. **Chandelier Trailing Exit, Breakeven Ratchet & Drawdown Circuit Breaker**:
   - **Hard Stop**: Emits an exit signal (`sell`, `pct: 100`) if a position closes `-2.0%` below entry open.
   - **Breakeven Profit-Lock Ratchet**: Once unrealized peak gain exceeds `+2.4%`, lowers exit tolerance by triggering a `sell` signal if close drops to or below `+0.7%` above entry. Because orders execute at the next candle's open, this acts as a signal trigger and cannot guarantee exact fill price across inter-bar gaps.
   - **Volatility-Adaptive Chandelier Trail**: Once held for at least 12 bars (3 hours) and profitable, trails behind the post-entry price peak by `4.8 × realized vol` (clamped to `1.8%–4.5%`).
   - **Anti-Spike Entry Filter**: Skips single-bar vertical jumps (`> +1.3%`) or heavy upper-wick rejections (`> 58%` of bar range) to avoid buying local exhaustion peaks.
   - **Portfolio Drawdown Brake & Realized-Loss Cooldown**: Halts new entries and flattens open risk if portfolio drawdown reaches `2.4%`. Cooldown starts only when a `sell` is **confirmed filled** (18 bars after net profitable exits, 28 bars after net realized-loss exits measured after 0.3% fees against BTC cost basis).

5. **Timestamp-Anchored Multi-Asset Gap-Proof Participation Safeguard**:
   - Because zero filled trades disqualifies an entry from ranking above trading bots, elapsed window progress is tracked from `(t - firstT) / 900_000` over a wide late window (`elapsed 268–281`, leaving at least 6–11 steps even if the first 5 steps of the window were missing).
   - If `filledTrades === 0`, the bot prefers a calm `ETH` bar during `elapsed 268–269`, then widens to **any available asset (`ETH`, `SOL`, or `RAY`)** during `elapsed 270–281`, executing a minimal `pct: 20` `buy` and closing (`sell`, `pct: 100`) on the following step. If a next-step candle gap cancels either order, the bot automatically retries on subsequent steps until at least one confirmed fill completes.
