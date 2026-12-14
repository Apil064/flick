import type { HostPlaybackEvent, HostTimePayload, RoomMediaState } from '../../types/watchParty';
import type { VidCorePlayerAdapter, PlayerStatus } from './playerAdapter';
import type { SyncMetricsTracker } from './syncMetrics';
import {
  SYNC_THRESHOLDS,
  computeAdaptiveRunwaySec,
  decideDriftAction,
} from './driftCorrection';

export type SyncReason = 'join' | 'resync' | 'drift' | 'host_pause' | 'reload';

export interface PlaybackSyncCallbacks {
  getRoomState: () => RoomMediaState | null;
  fetchLatestRoomState: () => Promise<RoomMediaState | null>;
  getEstimatedServerNow: () => number;
  getExpectedHostTime: (state?: RoomMediaState | null) => number;
  getNetworkRttMs: () => number;
  serverToLocalWallMs: (serverTs: number) => number;
  reportPrepLatencyMs?: (prepMs: number) => void;
  onEpisodeSync?: (season: number, episode: number) => void;
  onProgressUpdate: (timeSec: number, playing?: boolean) => void;
  onSyncStatusChange: (status: 'idle' | 'syncing' | 'synced') => void;
  onStartingTogetherChange: (active: boolean) => void;
  onDivergedChange: (diverged: boolean) => void;
  onOutOfSyncChange: (seconds: number | null) => void;
  onTriggerIframeReload: (startAtTarget: number, playing: boolean) => void;
}

export interface SyncLatencies {
  seekLatencyShort: number;
  seekLatencyLong: number;
  loadLatency: number;
  playLatency: number;
}

const SYNC_LATENCY_STORAGE_KEY = 'flick_sync_latency';

const DEFAULT_LATENCIES: SyncLatencies = {
  seekLatencyShort: 1.1,
  seekLatencyLong: 2.2,
  loadLatency: 4.5,
  playLatency: 0.15,
};

export function clampLatency(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(20, value));
}

export function clampPlayLatency(value: number): number {
  if (!Number.isFinite(value)) return 0.15;
  return Math.max(0.03, Math.min(1.8, value));
}

export function loadStoredLatencies(): SyncLatencies {
  try {
    const raw = localStorage.getItem(SYNC_LATENCY_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LATENCIES };
    const parsed = JSON.parse(raw);
    return {
      seekLatencyShort:
        typeof parsed?.seekLatencyShort === 'number'
          ? Math.max(0.4, Math.min(8, parsed.seekLatencyShort))
          : DEFAULT_LATENCIES.seekLatencyShort,
      seekLatencyLong:
        typeof parsed?.seekLatencyLong === 'number'
          ? Math.max(0.5, Math.min(10, parsed.seekLatencyLong))
          : DEFAULT_LATENCIES.seekLatencyLong,
      loadLatency:
        typeof parsed?.loadLatency === 'number'
          ? clampLatency(parsed.loadLatency)
          : DEFAULT_LATENCIES.loadLatency,
      playLatency:
        typeof parsed?.playLatency === 'number'
          ? clampPlayLatency(parsed.playLatency)
          : DEFAULT_LATENCIES.playLatency,
    };
  } catch {
    return { ...DEFAULT_LATENCIES };
  }
}

export function saveStoredLatencies(latencies: SyncLatencies): void {
  try {
    localStorage.setItem(SYNC_LATENCY_STORAGE_KEY, JSON.stringify(latencies));
  } catch {
    // ignore storage failures
  }
}

/**
 * Coordinates scheduled playback, drift correction, and adaptive runway/latency learning
 * independently of React render cycles.
 */
export class PlaybackSyncController {
  private readonly player: VidCorePlayerAdapter;
  private readonly metrics: SyncMetricsTracker;
  private readonly cb: PlaybackSyncCallbacks;

  private latencies: SyncLatencies;
  private isSyncing = false;
  private scheduledPlayActive = false;
  private scheduledPlayRunId = 0;
  private scheduledTimers: Array<ReturnType<typeof setTimeout>> = [];
  private syncedBadgeTimer: ReturnType<typeof setTimeout> | null = null;

  private suppressDivergeUntilMs = 0;
  private autoDriftCooldownUntilMs = 0;
  private lastPausedSyncTarget: number | null = null;
  private bufferingWaitCount = 0;
  private destroyed = false;

  constructor(
    player: VidCorePlayerAdapter,
    metrics: SyncMetricsTracker,
    callbacks: PlaybackSyncCallbacks
  ) {
    this.player = player;
    this.metrics = metrics;
    this.cb = callbacks;
    this.latencies = loadStoredLatencies();
    this.metrics.setEstimatedPlayLatencyMs(this.latencies.playLatency * 1000);
  }

  getLatencies(): SyncLatencies {
    return { ...this.latencies };
  }

  recordLoadDurationMs(loadMs: number): void {
    this.metrics.recordIframeLoad(loadMs);
    const loadSec = Math.max(0.5, Math.min(20, loadMs / 1000));
    this.latencies.loadLatency = clampLatency(this.latencies.loadLatency * 0.35 + loadSec * 0.65);
    saveStoredLatencies(this.latencies);
  }

  suppressDivergence(ms: number): void {
    this.suppressDivergeUntilMs = Math.max(this.suppressDivergeUntilMs, Date.now() + ms);
  }

  canEvaluateAutoDrift(): boolean {
    const now = Date.now();
    return (
      !this.isSyncing &&
      !this.scheduledPlayActive &&
      now > this.suppressDivergeUntilMs &&
      now >= this.autoDriftCooldownUntilMs
    );
  }

  isScheduledPlayActive(): boolean {
    return this.scheduledPlayActive;
  }

  isSyncingNow(): boolean {
    return this.isSyncing;
  }

  cancelScheduledPlay(): void {
    this.scheduledPlayRunId += 1;
    this.scheduledPlayActive = false;
    for (const timer of this.scheduledTimers) {
      clearTimeout(timer);
    }
    this.scheduledTimers = [];
    this.cb.onStartingTogetherChange(false);
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelScheduledPlay();
    if (this.syncedBadgeTimer) {
      clearTimeout(this.syncedBadgeTimer);
      this.syncedBadgeTimer = null;
    }
  }

  handleScheduledPlaybackEvent(
    event: HostPlaybackEvent & { estimatedDelaySec?: number },
    isHost: boolean
  ): void {
    this.cancelScheduledPlay();
    this.cb.onOutOfSyncChange(null);
    this.lastPausedSyncTarget = null;

    if (event.action === 'pause') {
      if (isHost) return;
      const snapshot: RoomMediaState = {
        ...(this.cb.getRoomState() ?? {
          tmdbId: '',
          type: 'movie',
          season: 1,
          episode: 1,
          server: 'server2',
          title: '',
          hostTime: event.time,
          playing: false,
          updatedAt: event.updatedAt,
          revision: event.revision,
        }),
        hostTime: event.time,
        playing: false,
        updatedAt: event.updatedAt,
        revision: event.revision,
      };
      void this.correctTo('host_pause', { stateSnapshot: snapshot, showBadge: false });
      return;
    }

    // Immediate paused seek (server sends no future startAt when room is paused)
    if (!event.playing || typeof event.startAt !== 'number' || event.startAt <= event.serverNow) {
      if (!event.playing) {
        if (isHost) return;
        this.suppressDivergence(2500);
        this.player.suppressHostEventsForMs(1500);
        this.player.pause();
        this.player.seekTo(event.time);
        this.cb.onProgressUpdate(event.time, false);
        return;
      }
    }

    const startAt = event.startAt ?? event.serverNow;
    const nowServer = this.cb.getEstimatedServerNow();
    const startAtLocal = this.cb.serverToLocalWallMs(startAt);

    const guardMs = Math.max(1200, startAtLocal - Date.now() + 1400);
    this.player.suppressHostEventsForMs(guardMs);
    this.suppressDivergence(guardMs + 500);
    this.autoDriftCooldownUntilMs = Math.max(
      this.autoDriftCooldownUntilMs,
      startAtLocal + 3500
    );

    // Late arrival catch-up: scheduled start already passed
    if (nowServer - startAt > 250) {
      const lateSec = (nowServer - startAt) / 1000;
      const catchupTime = Math.max(0, event.time + lateSec + this.latencies.playLatency);
      this.player.seekTo(catchupTime);
      this.player.play();
      this.isSyncing = false;
      this.cb.onStartingTogetherChange(false);
      this.cb.onProgressUpdate(catchupTime, true);
      return;
    }

    const runId = ++this.scheduledPlayRunId;
    this.scheduledPlayActive = true;
    this.isSyncing = true;
    this.cb.onStartingTogetherChange(true);

    // Prepare player at target while paused before scheduled startAt
    this.player.pause();
    this.player.seekTo(event.time);
    this.cb.onProgressUpdate(event.time, false);

    const playLeadMs = Math.round(this.latencies.playLatency * 1000);
    const targetPlayServerAt = startAt - playLeadMs;
    const msUntilPlay = Math.max(0, targetPlayServerAt - this.cb.getEstimatedServerNow());

    if (msUntilPlay > 650) {
      const precheckTimer = setTimeout(() => {
        if (this.destroyed || runId !== this.scheduledPlayRunId) return;
        void (async () => {
          const st = await this.player.getStatus(280);
          if (this.destroyed || runId !== this.scheduledPlayRunId || !st) return;
          this.cb.onProgressUpdate(st.currentTime, st.playing);
          if (Math.abs(st.currentTime - event.time) > 1.0) {
            this.player.seekTo(event.time);
          }
        })();
      }, Math.max(120, msUntilPlay - 450));
      this.scheduledTimers.push(precheckTimer);
    }

    const playTimer = setTimeout(() => {
      if (this.destroyed || runId !== this.scheduledPlayRunId) return;
      this.scheduledPlayActive = false;
      this.scheduledTimers = [];
      this.isSyncing = false;
      this.cb.onStartingTogetherChange(false);
      this.autoDriftCooldownUntilMs = Date.now() + 2000;
      this.suppressDivergence(2200);

      this.player.play();
      this.cb.onProgressUpdate(event.time, true);
    }, msUntilPlay);

    this.scheduledTimers.push(playTimer);
  }

  async handleHeartbeat(payload: HostTimePayload): Promise<void> {
    if (!this.canEvaluateAutoDrift()) return;
    const status = await this.player.getStatus(800);
    if (this.destroyed || !status || !this.canEvaluateAutoDrift()) return;

    this.cb.onProgressUpdate(status.currentTime, status.playing);

    const roomState = this.cb.getRoomState();
    const targetState: RoomMediaState = {
      ...(roomState ?? {
        tmdbId: '',
        type: 'movie',
        season: 1,
        episode: 1,
        server: 'server2',
        title: '',
        hostTime: payload.hostTime,
        playing: payload.playing,
        updatedAt: payload.updatedAt,
        revision: payload.revision,
      }),
      hostTime: payload.hostTime,
      playing: payload.playing,
      updatedAt: payload.updatedAt,
      revision: payload.revision,
      ...(payload.duration ? { duration: payload.duration } : {}),
    };

    const expectedTime = this.cb.getExpectedHostTime(targetState);
    const drift = expectedTime - status.currentTime;
    this.metrics.recordDrift(drift);

    if (!payload.playing) {
      if (Math.abs(drift) > SYNC_THRESHOLDS.AUTO_DRIFT_TRIGGER_SEC) {
        if (
          this.lastPausedSyncTarget === null ||
          Math.abs(this.lastPausedSyncTarget - payload.hostTime) > 0.25
        ) {
          this.lastPausedSyncTarget = payload.hostTime;
          this.suppressDivergence(2500);
          this.autoDriftCooldownUntilMs = Date.now() + SYNC_THRESHOLDS.AUTO_DRIFT_COOLDOWN_MS;
          this.player.seekTo(expectedTime);
          this.player.pause();
          this.cb.onProgressUpdate(expectedTime, false);
        }
      } else if (status.playing === true) {
        this.suppressDivergence(2500);
        this.player.pause();
        this.cb.onProgressUpdate(status.currentTime, false);
      }
      return;
    }

    this.lastPausedSyncTarget = null;
    if (Math.abs(drift) > SYNC_THRESHOLDS.AUTO_DRIFT_TRIGGER_SEC) {
      // Wait up to 2 consecutive heartbeats if player is actively buffering before seeking
      if (this.player.isBuffering() && this.bufferingWaitCount < 2) {
        this.bufferingWaitCount += 1;
        return;
      }
      this.bufferingWaitCount = 0;
      await this.correctTo('drift', {
        stateSnapshot: targetState,
        ownStatusOverride: status,
        showBadge: false,
      });
    } else {
      this.bufferingWaitCount = 0;
      if (status.playing === false) {
        this.suppressDivergence(2000);
        this.player.play();
      }
    }
  }

  async correctTo(
    reason: SyncReason,
    options: {
      stateSnapshot?: RoomMediaState;
      fetchFreshState?: boolean;
      ownStatusOverride?: PlayerStatus | null;
      allowReload?: boolean;
      showBadge?: boolean;
    } = {}
  ): Promise<void> {
    if (this.isSyncing || this.destroyed) return;
    const roomState = this.cb.getRoomState();
    if (!roomState) return;

    const allowReload = options.allowReload !== false;
    const showBadge = options.showBadge ?? (reason === 'resync' || reason === 'join');
    const correctionStartPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();

    this.isSyncing = true;
    this.suppressDivergence(30000);

    if (showBadge) {
      if (this.syncedBadgeTimer) {
        clearTimeout(this.syncedBadgeTimer);
        this.syncedBadgeTimer = null;
      }
      this.cb.onSyncStatusChange('syncing');
    }

    let badgeSetToSynced = false;
    let triggeredReload = false;

    try {
      let activeState = options.stateSnapshot ?? roomState;
      if (options.fetchFreshState) {
        const fetched = await this.cb.fetchLatestRoomState();
        if (this.destroyed || !fetched) return;
        activeState = fetched;
      }
      if (!activeState) return;

      if (activeState.type === 'tv') {
        this.cb.onEpisodeSync?.(activeState.season, activeState.episode);
      }

      const getLatestState = (): RoomMediaState => {
        const ctxState = this.cb.getRoomState();
        if (!ctxState) return activeState;
        return (ctxState.revision || 0) >= (activeState.revision || 0) ? ctxState : activeState;
      };

      let attempts = 0;
      let consecutiveNoReply = 0;
      let synced = false;
      let lastAbsDrift: number | null = null;

      while (attempts < SYNC_THRESHOLDS.MAX_CORRECTION_ATTEMPTS) {
        if (this.destroyed || this.scheduledPlayActive) return;
        this.suppressDivergence(30000);

        const ownStatus =
          attempts === 0 && consecutiveNoReply === 0 && options.ownStatusOverride
            ? options.ownStatusOverride
            : await this.player.getStatus(1000);

        if (this.destroyed || this.scheduledPlayActive) return;

        if (!ownStatus || !Number.isFinite(ownStatus.currentTime)) {
          consecutiveNoReply += 1;
          const reloadAfter = reason === 'join' ? 3 : 2;
          if (consecutiveNoReply >= reloadAfter) {
            if (allowReload) {
              const latest = getLatestState();
              const targetNow = this.cb.getExpectedHostTime(latest);
              const startAtTarget = Math.floor(
                targetNow + (latest.playing ? this.latencies.loadLatency : 0)
              );
              triggeredReload = true;
              this.cb.onDivergedChange(false);
              this.cb.onOutOfSyncChange(null);
              this.cb.onTriggerIframeReload(startAtTarget, Boolean(latest.playing));
            }
            return;
          }
          await new Promise((r) => setTimeout(r, 550));
          continue;
        }

        consecutiveNoReply = 0;
        this.cb.onProgressUpdate(ownStatus.currentTime, ownStatus.playing);

        const latest = getLatestState();
        const target = this.cb.getExpectedHostTime(latest);
        const drift = target - ownStatus.currentTime;
        lastAbsDrift = Math.abs(drift);
        this.metrics.recordDrift(drift);

        const decision = decideDriftAction(
          {
            driftSec: drift,
            hostPlaying: Boolean(latest.playing),
            ownPlaying: ownStatus.playing,
            isBuffering: this.player.isBuffering(),
            reason,
          },
          target
        );

        if (decision.kind === 'none') {
          synced = true;
          break;
        }

        if (decision.kind === 'toggle_play') {
          if (decision.targetPlaying) this.player.play();
          else this.player.pause();
          this.cb.onProgressUpdate(ownStatus.currentTime, decision.targetPlaying);
          synced = true;
          break;
        }

        if (decision.kind === 'pause_seek') {
          this.player.seekTo(decision.targetTime);
          this.player.pause();
          this.lastPausedSyncTarget = latest.hostTime;
          this.cb.onProgressUpdate(decision.targetTime, false);
          synced = true;
          break;
        }

        if (decision.kind === 'wait_buffering') {
          return;
        }

        // Preroll seek while paused: seek slightly ahead of host, wait for settle, press play on arrival
        const attemptIdx = attempts;
        attempts += 1;
        const emaSeekSec = this.metrics.getSnapshot().vidcore.avgSeekCompletionMs / 1000;
        const runway = computeAdaptiveRunwaySec(emaSeekSec, this.cb.getNetworkRttMs(), attemptIdx);
        const seekTarget = this.cb.getExpectedHostTime(getLatestState()) + runway;

        this.player.pause();
        this.player.seekTo(seekTarget);
        this.cb.onProgressUpdate(seekTarget, false);

        const landing = await this.player.waitForSeekLanding(seekTarget, {
          timeoutMs: SYNC_THRESHOLDS.SEEK_PREP_TIMEOUT_MS,
          isAborted: () => this.destroyed || this.scheduledPlayActive,
        });

        if (this.destroyed || this.scheduledPlayActive) return;

        if (!landing.landed) {
          consecutiveNoReply += 1;
          continue;
        }

        const prepMs = landing.elapsedMs;
        this.latencies.seekLatencyShort = clampLatency(
          this.latencies.seekLatencyShort * 0.6 + (prepMs / 1000) * 0.4
        );
        saveStoredLatencies(this.latencies);
        this.cb.reportPrepLatencyMs?.(prepMs);

        const stateAtWait = getLatestState();
        if (!stateAtWait.playing) {
          continue;
        }

        const waitSec =
          landing.actualTime -
          this.cb.getExpectedHostTime(stateAtWait) -
          this.latencies.playLatency;

        if (waitSec < -0.5) {
          // Seek took longer than runway; try one more time with wider attemptIdx runway
          continue;
        }

        if (waitSec > 0) {
          await new Promise((r) => setTimeout(r, waitSec * 1000));
          if (this.destroyed || this.scheduledPlayActive) return;
        }

        const stateAtPlay = getLatestState();
        if (!stateAtPlay.playing) continue;
        if (Math.abs(this.cb.getExpectedHostTime(stateAtPlay) - landing.actualTime) > 1.2) {
          continue;
        }

        this.player.play();
        this.cb.onProgressUpdate(landing.actualTime, true);

        // Quick 750ms verification so playLatency self-calibrates
        await new Promise((r) => setTimeout(r, 750));
        if (this.destroyed || this.scheduledPlayActive) return;

        const after = await this.player.getStatus(550);
        if (this.destroyed || this.scheduledPlayActive) return;
        if (!after) {
          consecutiveNoReply += 1;
          continue;
        }

        this.cb.onProgressUpdate(after.currentTime, after.playing);
        const stateAfter = getLatestState();
        const landingError = this.cb.getExpectedHostTime(stateAfter) - after.currentTime;
        lastAbsDrift = Math.abs(landingError);
        this.metrics.recordDrift(landingError);

        if (stateAfter.playing) {
          this.latencies.playLatency = clampPlayLatency(
            this.latencies.playLatency + landingError * 0.4
          );
          this.metrics.setEstimatedPlayLatencyMs(this.latencies.playLatency * 1000);
          saveStoredLatencies(this.latencies);
        }

        if (
          Math.abs(landingError) <= SYNC_THRESHOLDS.VERIFY_TOLERANCE_SEC &&
          after.playing === Boolean(stateAfter.playing)
        ) {
          synced = true;
          break;
        }
      }

      if (this.destroyed || this.scheduledPlayActive) return;

      const totalMs =
        (typeof performance !== 'undefined' ? performance.now() : Date.now()) - correctionStartPerf;
      this.metrics.recordCorrection(totalMs);

      if (synced) {
        this.cb.onDivergedChange(false);
        this.cb.onOutOfSyncChange(null);
        if (showBadge) {
          badgeSetToSynced = true;
          this.cb.onSyncStatusChange('synced');
          this.syncedBadgeTimer = setTimeout(() => {
            if (!this.destroyed) this.cb.onSyncStatusChange('idle');
          }, 2000);
        }
      } else if (!triggeredReload && (attempts >= SYNC_THRESHOLDS.MAX_CORRECTION_ATTEMPTS || consecutiveNoReply >= 2)) {
        this.cb.onOutOfSyncChange(lastAbsDrift ?? 0);
      }
    } finally {
      const now = Date.now();
      this.suppressDivergence(2500);
      this.autoDriftCooldownUntilMs = now + SYNC_THRESHOLDS.AUTO_DRIFT_COOLDOWN_MS;
      this.isSyncing = this.scheduledPlayActive;
      if (!this.destroyed && showBadge && !badgeSetToSynced) {
        this.cb.onSyncStatusChange('idle');
      }
    }
  }
}
