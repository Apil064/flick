export interface DriftDecisionInput {
  driftSec: number; // expectedHostTime - ownTime (positive = behind host)
  hostPlaying: boolean;
  ownPlaying?: boolean;
  isBuffering: boolean;
  reason: 'join' | 'resync' | 'drift' | 'host_pause' | 'reload';
}

export type DriftAction =
  | { kind: 'none' }
  | { kind: 'toggle_play'; targetPlaying: boolean }
  | { kind: 'pause_seek'; targetTime: number }
  | { kind: 'wait_buffering' }
  | { kind: 'preroll_seek' };

export const SYNC_THRESHOLDS = {
  /** Drift within this window is considered synced during steady playback (no seek needed). */
  SYNCED_TOLERANCE_SEC: 0.65,
  /** Minimum drift during heartbeat monitoring that triggers automatic correction. */
  AUTO_DRIFT_TRIGGER_SEC: 0.9,
  /** Verification acceptance window after a correction completes. */
  VERIFY_TOLERANCE_SEC: 0.65,
  /** Maximum attempts inside a single correctTo cycle. */
  MAX_CORRECTION_ATTEMPTS: 2,
  /** Maximum wait for VidCore to settle at a paused seek target before retrying/bailing. */
  SEEK_PREP_TIMEOUT_MS: 8000,
  /** Cooldown between automatic drift corrections. */
  AUTO_DRIFT_COOLDOWN_MS: 4500,
} as const;

export function decideDriftAction(
  input: DriftDecisionInput,
  expectedTargetTime: number
): DriftAction {
  const absDrift = Math.abs(input.driftSec);

  if (!input.hostPlaying) {
    if (absDrift > SYNC_THRESHOLDS.SYNCED_TOLERANCE_SEC || input.reason === 'host_pause') {
      return { kind: 'pause_seek', targetTime: Math.max(0, expectedTargetTime) };
    }
    if (input.ownPlaying === true) {
      return { kind: 'toggle_play', targetPlaying: false };
    }
    return { kind: 'none' };
  }

  // Host is playing
  if (absDrift <= SYNC_THRESHOLDS.SYNCED_TOLERANCE_SEC) {
    if (input.ownPlaying !== true) {
      return { kind: 'toggle_play', targetPlaying: true };
    }
    return { kind: 'none' };
  }

  // Avoid piling seeks onto an actively buffering player during passive drift checks
  if (input.isBuffering && input.reason === 'drift') {
    return { kind: 'wait_buffering' };
  }

  return { kind: 'preroll_seek' };
}

/**
 * Computes an adaptive paused-preroll runway (seconds ahead of host)
 * from measured VidCore seek completion latency and network RTT.
 */
export function computeAdaptiveRunwaySec(
  emaSeekCompletionSec: number,
  rttMs: number,
  attemptIndex: number
): number {
  const baseSeek = Number.isFinite(emaSeekCompletionSec) ? emaSeekCompletionSec : 1.1;
  const rttSec = Math.max(0, Math.min(1.5, (Number.isFinite(rttMs) ? rttMs : 80) / 1000));
  const safetyMargin = 0.45 + attemptIndex * 0.75;
  const raw = baseSeek + rttSec + safetyMargin;
  return Math.max(1.2, Math.min(8.5, raw));
}
