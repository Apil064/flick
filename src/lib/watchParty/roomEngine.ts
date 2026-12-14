import type {
  WatchPartyRoom,
  RoomMediaState,
  HostPlaybackAction,
  HostPlaybackEvent,
  HostTimePayload,
} from '../../types/watchParty';
import {
  RevisionGuard,
  clampNumber,
  computeAdaptiveScheduleWindowMs,
  createEventId,
} from './syncProtocol';

export interface RoomRuntimeMetadata {
  guard: RevisionGuard;
  lastPlaybackMutationAt: number;
  memberRtts: Map<string, number>; // socketId -> rttMs
  memberPrepMs: Map<string, number>; // socketId -> prepMs
}

export class WatchPartyRoomEngine {
  readonly rooms = new Map<string, WatchPartyRoom>();
  private readonly metaByRoom = new Map<string, RoomRuntimeMetadata>();

  private ensureMeta(roomId: string): RoomRuntimeMetadata {
    let meta = this.metaByRoom.get(roomId);
    if (!meta) {
      meta = {
        guard: new RevisionGuard(256),
        lastPlaybackMutationAt: 0,
        memberRtts: new Map(),
        memberPrepMs: new Map(),
      };
      this.metaByRoom.set(roomId, meta);
    }
    return meta;
  }

  deleteRoom(roomId: string): void {
    this.rooms.delete(roomId);
    this.metaByRoom.delete(roomId);
  }

  recordSocketTelemetry(
    roomId: string,
    socketId: string,
    telemetry: { rttMs?: number; prepMs?: number }
  ): void {
    if (!this.rooms.has(roomId)) return;
    const meta = this.ensureMeta(roomId);
    if (typeof telemetry.rttMs === 'number' && Number.isFinite(telemetry.rttMs)) {
      meta.memberRtts.set(socketId, clampNumber(telemetry.rttMs, 0, 5000));
    }
    if (typeof telemetry.prepMs === 'number' && Number.isFinite(telemetry.prepMs)) {
      meta.memberPrepMs.set(socketId, clampNumber(telemetry.prepMs, 100, 3000));
    }
  }

  removeSocketTelemetry(roomId: string, socketId: string): void {
    const meta = this.metaByRoom.get(roomId);
    if (!meta) return;
    meta.memberRtts.delete(socketId);
    meta.memberPrepMs.delete(socketId);
  }

  getSocketRttMs(roomId: string, socketId: string): number {
    return this.metaByRoom.get(roomId)?.memberRtts.get(socketId) ?? 80;
  }

  private getRoomMaxRttMs(roomId: string): number {
    const meta = this.metaByRoom.get(roomId);
    if (!meta || meta.memberRtts.size === 0) return 120;
    let max = 0;
    for (const rtt of meta.memberRtts.values()) {
      if (rtt > max) max = rtt;
    }
    return max || 120;
  }

  private getRoomMaxPrepMs(roomId: string): number {
    const meta = this.metaByRoom.get(roomId);
    if (!meta || meta.memberPrepMs.size === 0) return 380;
    let max = 0;
    for (const prep of meta.memberPrepMs.values()) {
      if (prep > max) max = prep;
    }
    return max || 380;
  }

  createRoom(
    roomId: string,
    hostId: string,
    hostName: string,
    partialState: Partial<RoomMediaState> | undefined,
    now = Date.now()
  ): WatchPartyRoom {
    const initialState: RoomMediaState = {
      tmdbId: String(partialState?.tmdbId || ''),
      type: partialState?.type === 'tv' ? 'tv' : 'movie',
      season: Number(partialState?.season) || 1,
      episode: Number(partialState?.episode) || 1,
      server: 'server2',
      title: String(partialState?.title || 'Untitled'),
      posterPath: partialState?.posterPath,
      backdropPath: partialState?.backdropPath,
      hostTime: Math.max(0, Number(partialState?.hostTime) || 0),
      playing: Boolean(partialState?.playing),
      updatedAt: now,
      revision: 1,
      ...(typeof partialState?.duration === 'number' && partialState.duration > 0
        ? { duration: partialState.duration }
        : {}),
    };

    const room: WatchPartyRoom = {
      roomId,
      hostId,
      members: [
        {
          id: hostId,
          name: hostName,
          isHost: true,
          joinedAt: now,
        },
      ],
      state: initialState,
      messages: [
        {
          id: `sys-${now}`,
          senderId: 'system',
          senderName: 'Watch Party',
          text: `${hostName} created room ${roomId}.`,
          timestamp: now,
        },
      ],
    };

    this.rooms.set(roomId, room);
    const meta = this.ensureMeta(roomId);
    meta.guard.reset(1);
    meta.lastPlaybackMutationAt = now;
    return room;
  }

  applyHostUpdate(
    roomId: string,
    clientId: string,
    partialState: Partial<RoomMediaState> | undefined,
    now = Date.now()
  ): { ok: true; room: WatchPartyRoom; state: RoomMediaState; eventId: string } | { ok: false } {
    const room = this.rooms.get(roomId);
    if (!room || !clientId || room.hostId !== clientId || !partialState) {
      return { ok: false };
    }

    const nextRevision = (room.state.revision || 1) + 1;
    const s = partialState;
    room.state = {
      ...room.state,
      ...(s.tmdbId !== undefined ? { tmdbId: String(s.tmdbId) } : {}),
      ...(s.type !== undefined ? { type: s.type === 'tv' ? 'tv' : 'movie' } : {}),
      ...(s.season !== undefined ? { season: Number(s.season) || 1 } : {}),
      ...(s.episode !== undefined ? { episode: Number(s.episode) || 1 } : {}),
      server: 'server2',
      ...(s.title !== undefined ? { title: String(s.title) } : {}),
      ...(s.posterPath !== undefined ? { posterPath: s.posterPath } : {}),
      ...(s.backdropPath !== undefined ? { backdropPath: s.backdropPath } : {}),
      ...(s.hostTime !== undefined ? { hostTime: Math.max(0, Number(s.hostTime) || 0) } : {}),
      ...(s.playing !== undefined ? { playing: Boolean(s.playing) } : {}),
      ...(typeof s.duration === 'number' && s.duration > 0 ? { duration: s.duration } : {}),
      updatedAt: now,
      revision: nextRevision,
    };

    const meta = this.ensureMeta(roomId);
    meta.lastPlaybackMutationAt = now;

    return {
      ok: true,
      room,
      state: room.state,
      eventId: createEventId('upd'),
    };
  }

  applyHostPlayback(
    roomId: string,
    clientId: string,
    payload: {
      action?: HostPlaybackAction;
      time?: number;
      eventId?: string;
      capturedAtServer?: number;
      sampleAgeMs?: number;
    },
    socketId: string,
    now = Date.now()
  ):
    | {
        ok: true;
        broadcastScope: 'all' | 'others';
        event: HostPlaybackEvent;
      }
    | { ok: false; reason: string } {
    const room = this.rooms.get(roomId);
    if (!room || !clientId || room.hostId !== clientId) {
      return { ok: false, reason: 'unauthorized' };
    }

    const action = payload?.action;
    if (action !== 'play' && action !== 'pause' && action !== 'seek') {
      return { ok: false, reason: 'invalid_action' };
    }

    const meta = this.ensureMeta(roomId);
    if (payload.eventId && !meta.guard.recordEventId(payload.eventId)) {
      return { ok: false, reason: 'duplicate_event' };
    }

    let time = Math.max(0, Number(payload?.time) || 0);
    if (typeof room.state.duration === 'number' && room.state.duration > 0) {
      time = Math.min(room.state.duration, time);
    }

    const resultingPlaying =
      action === 'play' ? true : action === 'pause' ? false : room.state.playing;
    const nextRevision = (room.state.revision || 1) + 1;
    const eventId = payload.eventId || createEventId('pb');

    // Scheduled synchronized start for play, or seek while playing
    if (action === 'play' || (action === 'seek' && resultingPlaying)) {
      const scheduleWindowMs = computeAdaptiveScheduleWindowMs({
        action,
        resultingPlaying: true,
        maxMemberRttMs: this.getRoomMaxRttMs(roomId),
        expectedPlayerPrepMs: this.getRoomMaxPrepMs(roomId),
        memberCount: room.members.length,
      });

      const startAt = now + scheduleWindowMs;
      room.state.hostTime = time;
      room.state.playing = true;
      room.state.updatedAt = startAt;
      room.state.revision = nextRevision;
      meta.lastPlaybackMutationAt = now;

      return {
        ok: true,
        broadcastScope: 'all',
        event: {
          eventId,
          roomId,
          revision: nextRevision,
          action,
          time,
          playing: true,
          updatedAt: startAt,
          startAt,
          scheduleWindowMs,
          serverNow: now,
        },
      };
    }

    // Immediate execution for pause OR seek while paused (no 1800ms delay)
    const sampleAge =
      typeof payload.sampleAgeMs === 'number' && Number.isFinite(payload.sampleAgeMs)
        ? clampNumber(payload.sampleAgeMs, 0, 2000)
        : 0;
    const oneWayMs = clampNumber(this.getSocketRttMs(roomId, socketId) / 2, 0, 500);
    const effectiveUpdatedAt = action === 'pause' ? now - Math.min(sampleAge + oneWayMs, 500) : now;

    room.state.hostTime = time;
    room.state.playing = resultingPlaying;
    room.state.updatedAt = effectiveUpdatedAt;
    room.state.revision = nextRevision;
    meta.lastPlaybackMutationAt = now;

    return {
      ok: true,
      broadcastScope: 'others',
      event: {
        eventId,
        roomId,
        revision: nextRevision,
        action,
        time,
        playing: resultingPlaying,
        updatedAt: effectiveUpdatedAt,
        serverNow: now,
      },
    };
  }

  applyHostTime(
    roomId: string,
    clientId: string,
    payload: {
      eventId?: string;
      hostTime?: number;
      playing?: boolean;
      duration?: number;
      capturedAtServer?: number;
      sampleAgeMs?: number;
    },
    socketId: string,
    now = Date.now()
  ): { ok: true; payload: HostTimePayload } | { ok: false; reason: string } {
    const room = this.rooms.get(roomId);
    if (!room || !clientId || room.hostId !== clientId) {
      return { ok: false, reason: 'unauthorized' };
    }

    const meta = this.ensureMeta(roomId);
    if (payload.eventId && !meta.guard.recordEventId(payload.eventId)) {
      return { ok: false, reason: 'duplicate_event' };
    }

    // Do not allow an in-flight heartbeat to clobber a scheduled start still in the future
    if (room.state.playing && room.state.updatedAt > now) {
      return { ok: false, reason: 'scheduled_start_pending' };
    }

    let sampledAt = now;
    if (typeof payload.sampleAgeMs === 'number' && Number.isFinite(payload.sampleAgeMs)) {
      const cleanAge = clampNumber(payload.sampleAgeMs, 0, 3000);
      const oneWayMs = clampNumber(this.getSocketRttMs(roomId, socketId) / 2, 0, 1000);
      sampledAt = now - cleanAge - oneWayMs;
    } else if (
      typeof payload.capturedAtServer === 'number' &&
      Number.isFinite(payload.capturedAtServer)
    ) {
      sampledAt = clampNumber(payload.capturedAtServer, now - 3500, now);
    }

    // Reject heartbeats sampled before the most recent play/pause/seek mutation
    if (sampledAt < meta.lastPlaybackMutationAt - 150) {
      return { ok: false, reason: 'stale_sample' };
    }

    let hostTime = Math.max(0, Number(payload?.hostTime) || 0);
    if (
      typeof payload.duration === 'number' &&
      Number.isFinite(payload.duration) &&
      payload.duration > 0
    ) {
      room.state.duration = payload.duration;
    }
    if (typeof room.state.duration === 'number' && room.state.duration > 0) {
      hostTime = Math.min(room.state.duration, hostTime);
    }

    const nextRevision = (room.state.revision || 1) + 1;
    room.state.hostTime = hostTime;
    if (typeof payload?.playing === 'boolean') {
      room.state.playing = payload.playing;
    }
    room.state.updatedAt = sampledAt;
    room.state.revision = nextRevision;

    return {
      ok: true,
      payload: {
        eventId: payload.eventId || createEventId('hb'),
        roomId,
        revision: nextRevision,
        hostTime: room.state.hostTime,
        playing: room.state.playing,
        updatedAt: room.state.updatedAt,
        serverNow: now,
        ...(room.state.duration ? { duration: room.state.duration } : {}),
      },
    };
  }
}
