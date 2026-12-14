export interface SyncDiagnosticsSnapshot {
  network: {
    rttMs: number;
    jitterMs: number;
    clockOffsetMs: number;
    clockUncertaintyMs: number;
    calibrated: boolean;
  };
  server: {
    lastCommandPropagationMs: number | null;
    lastHostSampleAgeMs: number | null;
    lastScheduleWindowMs: number | null;
  };
  vidcore: {
    avgStatusResponseMs: number;
    lastStatusResponseMs: number | null;
    avgSeekCompletionMs: number;
    lastSeekCompletionMs: number | null;
    estimatedPlayLatencyMs: number;
    statusTimeouts: number;
  };
  loading: {
    avgIframeLoadMs: number;
    lastIframeLoadMs: number | null;
  };
  playback: {
    lastDriftSec: number | null;
    maxAbsDriftSec: number;
    correctionCount: number;
    lastCorrectionDurationMs: number | null;
    reconnectCount: number;
    lastReconnectRecoveryMs: number | null;
    staleEventsDropped: number;
    duplicateEventsDropped: number;
  };
}

export class SyncMetricsTracker {
  private network = {
    rttMs: 0,
    jitterMs: 0,
    clockOffsetMs: 0,
    clockUncertaintyMs: 0,
    calibrated: false,
  };
  private server = {
    lastCommandPropagationMs: null as number | null,
    lastHostSampleAgeMs: null as number | null,
    lastScheduleWindowMs: null as number | null,
  };
  private vidcore = {
    avgStatusResponseMs: 120,
    lastStatusResponseMs: null as number | null,
    avgSeekCompletionMs: 1100,
    lastSeekCompletionMs: null as number | null,
    estimatedPlayLatencyMs: 150,
    statusTimeouts: 0,
  };
  private loading = {
    avgIframeLoadMs: 4000,
    lastIframeLoadMs: null as number | null,
  };
  private playback = {
    lastDriftSec: null as number | null,
    maxAbsDriftSec: 0,
    correctionCount: 0,
    lastCorrectionDurationMs: null as number | null,
    reconnectCount: 0,
    lastReconnectRecoveryMs: null as number | null,
    staleEventsDropped: 0,
    duplicateEventsDropped: 0,
  };

  updateNetwork(metrics: Partial<SyncDiagnosticsSnapshot['network']>): void {
    this.network = { ...this.network, ...metrics };
    this.publishGlobal();
  }

  recordCommandPropagation(propagationMs: number, scheduleWindowMs?: number): void {
    if (Number.isFinite(propagationMs)) {
      this.server.lastCommandPropagationMs = Math.round(Math.max(0, propagationMs));
    }
    if (typeof scheduleWindowMs === 'number' && Number.isFinite(scheduleWindowMs)) {
      this.server.lastScheduleWindowMs = Math.round(Math.max(0, scheduleWindowMs));
    }
    this.publishGlobal();
  }

  recordHostSampleAge(sampleAgeMs: number): void {
    if (Number.isFinite(sampleAgeMs)) {
      this.server.lastHostSampleAgeMs = Math.round(Math.max(0, sampleAgeMs));
    }
    this.publishGlobal();
  }

  recordStatusResponse(durationMs: number | null): void {
    if (durationMs === null) {
      this.vidcore.statusTimeouts += 1;
    } else if (Number.isFinite(durationMs)) {
      const clean = Math.max(0, durationMs);
      this.vidcore.lastStatusResponseMs = Math.round(clean);
      this.vidcore.avgStatusResponseMs = Math.round(
        this.vidcore.avgStatusResponseMs * 0.7 + clean * 0.3
      );
    }
    this.publishGlobal();
  }

  recordSeekCompletion(durationMs: number): void {
    if (!Number.isFinite(durationMs)) return;
    const clean = Math.max(50, Math.min(15000, durationMs));
    this.vidcore.lastSeekCompletionMs = Math.round(clean);
    this.vidcore.avgSeekCompletionMs = Math.round(
      this.vidcore.avgSeekCompletionMs * 0.65 + clean * 0.35
    );
    this.publishGlobal();
  }

  setEstimatedPlayLatencyMs(ms: number): void {
    if (Number.isFinite(ms)) {
      this.vidcore.estimatedPlayLatencyMs = Math.round(Math.max(0, ms));
      this.publishGlobal();
    }
  }

  recordIframeLoad(durationMs: number): void {
    if (!Number.isFinite(durationMs)) return;
    const clean = Math.max(0, durationMs);
    this.loading.lastIframeLoadMs = Math.round(clean);
    this.loading.avgIframeLoadMs = Math.round(
      this.loading.avgIframeLoadMs * 0.5 + clean * 0.5
    );
    this.publishGlobal();
  }

  recordDrift(driftSec: number): void {
    if (!Number.isFinite(driftSec)) return;
    this.playback.lastDriftSec = Number(driftSec.toFixed(3));
    this.playback.maxAbsDriftSec = Number(
      Math.max(this.playback.maxAbsDriftSec, Math.abs(driftSec)).toFixed(3)
    );
    this.publishGlobal();
  }

  recordCorrection(durationMs: number): void {
    this.playback.correctionCount += 1;
    if (Number.isFinite(durationMs)) {
      this.playback.lastCorrectionDurationMs = Math.round(Math.max(0, durationMs));
    }
    this.publishGlobal();
  }

  recordReconnectRecovery(durationMs: number): void {
    this.playback.reconnectCount += 1;
    if (Number.isFinite(durationMs)) {
      this.playback.lastReconnectRecoveryMs = Math.round(Math.max(0, durationMs));
    }
    this.publishGlobal();
  }

  recordDroppedEvent(kind: 'stale' | 'duplicate'): void {
    if (kind === 'stale') this.playback.staleEventsDropped += 1;
    else this.playback.duplicateEventsDropped += 1;
    this.publishGlobal();
  }

  getSnapshot(): SyncDiagnosticsSnapshot {
    return {
      network: { ...this.network },
      server: { ...this.server },
      vidcore: { ...this.vidcore },
      loading: { ...this.loading },
      playback: { ...this.playback },
    };
  }

  private publishGlobal(): void {
    if (typeof window !== 'undefined') {
      (window as unknown as { __FLICK_SYNC_METRICS__?: SyncDiagnosticsSnapshot }).__FLICK_SYNC_METRICS__ =
        this.getSnapshot();
    }
  }
}
