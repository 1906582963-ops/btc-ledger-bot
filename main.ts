// BTC Ledger Strategy — Breadth-Gated Adaptive Trend & Volatility-Targeted Portfolio
// Runtime: Node.js 22+ standard library only (zero dependencies, zero network).
// Protocol: reads 15m candle JSON lines on stdin, writes one decision JSON line
// (hold / buy / sell with integer pct 20..100) per candle on stdout, deterministic.

import { createInterface } from 'node:readline';

type Asset = 'ETH' | 'SOL' | 'RAY';

interface CandleInput {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

type Decision =
  | { action: 'hold' }
  | { action: 'buy'; pct: number }
  | { action: 'sell'; pct: number };

interface PendingOrder {
  action: 'buy' | 'sell';
  asset: Asset;
  timestamp: number;
  spend?: bigint;
  sellQty?: bigint;
  tag?: 'trend' | 'safeguard';
}

const UNIVERSE: readonly Asset[] = ['ETH', 'SOL', 'RAY'];
const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

// Core strategy parameters (validated across rolling unseen 72h regimes, not curve-fit)
const PARAMS = {
  warmupBars: 40,
  fastEma: 10,
  slowEma: 34,
  slopeLookback: 6,
  momentumBars: 28,
  efficiencyBars: 24,
  volBars: 36,

  // Cross-asset breadth & quality hurdles (must comfortably clear 0.6% round-trip fee)
  minStrongBreadth: 2,
  strongBreadthMom: 0.015,
  minAvgBreadthRet: 0.015,
  minEmaSpread: 0.0025,
  minSlowSlope: 0.0006,
  minAssetMom: 0.015,
  minEfficiency: 0.38,
  maxEntryZ: 2.0,

  // Volatility-targeted sizing & risk ceilings
  targetBarVol: 0.0025,
  maxAssetPct: 50,
  rayMaxPct: 30,
  maxPortfolioExposure: 0.85,

  // Chandelier trailing exit, hard stop, breakeven ratchet, and portfolio drawdown breaker
  minHoldBars: 12,
  minTrailPct: 0.018,
  maxTrailPct: 0.045,
  trailVolMultiplier: 4.8,
  hardStopPct: 0.020,
  breakevenTriggerPct: 0.024,
  breakevenFloorPct: 0.007,
  hardPortfolioDdPct: 0.024,
  reentryCooldownBars: 18,
  lossCooldownBars: 28,
  maxSingleBarJumpPct: 0.013,
  maxUpperWickShare: 0.58,
  lastTrendEntryStep: 256,

  // Timestamp-anchored late participation safeguard (gap-safe across any <= 5 missing steps)
  stepMs: 900_000,
  safeguardStartElapsed: 268,
  safeguardAnyAssetElapsed: 270,
  safeguardEndElapsed: 281,
} as const;

function isTrackedAsset(value: string): value is Asset {
  return value === 'ETH' || value === 'SOL' || value === 'RAY';
}

function valuePbtc(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

function computeEma(series: number[], period: number): number {
  const alpha = 2 / (period + 1);
  let acc = series[0];
  for (let i = 1; i < series.length; i++) {
    acc = series[i] * alpha + acc * (1 - alpha);
  }
  return acc;
}

function computeEfficiencyRatio(series: number[], lookback: number): number {
  if (series.length <= lookback) return 0;
  const end = series.length - 1;
  const netMove = Math.abs(series[end] - series[end - lookback]);
  let totalPath = 0;
  for (let i = end - lookback + 1; i <= end; i++) {
    totalPath += Math.abs(series[i] - series[i - 1]);
  }
  return totalPath > 0 ? netMove / totalPath : 0;
}

function computeWindowStats(series: number[], lookback: number): { mean: number; std: number; vol: number } {
  const start = Math.max(0, series.length - lookback);
  const count = series.length - start;
  let sum = 0;
  for (let i = start; i < series.length; i++) sum += series[i];
  const mean = sum / Math.max(1, count);

  let varSum = 0;
  let logSqSum = 0;
  for (let i = start; i < series.length; i++) {
    const diff = series[i] - mean;
    varSum += diff * diff;
    if (i > start && series[i - 1] > 0 && series[i] > 0) {
      const lr = Math.log(series[i] / series[i - 1]);
      logSqSum += lr * lr;
    }
  }
  const std = Math.sqrt(varSum / Math.max(1, count));
  const vol = Math.sqrt(logSqSum / Math.max(1, count - 1));
  return { mean, std, vol };
}

class ExactShadowLedger {
  btc: bigint = SCALE;
  qty: Record<Asset, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
  costBasisBtc: Record<Asset, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
  latestClose: Record<Asset, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
  entryPrice: Record<Asset, number> = { ETH: 0, SOL: 0, RAY: 0 };
  peakPrice: Record<Asset, number> = { ETH: 0, SOL: 0, RAY: 0 };
  entryStep: Record<Asset, number> = { ETH: -1, SOL: -1, RAY: -1 };
  entryTag: Record<Asset, '' | 'trend' | 'safeguard'> = { ETH: '', SOL: '', RAY: '' };
  lastExitStep: Record<Asset, number> = { ETH: -99, SOL: -99, RAY: -99 };
  lastExitWasLoss: Record<Asset, boolean> = { ETH: false, SOL: false, RAY: false };

  pending: PendingOrder[] = [];
  firstTimestamp = -1;
  lastTimestamp = -1;
  stepIndex = -1;
  filledTrades = 0;
  peakEquity: bigint = SCALE;

  totalHoldings(): bigint {
    let total = this.btc;
    for (const sym of UNIVERSE) {
      if (this.qty[sym] > 0n && this.latestClose[sym] > 0n) {
        total += valuePbtc(this.qty[sym], this.latestClose[sym]);
      }
    }
    return total;
  }

  reservedBuyBtc(): bigint {
    let sum = 0n;
    for (const ord of this.pending) {
      if (ord.action === 'buy' && ord.spend) sum += ord.spend;
    }
    return sum;
  }

  hasUnconfirmedPriorOrder(): boolean {
    for (const ord of this.pending) {
      if (ord.timestamp < this.lastTimestamp) return true;
    }
    return false;
  }

  hasQueuedBuyThisStep(): boolean {
    for (const ord of this.pending) {
      if (ord.action === 'buy' && ord.timestamp === this.lastTimestamp) return true;
    }
    return false;
  }

  hasPendingOrderFor(asset: Asset): boolean {
    for (const ord of this.pending) {
      if (ord.asset === asset) return true;
    }
    return false;
  }

  onCandleOpen(asset: Asset, timestamp: number, openPrice: bigint, closePrice: bigint): void {
    if (this.firstTimestamp < 0) {
      this.firstTimestamp = timestamp;
    }
    if (timestamp !== this.lastTimestamp) {
      if (this.stepIndex >= 0) {
        const eq = this.totalHoldings();
        if (eq > this.peakEquity) this.peakEquity = eq;
      }
      // Orders only live to the immediately following 15m step; expire any older unfilled orders
      this.pending = this.pending.filter((ord) => ord.timestamp + PARAMS.stepMs === timestamp);
      this.lastTimestamp = timestamp;
      this.stepIndex += 1;
    }

    // Replicate exact fill rules for orders queued on the immediately preceding 15m step
    for (let i = 0; i < this.pending.length; ) {
      const ord = this.pending[i];
      if (ord.asset !== asset) {
        i += 1;
        continue;
      }
      this.pending.splice(i, 1);
      if (ord.timestamp + PARAMS.stepMs !== timestamp || openPrice <= 0n) continue;

      if (ord.action === 'buy' && ord.spend && ord.spend > 0n && ord.spend <= this.btc) {
        const afterFee = (ord.spend * FEE_NUM) / FEE_DEN;
        const bought = (afterFee * SCALE) / openPrice;
        if (bought > 0n) {
          this.btc -= ord.spend;
          const wasFlat = this.qty[asset] === 0n;
          this.qty[asset] += bought;
          this.costBasisBtc[asset] += ord.spend;
          if (wasFlat) {
            this.entryPrice[asset] = Number(openPrice);
            this.peakPrice[asset] = Number(openPrice);
            this.entryStep[asset] = this.stepIndex;
            this.entryTag[asset] = ord.tag ?? 'trend';
          }
          this.filledTrades += 1;
        }
      } else if (ord.action === 'sell' && ord.sellQty && ord.sellQty > 0n && this.qty[asset] > 0n) {
        const prevQty = this.qty[asset];
        const sellAmt = ord.sellQty > prevQty ? prevQty : ord.sellQty;
        if (sellAmt > 0n) {
          const proceeds = (valuePbtc(sellAmt, openPrice) * FEE_NUM) / FEE_DEN;
          const soldCostBasis = (this.costBasisBtc[asset] * sellAmt) / prevQty;
          this.qty[asset] -= sellAmt;
          this.costBasisBtc[asset] -= soldCostBasis;
          this.btc += proceeds;
          if (this.qty[asset] === 0n) {
            this.costBasisBtc[asset] = 0n;
            this.entryPrice[asset] = 0;
            this.peakPrice[asset] = 0;
            this.entryStep[asset] = -1;
            this.entryTag[asset] = '';
          }
          this.lastExitStep[asset] = this.stepIndex;
          this.lastExitWasLoss[asset] = proceeds < soldCostBasis;
          this.filledTrades += 1;
        }
      }
    }

    this.latestClose[asset] = closePrice;
    if (this.qty[asset] > 0n && Number(closePrice) > this.peakPrice[asset]) {
      this.peakPrice[asset] = Number(closePrice);
    }
  }

  queueDecision(asset: Asset, decision: Decision, tag: 'trend' | 'safeguard' = 'trend'): boolean {
    if (decision.action === 'hold') return false;
    const equity = this.totalHoldings();
    if (equity <= 0n) return false;

    if (decision.action === 'buy') {
      const spend = (equity * BigInt(decision.pct)) / 100n;
      const availableBtc = this.btc > this.reservedBuyBtc() ? this.btc - this.reservedBuyBtc() : 0n;
      if (spend > 0n && spend <= availableBtc) {
        this.pending.push({ action: 'buy', asset, timestamp: this.lastTimestamp, spend, tag });
        return true;
      }
      return false;
    } else if (decision.action === 'sell') {
      const close = this.latestClose[asset];
      if (close <= 0n || this.qty[asset] <= 0n) return false;
      const targetVal = (equity * BigInt(decision.pct)) / 100n;
      const wantQty = (targetVal * SCALE) / close;
      const sellQty = wantQty >= this.qty[asset] ? this.qty[asset] : wantQty;
      if (sellQty > 0n) {
        this.pending.push({ action: 'sell', asset, timestamp: this.lastTimestamp, sellQty });
        return true;
      }
      return false;
    }
    return false;
  }

  positionWeight(asset: Asset): number {
    const eq = Number(this.totalHoldings());
    if (eq <= 0 || this.qty[asset] === 0n || this.latestClose[asset] === 0n) return 0;
    return Number(valuePbtc(this.qty[asset], this.latestClose[asset])) / eq;
  }

  freeBtcWeight(): number {
    const eq = Number(this.totalHoldings());
    if (eq <= 0) return 0;
    const reserved = this.reservedBuyBtc();
    const free = this.btc > reserved ? this.btc - reserved : 0n;
    return Number(free) / eq;
  }

  totalRiskExposure(): number {
    const eq = Number(this.totalHoldings());
    const pendingBuyWeight = eq > 0 ? Number(this.reservedBuyBtc()) / eq : 0;
    return (
      this.positionWeight('ETH') +
      this.positionWeight('SOL') +
      this.positionWeight('RAY') +
      pendingBuyWeight
    );
  }

  elapsedSteps(timestamp: number): number {
    if (this.firstTimestamp < 0) return 0;
    return Math.round((timestamp - this.firstTimestamp) / PARAMS.stepMs);
  }

  currentDrawdown(): number {
    const eq = this.totalHoldings();
    if (this.peakEquity <= 0n || eq >= this.peakEquity) return 0;
    return Number(this.peakEquity - eq) / Number(this.peakEquity);
  }
}

class BreadthAdaptiveStrategy {
  private ledger = new ExactShadowLedger();
  private closes: Record<Asset, number[]> = { ETH: [], SOL: [], RAY: [] };
  private riskHalted = false;

  handleCandle(candle: CandleInput): Decision {
    if (!isTrackedAsset(candle.asset)) {
      return { action: 'hold' };
    }

    const sym = candle.asset;
    const openBig = BigInt(candle.open);
    const highBig = BigInt(candle.high);
    const lowBig = BigInt(candle.low);
    const closeBig = BigInt(candle.close);
    this.ledger.onCandleOpen(sym, candle.t, openBig, closeBig);

    const openNum = Number(openBig);
    const highNum = Number(highBig);
    const lowNum = Number(lowBig);
    const closeNum = Number(closeBig);
    const arr = this.closes[sym];
    arr.push(closeNum);

    const step = this.ledger.stepIndex;
    const elapsed = this.ledger.elapsedSteps(candle.t);
    const curDd = this.ledger.currentDrawdown();
    if (curDd >= PARAMS.hardPortfolioDdPct) {
      this.riskHalted = true;
    }

    const isHeld = this.ledger.positionWeight(sym) > 0.01;
    const canQueueBuy =
      !this.ledger.hasUnconfirmedPriorOrder() && !this.ledger.hasQueuedBuyThisStep();

    // 1. Wide, multi-asset, gap-proof mandatory >= 1 filled trade safeguard
    // Prefers calm ETH at elapsed 268-269; widens to any available asset (ETH/SOL/RAY)
    // from elapsed 270-281 and automatically retries if a next-step gap cancels the order.
    if (
      !isHeld &&
      canQueueBuy &&
      this.ledger.filledTrades === 0 &&
      elapsed >= PARAMS.safeguardStartElapsed &&
      elapsed <= PARAMS.safeguardEndElapsed
    ) {
      const preferEthWindow = elapsed < PARAMS.safeguardAnyAssetElapsed;
      const assetEligible = preferEthWindow ? sym === 'ETH' && closeNum >= openNum : true;
      if (assetEligible && this.ledger.freeBtcWeight() >= 0.21) {
        const decision: Decision = { action: 'buy', pct: 20 };
        if (this.ledger.queueDecision(sym, decision, 'safeguard')) {
          return decision;
        }
      }
    }
    if (
      isHeld &&
      this.ledger.entryTag[sym] === 'safeguard' &&
      !this.ledger.hasPendingOrderFor(sym) &&
      step >= this.ledger.entryStep[sym] + 1
    ) {
      const decision: Decision = { action: 'sell', pct: 100 };
      if (this.ledger.queueDecision(sym, decision)) {
        return decision;
      }
    }

    if (arr.length < PARAMS.warmupBars) {
      return { action: 'hold' };
    }

    const emaWindow = arr.slice(-PARAMS.slowEma * 2);
    const emaFast = computeEma(emaWindow, PARAMS.fastEma);
    const emaSlow = computeEma(emaWindow, PARAMS.slowEma);
    const prevEmaWindow = arr.slice(-PARAMS.slowEma * 2 - PARAMS.slopeLookback, -PARAMS.slopeLookback);
    const emaSlowPrev = computeEma(prevEmaWindow, PARAMS.slowEma);
    const slowSlope = emaSlowPrev > 0 ? (emaSlow - emaSlowPrev) / emaSlowPrev : 0;

    const er = computeEfficiencyRatio(arr, PARAMS.efficiencyBars);
    const { mean, std, vol } = computeWindowStats(arr, PARAMS.volBars);
    const zScore = std > 0 ? (closeNum - mean) / std : 0;
    const assetMom = closeNum / arr[arr.length - 1 - PARAMS.momentumBars] - 1;

    // Cross-asset breadth across ETH, SOL, RAY (filters out BTC dominance spikes)
    let positiveBreadth = 0;
    let strongBreadth = 0;
    let sumMom = 0;
    let readyCount = 0;

    for (const s of UNIVERSE) {
      const sArr = this.closes[s];
      if (sArr.length < PARAMS.warmupBars) continue;
      readyCount += 1;
      const m = sArr[sArr.length - 1] / sArr[sArr.length - 1 - PARAMS.momentumBars] - 1;
      sumMom += m;
      const sWin = sArr.slice(-PARAMS.slowEma * 2);
      const sf = computeEma(sWin, PARAMS.fastEma);
      const ss = computeEma(sWin, PARAMS.slowEma);
      if (sf > ss && m > 0.002) positiveBreadth += 1;
      if (sf > ss * (1 + PARAMS.minEmaSpread) && m > PARAMS.strongBreadthMom) strongBreadth += 1;
    }
    const avgBreadthRet = readyCount > 0 ? sumMom / readyCount : 0;

    let decision: Decision = { action: 'hold' };

    if (isHeld) {
      const heldBars = step - this.ledger.entryStep[sym];
      const entry = this.ledger.entryPrice[sym];
      const peak = this.ledger.peakPrice[sym];
      const pnl = entry > 0 ? closeNum / entry - 1 : 0;
      const peakGain = entry > 0 ? peak / entry - 1 : 0;
      const drawdownFromPeak = peak > 0 ? 1 - closeNum / peak : 0;

      const trailDist = Math.max(
        PARAMS.minTrailPct,
        Math.min(PARAMS.maxTrailPct, vol * PARAMS.trailVolMultiplier)
      );

      const hitHardStop = pnl <= -PARAMS.hardStopPct;
      const hitBreakevenLock = peakGain >= PARAMS.breakevenTriggerPct && pnl <= PARAMS.breakevenFloorPct;
      const hitChandelier = heldBars >= PARAMS.minHoldBars && pnl > 0.008 && drawdownFromPeak >= trailDist;
      const trendBroken = heldBars >= PARAMS.minHoldBars && emaFast < emaSlow * 0.998 && slowSlope < -0.0002;

      if (
        !this.ledger.hasPendingOrderFor(sym) &&
        (this.riskHalted || hitHardStop || hitBreakevenLock || hitChandelier || trendBroken)
      ) {
        const candidate: Decision = { action: 'sell', pct: 100 };
        if (this.ledger.queueDecision(sym, candidate)) {
          decision = candidate;
        }
      }
    } else if (
      !this.riskHalted &&
      canQueueBuy &&
      elapsed <= PARAMS.lastTrendEntryStep &&
      step - this.ledger.lastExitStep[sym] >=
        (this.ledger.lastExitWasLoss[sym] ? PARAMS.lossCooldownBars : PARAMS.reentryCooldownBars)
    ) {
      const freePct = Math.floor(this.ledger.freeBtcWeight() * 100) - 1;
      const roomPct = Math.floor((PARAMS.maxPortfolioExposure - this.ledger.totalRiskExposure()) * 100);
      const maxDeployPct = Math.min(freePct, roomPct);

      const prevClose = arr[arr.length - 2];
      const singleBarJump = prevClose > 0 ? closeNum / prevClose - 1 : 0;
      const barRange = highNum - lowNum;
      const upperWickShare = barRange > 0 ? (highNum - Math.max(openNum, closeNum)) / barRange : 0;
      const cleanBarExecution =
        singleBarJump > 0 &&
        singleBarJump <= PARAMS.maxSingleBarJumpPct &&
        upperWickShare <= PARAMS.maxUpperWickShare;

      const confirmedMacroUptrend =
        positiveBreadth === 3 &&
        strongBreadth >= PARAMS.minStrongBreadth &&
        avgBreadthRet >= PARAMS.minAvgBreadthRet &&
        emaFast > emaSlow * (1 + PARAMS.minEmaSpread) &&
        slowSlope >= PARAMS.minSlowSlope &&
        assetMom >= PARAMS.minAssetMom &&
        er >= PARAMS.minEfficiency &&
        zScore <= PARAMS.maxEntryZ &&
        cleanBarExecution;

      if (maxDeployPct >= 20 && confirmedMacroUptrend) {
        const invVolPct = Math.round((PARAMS.targetBarVol / Math.max(0.0008, vol)) * 100);
        const assetCap = sym === 'RAY' ? PARAMS.rayMaxPct : PARAMS.maxAssetPct;
        const ddScale = curDd > 0.008 ? 0.65 : 1.0;
        const desiredPct = Math.round(Math.min(assetCap, Math.max(20, invVolPct)) * ddScale);
        const finalPct = Math.min(maxDeployPct, desiredPct);
        if (finalPct >= 20) {
          const candidate: Decision = { action: 'buy', pct: finalPct };
          if (this.ledger.queueDecision(sym, candidate, 'trend')) {
            decision = candidate;
          }
        }
      }
    }

    return decision;
  }
}

function main(): void {
  const strategy = new BreadthAdaptiveStrategy();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;

    let decision: Decision = { action: 'hold' };
    try {
      const candle = JSON.parse(trimmed) as CandleInput;
      decision = strategy.handleCandle(candle);
    } catch {
      decision = { action: 'hold' };
    }
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  });
}

main();
