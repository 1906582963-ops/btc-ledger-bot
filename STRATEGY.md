# BTC Ledger Trading Strategy — Breadth-Gated Adaptive Trend & Drawdown Control

## Core Philosophy

This strategy trades **ETH**, **SOL**, and **RAY** quoted in BTC over unseen 72-hour (288 × 15-minute `candle`) windows under a **0.3% per-side fee** (0.6% round-trip), a **20% minimum order size (`pct`)**, and the competition score formula:

$$\text{Score} = \lfloor F \times (1 - D) \rfloor$$

Because worst drawdown $D$ directly multiplies final BTC $F$, high turnover and whipsaw entries are doubly penalized. In Alt/BTC pairs, isolated single-asset spikes frequently revert during BTC dominance surges, whereas genuine multi-asset expansions occur when ETH, SOL, and RAY strengthen against BTC together.

The default action on every candle is **`hold`** (preserving 1.0 BTC cash). Capital is deployed only when cross-asset trend breadth, directional efficiency, and risk limits align.

## Key Components

1. **Exact `BigInt` Shadow Ledger**:
   - Mirrors the competition's exact `pBTC` (`10^-12 BTC`) integer accounting, pending next-open fills, 0.3% fees, reserved cash, realized/unrealized position value, peak equity, and real-time drawdown.
   - Prevents rejected `buy` orders caused by insufficient free BTC and gives exact real-time drawdown feedback for risk scaling.

2. **Cross-Asset Breadth & Directional Quality Gate**:
   - Tracks dual EMAs (`fast = 10`, `slow = 34` bars), 28-bar return momentum, slow-EMA slope, and 24-bar **Kaufman Efficiency Ratio (ER)** for each asset.
   - Requires **all three assets (`ETH`, `SOL`, `RAY`)** to trade above their slow EMA with positive momentum, at least two clearing the strong-trend hurdle (`+1.5%`), and the target asset showing high directional efficiency (`ER >= 0.38`) without being statistically overextended (`z <= 2.0`).

3. **Inverse-Volatility Position Sizing (`pct` 20–50)**:
   - Allocates `pct` inversely proportional to realized 36-bar log-return volatility, capped at `50%` for ETH/SOL, `30%` for higher-beta RAY, and `85%` total non-BTC exposure.
   - Automatically cuts position sizing by 35% whenever portfolio drawdown exceeds `0.8%`.

4. **Chandelier Trailing Exit, Breakeven Ratchet & Drawdown Circuit Breaker**:
   - **Hard Stop**: Exits (`sell`, `pct: 100`) if a position falls `-2.0%` below entry open.
   - **Breakeven Profit-Lock Ratchet**: Once unrealized peak gain exceeds `+2.4%`, automatically lifts the exit floor to `+0.7%` (locking in net profit above the 0.6% round-trip fee).
   - **Volatility-Adaptive Chandelier Trail**: Once held for at least 12 bars (3 hours) and profitable, trails behind the post-entry price peak by `4.8 × realized vol` (clamped to `1.8%–4.5%`).
   - **Anti-Spike Entry Filter**: Skips single-bar vertical jumps (`> +1.3%`) or heavy upper-wick rejections (`> 58%` of bar range) to avoid buying local exhaustion peaks.
   - **Portfolio Drawdown Brake & Loss Cooldown**: Halts new entries and flattens open risk if portfolio drawdown reaches `2.4%`; enforces an 18-bar normal cooldown and a 28-bar extended cooldown after any losing exit.

5. **Timestamp-Anchored Gap-Safe Participation Safeguard**:
   - Because zero filled trades disqualifies an entry from ranking above trading bots, elapsed window progress is tracked from the actual candle timestamp (`(t - firstT) / 900_000`) so it remains accurate even if up to 5 earlier steps are missing candles.
   - If no trade has filled by elapsed steps `281–284`, the bot waits for a calm/non-falling `ETH` candle (or forces execution at step `284`), executes a minimal `pct: 20` `buy`, and closes (`sell`, `pct: 100`) on the next step.
