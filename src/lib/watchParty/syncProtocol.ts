import type { RoomMediaState } from '../../types/watchParty';

export const DEFAULT_SCHEDULE_WINDOW_MS = 900;
export const MIN_SCHEDULE_WINDOW_MS = 350;
export const MAX_SCHEDULE_WINDOW_MS = 2200;

export function createEventId(prefix = 'evt'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * Predict authoritative host playback time at a given estimated server timestamp.
 * Uses server-authored `updatedAt` and clamps against known media duration when available.
 */
export function predictHostPosition(
  state: Pick<RoomMediaState, 'hostTime' | 'playing' | 'updatedAt' | 'duration'> | null | undefined,
  estimatedServerNow: number
): number {
  if (!state) return 0;
  const baseTime = Math.max(0, Number(state.hostTime) || 0);
  let expected = baseTime;
  if (state.playing) {
    const elapsedSec = Math.max(0, (estimatedServerNow - state.updatedAt) / 1000);
    expected = baseTime + elapsedSec;
  }
  if (typeof state.duration === 'number' && Number.isFinite(state.duration) && state.duration > 0) {
    expected = Math.min(state.duration, expected);
  }
  return Math.max(0, expected);
}

export interface ScheduleWindowInput {
  action: 'play' | 'pause' | 'seek';
  resultingPlaying: boolean;
  maxMemberRttMs?: number;
  expectedPlayerPrepMs?: number;
  memberCount?: number;
}

/**
 * Computes an adaptive scheduling window instead of a hardcoded 1800ms delay.
 * - Paused actions ('pause' or 'seek' while paused) execute immediately (0ms).
 * - Playing actions size the window from measured room RTT + player readiness margin.
 */
export function computeAdaptiveScheduleWindowMs(input: ScheduleWindowInput): number {
  if (input.action === 'pause' || !input.resultingPlaying) {
    return 0;
  }

  const maxRtt = clampNumber(input.maxMemberRttMs ?? 120, 10, 1600);
  const memberCount = Math.max(1, input.memberCount ?? 1);
  // Solo host with no guests doesn't need a multi-client coordination buffer beyond minimal ack safety
  if (memberCount <= 1) {
    return MIN_SCHEDULE_WINDOW_MS;
  }

  // Network propagation budget: one-way max RTT + jitter safety margin
  const networkBudgetMs = clampNumber(maxRtt * 0.75 + 140, 180, 950);
  // Player readiness budget: VidCore pause+seek+play startup margin
  const playerBudgetMs = clampNumber(input.expectedPlayerPrepMs ?? 380, 180, 1250);

  return Math.round(
    clampNumber(networkBudgetMs + playerBudgetMs, MIN_SCHEDULE_WINDOW_MS, MAX_SCHEDULE_WINDOW_MS)
  );
}

/**
 * Tracks seen event IDs and monotonically increasing revisions per room to reject
 * duplicate deliveries and stale out-of-order updates.
 */
export class RevisionGuard {
  private lastRevision = 0;
  private seenIds: Set<string> = new Set();
  private seenQueue: string[] = [];
  private readonly maxIds: number;

  constructor(maxIds = 256) {
    this.maxIds = maxIds;
  }

  reset(initialRevision = 0): void {
    this.lastRevision = Math.max(0, initialRevision);
    this.seenIds.clear();
    this.seenQueue = [];
  }

  getLastRevision(): number {
    return this.lastRevision;
  }

  hasSeen(eventId?: string): boolean {
    return Boolean(eventId && this.seenIds.has(eventId));
  }

  recordEventId(eventId?: string): boolean {
    if (!eventId) return true;
    if (this.seenIds.has(eventId)) return false;
    this.seenIds.add(eventId);
    this.seenQueue.push(eventId);
    if (this.seenQueue.length > this.maxIds) {
      const oldest = this.seenQueue.shift();
      if (oldest) this.seenIds.delete(oldest);
    }
    return true;
  }

  /**
   * Returns true if the incoming update should be accepted (newer revision and unseen eventId).
   * When allowEqualRevision is true (e.g. room_state refresh with updated members/metadata),
   * equal revisions are allowed as long as eventId was not already processed.
   */
  accept(
    revision: number | undefined,
    eventId?: string,
    options: { allowEqualRevision?: boolean } = {}
  ): boolean {
    if (eventId && this.seenIds.has(eventId)) {
      return false;
    }

    if (typeof revision === 'number' && Number.isFinite(revision)) {
      if (options.allowEqualRevision) {
        if (revision < this.lastRevision) return false;
      } else {
        if (revision <= this.lastRevision) return false;
      }
      if (revision > this.lastRevision) {
        this.lastRevision = revision;
      }
    }

    this.recordEventId(eventId);
    return true;
  }
}
