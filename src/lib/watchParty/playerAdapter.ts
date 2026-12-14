import type { SyncMetricsTracker } from './syncMetrics';

export interface PlayerStatus {
  currentTime: number;
  duration?: number;
  playing?: boolean;
  capturedPerfMs: number;
}

export interface WatchPartyPlayer {
  getCurrentTime(): Promise<number | null>;
  getStatus(timeoutMs?: number): Promise<PlayerStatus | null>;
  play(): void;
  pause(): void;
  seekTo(seconds: number): void;
  isReady(): boolean;
  isBuffering(): boolean;
}

export interface ParsedVidCoreEvent {
  name: string;
  currentTime?: number;
  duration?: number;
  playing?: boolean;
  capturedPerfMs: number;
  isProgrammatic: boolean;
}

export function parseVidCoreMessagePayload(
  raw: unknown,
  capturedPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
): Omit<ParsedVidCoreEvent, 'isProgrammatic'> | null {
  let msg: any = raw;
  if (typeof msg === 'string') {
    try {
      msg = JSON.parse(msg);
    } catch {
      return null;
    }
  }
  if (!msg || typeof msg !== 'object') return null;

  if (msg.type === 'PLAYER_EVENT' && msg.data && typeof msg.data === 'object') {
    const name = typeof msg.data.event === 'string' ? msg.data.event : '';
    if (!name) return null;
    return {
      name,
      currentTime: typeof msg.data.currentTime === 'number' ? msg.data.currentTime : undefined,
      duration: typeof msg.data.duration === 'number' ? msg.data.duration : undefined,
      playing:
        typeof msg.data.playing === 'boolean'
          ? msg.data.playing
          : typeof msg.data.paused === 'boolean'
            ? !msg.data.paused
            : undefined,
      capturedPerfMs,
    };
  }

  if (
    typeof msg.type === 'string' &&
    ['timeupdate', 'play', 'pause', 'seeked', 'ended', 'playerstatus'].includes(msg.type)
  ) {
    const data = msg.data && typeof msg.data === 'object' ? msg.data : msg;
    return {
      name: msg.type,
      currentTime: typeof data.currentTime === 'number' ? data.currentTime : undefined,
      duration: typeof data.duration === 'number' ? data.duration : undefined,
      playing:
        typeof data.playing === 'boolean'
          ? data.playing
          : typeof data.paused === 'boolean'
            ? !data.paused
            : undefined,
      capturedPerfMs,
    };
  }

  if (msg.event === 'playerstatus') {
    const data = msg.data && typeof msg.data === 'object' ? msg.data : msg;
    return {
      name: 'playerstatus',
      currentTime: typeof data.currentTime === 'number' ? data.currentTime : undefined,
      duration: typeof data.duration === 'number' ? data.duration : undefined,
      playing:
        typeof data.playing === 'boolean'
          ? data.playing
          : typeof data.paused === 'boolean'
            ? !data.paused
            : undefined,
      capturedPerfMs,
    };
  }

  return null;
}

interface PendingProgrammaticEcho {
  name: 'play' | 'pause' | 'seeked';
  expiresPerfMs: number;
}

export interface VidCoreAdapterOptions {
  origin: string;
  getIframeWindow: () => Window | null;
  isEnabled: () => boolean;
  metrics: SyncMetricsTracker;
  onEvent?: (event: ParsedVidCoreEvent) => void;
}

/**
 * Clean adapter around VidCore's postMessage iframe protocol.
 * Validates both origin and source window, coalesces concurrent getStatus requests,
 * tracks programmatic commands without long input lockouts, and detects buffering.
 */
export class VidCorePlayerAdapter implements WatchPartyPlayer {
  private readonly origin: string;
  private readonly getIframeWindow: () => Window | null;
  private readonly isEnabled: () => boolean;
  private readonly metrics: SyncMetricsTracker;
  private readonly onEvent?: (event: ParsedVidCoreEvent) => void;

  private ready = false;
  private knownPlaying = false;
  private knownTime = 0;
  private knownDuration = 0;
  private lastKnownTimePerfMs = 0;
  private lastAdvancePerfMs = 0;
  private commandEpoch = 0;

  private inFlightStatus: {
    epoch: number;
    promise: Promise<PlayerStatus | null>;
  } | null = null;
  private pendingStatusResolve: ((status: PlayerStatus | null) => void) | null = null;
  private pendingStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingStatusStartedPerfMs = 0;

  private pendingProgrammatic: PendingProgrammaticEcho[] = [];
  private suppressHostEventsUntilPerfMs = 0;
  private messageListener: ((event: MessageEvent) => void) | null = null;
  private seekWaiters = new Set<(status: { currentTime: number; playing?: boolean; capturedPerfMs: number }) => void>();

  constructor(options: VidCoreAdapterOptions) {
    this.origin = options.origin;
    this.getIframeWindow = options.getIframeWindow;
    this.isEnabled = options.isEnabled;
    this.metrics = options.metrics;
    this.onEvent = options.onEvent;
  }

  attach(): () => void {
    if (typeof window === 'undefined') return () => undefined;
    if (this.messageListener) {
      window.removeEventListener('message', this.messageListener);
    }
    this.messageListener = (event: MessageEvent) => this.handleWindowMessage(event);
    window.addEventListener('message', this.messageListener);
    return () => this.destroy();
  }

  destroy(): void {
    if (typeof window !== 'undefined' && this.messageListener) {
      window.removeEventListener('message', this.messageListener);
      this.messageListener = null;
    }
    this.clearInFlightStatus(null);
    this.pendingProgrammatic = [];
    this.seekWaiters.clear();
  }

  resetForReload(): void {
    this.ready = false;
    this.knownPlaying = false;
    this.knownTime = 0;
    this.knownDuration = 0;
    this.lastAdvancePerfMs = 0;
    this.commandEpoch += 1;
    this.pendingProgrammatic = [];
    this.clearInFlightStatus(null);
  }

  suppressHostEventsForMs(durationMs: number): void {
    const nowPerf = this.nowPerf();
    this.suppressHostEventsUntilPerfMs = Math.max(
      this.suppressHostEventsUntilPerfMs,
      nowPerf + Math.max(0, durationMs)
    );
  }

  isReady(): boolean {
    return this.ready;
  }

  isPlaying(): boolean {
    return this.knownPlaying;
  }

  getLastKnownTime(): number {
    return this.knownTime;
  }

  getLastKnownTimePerfMs(): number {
    return this.lastKnownTimePerfMs;
  }

  getKnownDuration(): number {
    return this.knownDuration;
  }

  isBuffering(): boolean {
    if (!this.ready || !this.knownPlaying) return false;
    const nowPerf = this.nowPerf();
    return this.lastAdvancePerfMs > 0 && nowPerf - this.lastAdvancePerfMs > 1500;
  }

  play(): void {
    this.sendCommand({ command: 'play' });
  }

  pause(): void {
    this.sendCommand({ command: 'pause' });
  }

  seekTo(seconds: number): void {
    this.sendCommand({ command: 'seek', time: Math.max(0, Number(seconds) || 0) });
  }

  async getCurrentTime(): Promise<number | null> {
    const st = await this.getStatus(800);
    return st ? st.currentTime : null;
  }

  getStatus(timeoutMs = 1000): Promise<PlayerStatus | null> {
    if (!this.isEnabled()) return Promise.resolve(null);
    const win = this.getIframeWindow();
    if (!win) return Promise.resolve(null);

    if (this.inFlightStatus && this.inFlightStatus.epoch === this.commandEpoch) {
      return this.inFlightStatus.promise;
    }

    const requestEpoch = this.commandEpoch;
    this.pendingStatusStartedPerfMs = this.nowPerf();

    const promise = new Promise<PlayerStatus | null>((resolve) => {
      this.pendingStatusResolve = (status) => {
        if (this.pendingStatusTimer) {
          clearTimeout(this.pendingStatusTimer);
          this.pendingStatusTimer = null;
        }
        this.pendingStatusResolve = null;
        this.inFlightStatus = null;
        resolve(status && requestEpoch === this.commandEpoch ? status : null);
      };

      this.pendingStatusTimer = setTimeout(() => {
        this.metrics.recordStatusResponse(null);
        this.clearInFlightStatus(null);
      }, Math.max(150, timeoutMs));

      try {
        win.postMessage({ command: 'getStatus' }, this.origin);
      } catch {
        this.clearInFlightStatus(null);
      }
    });

    this.inFlightStatus = { epoch: requestEpoch, promise };
    return promise;
  }

  /**
   * Event-driven + adaptive poll helper for VidCore paused seeks.
   * Resolves immediately if VidCore emits seeked/timeupdate near target, avoiding 1500ms dead waits.
   */
  async waitForSeekLanding(
    targetSec: number,
    options: { timeoutMs?: number; isAborted?: () => boolean } = {}
  ): Promise<{ landed: boolean; actualTime: number; elapsedMs: number }> {
    const startPerf = this.nowPerf();
    const timeoutMs = options.timeoutMs ?? 8000;
    let lastPollPos: number | null = null;
    let lastPollPerf = 0;

    return new Promise((resolve) => {
      let finished = false;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (landed: boolean, actualTime: number) => {
        if (finished) return;
        finished = true;
        if (pollTimer) clearTimeout(pollTimer);
        this.seekWaiters.delete(onPassiveSample);
        const elapsedMs = Math.max(0, this.nowPerf() - startPerf);
        if (landed) {
          this.metrics.recordSeekCompletion(elapsedMs);
        }
        resolve({ landed, actualTime, elapsedMs });
      };

      const evaluateSample = (pos: number, playing: boolean | undefined, samplePerf: number) => {
        if (finished) return;
        if (options.isAborted?.()) {
          finish(false, pos);
          return;
        }
        const dist = Math.abs(pos - targetSec);
        const isPausedHere = playing !== true;

        if (isPausedHere && dist <= 0.45) {
          finish(true, pos);
          return;
        }

        // Fast HLS keyframe settle: two paused samples >= 280ms apart within 0.06s of each other
        if (
          isPausedHere &&
          dist <= 1.25 &&
          lastPollPos !== null &&
          samplePerf - lastPollPerf >= 280 &&
          Math.abs(pos - lastPollPos) < 0.06
        ) {
          finish(true, pos);
          return;
        }

        lastPollPos = pos;
        lastPollPerf = samplePerf;
      };

      const onPassiveSample = (sample: {
        currentTime: number;
        playing?: boolean;
        capturedPerfMs: number;
      }) => {
        evaluateSample(sample.currentTime, sample.playing, sample.capturedPerfMs);
      };

      this.seekWaiters.add(onPassiveSample);

      const pollCycle = async () => {
        if (finished) return;
        if (options.isAborted?.() || this.nowPerf() - startPerf >= timeoutMs) {
          finish(false, this.knownTime || targetSec);
          return;
        }

        const st = await this.getStatus(350);
        if (finished) return;
        if (options.isAborted?.()) {
          finish(false, st?.currentTime ?? targetSec);
          return;
        }
        if (st && Number.isFinite(st.currentTime)) {
          evaluateSample(st.currentTime, st.playing, st.capturedPerfMs);
          if (finished) return;
        }

        const elapsed = this.nowPerf() - startPerf;
        if (elapsed >= timeoutMs) {
          finish(false, st?.currentTime ?? targetSec);
          return;
        }
        const nextDelay = elapsed < 1200 ? 120 : 220;
        pollTimer = setTimeout(() => void pollCycle(), nextDelay);
      };

      // First quick check after 120ms to let postMessage roundtrip settle
      pollTimer = setTimeout(() => void pollCycle(), 120);
    });
  }

  private sendCommand(
    msg: { command: 'play' | 'pause' } | { command: 'seek'; time: number }
  ): void {
    if (!this.isEnabled()) return;
    const win = this.getIframeWindow();
    if (!win) return;

    const nowPerf = this.nowPerf();
    this.commandEpoch += 1;
    // Invalidate any stale in-flight status request from before this mutation
    this.clearInFlightStatus(null);

    if (msg.command === 'play') {
      this.knownPlaying = true;
      this.pushProgrammatic('play', nowPerf + 1200);
    } else if (msg.command === 'pause') {
      this.knownPlaying = false;
      this.pushProgrammatic('pause', nowPerf + 1200);
    } else if (msg.command === 'seek') {
      this.pushProgrammatic('seeked', nowPerf + 1800);
    }

    try {
      win.postMessage(msg, this.origin);
    } catch {
      // ignore postMessage errors during iframe teardown
    }
  }

  private pushProgrammatic(name: 'play' | 'pause' | 'seeked', expiresPerfMs: number): void {
    const nowPerf = this.nowPerf();
    this.pendingProgrammatic = this.pendingProgrammatic.filter(
      (item) => item.expiresPerfMs > nowPerf
    );
    this.pendingProgrammatic.push({ name, expiresPerfMs });
  }

  private consumeProgrammatic(name: string, nowPerf: number): boolean {
    if (nowPerf <= this.suppressHostEventsUntilPerfMs) {
      return true;
    }
    this.pendingProgrammatic = this.pendingProgrammatic.filter(
      (item) => item.expiresPerfMs > nowPerf
    );
    const idx = this.pendingProgrammatic.findIndex((item) => item.name === name);
    if (idx === -1) return false;
    this.pendingProgrammatic.splice(idx, 1);
    return true;
  }

  private clearInFlightStatus(value: PlayerStatus | null): void {
    if (this.pendingStatusTimer) {
      clearTimeout(this.pendingStatusTimer);
      this.pendingStatusTimer = null;
    }
    if (this.pendingStatusResolve) {
      const resolve = this.pendingStatusResolve;
      this.pendingStatusResolve = null;
      this.inFlightStatus = null;
      resolve(value);
    } else {
      this.inFlightStatus = null;
    }
  }

  private handleWindowMessage(event: MessageEvent): void {
    if (event.origin !== this.origin) return;
    const expectedWin = this.getIframeWindow();
    if (!expectedWin || event.source !== expectedWin) return;

    const capturedPerfMs = this.nowPerf();
    const base = parseVidCoreMessagePayload(event.data, capturedPerfMs);
    if (!base) return;

    this.ready = true;

    if (
      typeof base.currentTime === 'number' &&
      Number.isFinite(base.currentTime) &&
      base.currentTime >= 0
    ) {
      if (Math.abs(base.currentTime - this.knownTime) > 0.05 || this.lastAdvancePerfMs === 0) {
        this.lastAdvancePerfMs = capturedPerfMs;
      }
      this.knownTime = base.currentTime;
      this.lastKnownTimePerfMs = capturedPerfMs;
    }

    if (typeof base.duration === 'number' && Number.isFinite(base.duration) && base.duration > 0) {
      this.knownDuration = base.duration;
    }

    if (base.name === 'play') {
      this.knownPlaying = true;
    } else if (base.name === 'pause' || base.name === 'ended') {
      this.knownPlaying = false;
    } else if (base.name === 'playerstatus') {
      if (typeof base.playing === 'boolean') {
        this.knownPlaying = base.playing;
      }
      if (this.pendingStatusResolve && this.pendingStatusStartedPerfMs > 0) {
        this.metrics.recordStatusResponse(capturedPerfMs - this.pendingStatusStartedPerfMs);
      }
      if (
        typeof base.currentTime === 'number' &&
        Number.isFinite(base.currentTime) &&
        base.currentTime >= 0
      ) {
        this.clearInFlightStatus({
          currentTime: base.currentTime,
          duration: base.duration,
          playing: base.playing,
          capturedPerfMs,
        });
      } else {
        this.clearInFlightStatus(null);
      }
    }

    if (
      (base.name === 'seeked' || base.name === 'timeupdate' || base.name === 'playerstatus') &&
      typeof base.currentTime === 'number' &&
      Number.isFinite(base.currentTime)
    ) {
      for (const waiter of this.seekWaiters) {
        waiter({
          currentTime: base.currentTime,
          playing: base.playing,
          capturedPerfMs,
        });
      }
    }

    const isProgrammatic =
      base.name === 'play' || base.name === 'pause' || base.name === 'seeked'
        ? this.consumeProgrammatic(base.name, capturedPerfMs)
        : false;

    this.onEvent?.({
      ...base,
      isProgrammatic,
    });
  }

  private nowPerf(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }
}
