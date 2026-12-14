export interface PingSample {
  offsetMs: number;
  rttMs: number;
  recordedAtPerfMs: number;
}

export interface ClockEstimate {
  offsetMs: number;
  rttMs: number;
  jitterMs: number;
  uncertaintyMs: number;
  calibrated: boolean;
  sampleCount: number;
}

/**
 * Monotonic server-clock estimator inspired by NTP min-RTT filtering and WatchSync.
 * Anchors estimated server time to `performance.now()` so OS wall-clock adjustments
 * never introduce playback jumps, and avoids upward-ratchet bias from RTT-less updates.
 */
export class ClockSynchronizer {
  private anchorServerMs: number | null = null;
  private anchorPerfMs = 0;
  private lastRttMs = 80;
  private lastJitterMs = 20;
  private calibrated = false;
  private sampleCount = 0;
  private readonly nowPerf: () => number;
  private readonly nowWall: () => number;

  constructor(
    nowPerf: () => number = () =>
      typeof performance !== 'undefined' ? performance.now() : Date.now(),
    nowWall: () => number = () => Date.now()
  ) {
    this.nowPerf = nowPerf;
    this.nowWall = nowWall;
  }

  reset(): void {
    this.anchorServerMs = null;
    this.anchorPerfMs = 0;
    this.lastRttMs = 80;
    this.lastJitterMs = 20;
    this.calibrated = false;
    this.sampleCount = 0;
  }

  /**
   * Returns current estimated server timestamp in ms using monotonic elapsed time
   * since the best anchor. Falls back to local wall time until first sample arrives.
   */
  getEstimatedServerNow(): number {
    if (this.anchorServerMs === null) {
      return this.nowWall();
    }
    const elapsed = Math.max(0, this.nowPerf() - this.anchorPerfMs);
    return this.anchorServerMs + elapsed;
  }

  /**
   * Converts a server timestamp into local `Date.now()` wall-clock ms for UI/timers.
   */
  serverToLocalWallMs(serverTimestampMs: number): number {
    return this.nowWall() + (serverTimestampMs - this.getEstimatedServerNow());
  }

  /**
   * Converts a local `performance.now()` capture timestamp into estimated server ms.
   */
  localPerfToServerMs(perfMs: number): number {
    if (this.anchorServerMs === null) {
      const deltaFromNow = perfMs - this.nowPerf();
      return this.nowWall() + deltaFromNow;
    }
    return this.anchorServerMs + (perfMs - this.anchorPerfMs);
  }

  getOffsetMs(): number {
    return this.getEstimatedServerNow() - this.nowWall();
  }

  getEstimate(): ClockEstimate {
    return {
      offsetMs: this.getOffsetMs(),
      rttMs: this.lastRttMs,
      jitterMs: this.lastJitterMs,
      uncertaintyMs: Math.round(this.lastRttMs / 2 + this.lastJitterMs),
      calibrated: this.calibrated,
      sampleCount: this.sampleCount,
    };
  }

  /**
   * Processes an RTT-measured ping sample (`time_ping` or ack with known request start perf).
   */
  recordRttSample(serverNow: number, rttMs: number, recvPerfMs = this.nowPerf()): void {
    if (!Number.isFinite(serverNow) || !Number.isFinite(rttMs) || rttMs < 0) return;

    const cleanRtt = Math.max(0, Math.min(10000, rttMs));
    const sampleServerAtRecv = serverNow + cleanRtt / 2;

    if (this.anchorServerMs === null) {
      this.anchorServerMs = sampleServerAtRecv;
      this.anchorPerfMs = recvPerfMs;
      this.lastRttMs = cleanRtt;
      this.lastJitterMs = Math.round(cleanRtt * 0.25);
      this.sampleCount += 1;
      return;
    }

    const predicted = this.anchorServerMs + Math.max(0, recvPerfMs - this.anchorPerfMs);
    const innovation = sampleServerAtRecv - predicted;

    // Ignore huge single-packet network stalls once calibrated unless consistent
    if (this.calibrated && cleanRtt > Math.max(300, this.lastRttMs * 3.5)) {
      return;
    }

    const alpha = Math.abs(innovation) > 1500 ? 0.85 : 0.35;
    this.anchorServerMs = predicted + innovation * alpha;
    this.anchorPerfMs = recvPerfMs;
    this.lastJitterMs = Math.round(this.lastJitterMs * 0.7 + Math.abs(cleanRtt - this.lastRttMs) * 0.3);
    this.lastRttMs = Math.round(this.lastRttMs * 0.6 + cleanRtt * 0.4);
    this.sampleCount += 1;
  }

  /**
   * Applies a burst of ping samples using outlier filtering + lowest-RTT cluster selection.
   */
  applyCalibrationBurst(samples: PingSample[]): ClockEstimate {
    const valid = samples.filter(
      (s) =>
        Number.isFinite(s.offsetMs) &&
        Number.isFinite(s.rttMs) &&
        s.rttMs >= 0 &&
        Number.isFinite(s.recordedAtPerfMs)
    );
    if (valid.length === 0) return this.getEstimate();

    const sortedByRtt = [...valid].sort((a, b) => a.rttMs - b.rttMs);
    const minRtt = sortedByRtt[0].rttMs;
    const medianRtt = sortedByRtt[Math.floor(sortedByRtt.length / 2)].rttMs;

    // Select samples within 1.5x of minRtt (up to 3 lowest-RTT samples) to filter jitter spikes
    const cluster = sortedByRtt
      .filter((s) => s.rttMs <= Math.max(minRtt * 1.5, minRtt + 15))
      .slice(0, 3);

    const chosen = cluster.length > 0 ? cluster : [sortedByRtt[0]];
    const refPerf = chosen[chosen.length - 1].recordedAtPerfMs;
    // Project each sample's server time cleanly to refPerf via wall-free perf difference
    const avgOffset =
      chosen.reduce((acc, s) => acc + s.offsetMs, 0) / chosen.length;
    const wallAtRef = this.nowWall() + (refPerf - this.nowPerf());

    const newServerAtRef = wallAtRef + avgOffset;
    if (this.anchorServerMs !== null && this.calibrated) {
      const predictedAtRef = this.anchorServerMs + (refPerf - this.anchorPerfMs);
      const diff = newServerAtRef - predictedAtRef;
      // Smooth moderate adjustments; jump immediately on large drift (> 400ms)
      this.anchorServerMs =
        Math.abs(diff) > 400 ? newServerAtRef : predictedAtRef + diff * 0.65;
    } else {
      this.anchorServerMs = newServerAtRef;
    }

    this.anchorPerfMs = refPerf;
    this.lastRttMs = Math.round(minRtt);
    this.lastJitterMs = Math.round(Math.max(0, medianRtt - minRtt));
    this.calibrated = true;
    this.sampleCount += valid.length;
    return this.getEstimate();
  }

  /**
   * Passive serverNow observer (events without RTT).
   * Only seeds an uncalibrated clock or recovers from massive sleep/wake jumps (> 5s).
   * Never creates an upward ratchet bias on an already-calibrated clock.
   */
  observePassiveServerNow(serverNow?: number): void {
    if (typeof serverNow !== 'number' || !Number.isFinite(serverNow)) return;
    const nowPerf = this.nowPerf();
    if (this.anchorServerMs === null) {
      this.anchorServerMs = serverNow;
      this.anchorPerfMs = nowPerf;
      return;
    }

    const predicted = this.anchorServerMs + Math.max(0, nowPerf - this.anchorPerfMs);
    const diff = serverNow - predicted;
    if (!this.calibrated && Math.abs(diff) > 2000) {
      this.anchorServerMs = serverNow;
      this.anchorPerfMs = nowPerf;
    } else if (Math.abs(diff) > 5000) {
      // Recover after device sleep / OS clock jump
      this.anchorServerMs = serverNow;
      this.anchorPerfMs = nowPerf;
      this.calibrated = false;
    }
  }
}
