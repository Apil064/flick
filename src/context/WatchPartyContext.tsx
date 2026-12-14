import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { io, Socket } from 'socket.io-client';
import { useUser, useAuth } from '@clerk/clerk-react';
import type {
  WatchPartyRoom,
  RoomMediaState,
  ChatMessage,
  HostPlaybackAction,
  HostPlaybackEvent,
  HostTimePayload,
} from '../types/watchParty';
import { ClockSynchronizer, type PingSample } from '../lib/watchParty/clockSync';
import {
  RevisionGuard,
  createEventId,
  predictHostPosition,
} from '../lib/watchParty/syncProtocol';
import {
  SyncMetricsTracker,
  type SyncDiagnosticsSnapshot,
} from '../lib/watchParty/syncMetrics';

export interface WatchPartyInitialMedia {
  tmdbId: string;
  type: 'movie' | 'tv';
  season?: number;
  episode?: number;
  server?: 'server1' | 'server2';
  title: string;
  posterPath?: string;
  backdropPath?: string;
  hostTime?: number;
  playing?: boolean;
}

export interface HostPlaybackSyncEvent extends HostPlaybackEvent {
  estimatedDelaySec: number;
}

export interface HostTimeSendOptions {
  sampleAgeMs?: number;
  duration?: number;
}

export interface HostPlaybackSendOptions {
  sampleAgeMs?: number;
}

const GUEST_CLIENT_ID_KEY = 'flick_watch_party_client_id';

function getOrCreateGuestClientId(): string {
  try {
    const existing = localStorage.getItem(GUEST_CLIENT_ID_KEY);
    if (existing) return existing;
    const uuid =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `guest-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(GUEST_CLIENT_ID_KEY, uuid);
    return uuid;
  } catch {
    return `guest-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

interface WatchPartyContextValue {
  room: WatchPartyRoom | null;
  messages: ChatMessage[];
  isHost: boolean;
  isConnected: boolean;
  clientId: string;
  socketId: string | null;
  error: string | null;
  clearError: () => void;
  createRoom: (initialState: WatchPartyInitialMedia) => Promise<{ ok: boolean; room?: WatchPartyRoom; error?: string }>;
  joinRoom: (roomId: string) => Promise<{ ok: boolean; room?: WatchPartyRoom; error?: string }>;
  leaveRoom: () => void;
  sendHostUpdate: (partialState: Partial<RoomMediaState>) => void;
  sendHostPlayback: (
    action: HostPlaybackAction,
    time: number,
    options?: HostPlaybackSendOptions
  ) => void;
  sendHostTime: (hostTime: number, playing?: boolean, options?: HostTimeSendOptions) => void;
  sendChatMessage: (text: string) => void;
  subscribeHostPlayback: (cb: (event: HostPlaybackSyncEvent) => void) => () => void;
  subscribeHostTime: (cb: (payload: HostTimePayload) => void) => () => void;
  fetchLatestRoomState: () => Promise<RoomMediaState | null>;
  getEstimatedServerNow: () => number;
  serverToLocalWallMs: (serverTs: number) => number;
  getExpectedHostTime: (state?: RoomMediaState | null) => number;
  getNetworkRttMs: () => number;
  reportPrepLatencyMs: (prepMs: number) => void;
  syncMetrics: SyncMetricsTracker;
  getSyncDiagnostics: () => SyncDiagnosticsSnapshot;
  // Modal control for MovieDetail / global triggers
  isModalOpen: boolean;
  modalInitialMedia: WatchPartyInitialMedia | null;
  onStartWatchingInRoom: (() => void) | null;
  openWatchPartyModal: (media?: WatchPartyInitialMedia | null, onStartWatching?: () => void) => void;
  closeWatchPartyModal: () => void;
}

const WatchPartyContext = createContext<WatchPartyContextValue | null>(null);

export const WatchPartyProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useUser();
  const { getToken } = useAuth();
  const socketRef = useRef<Socket | null>(null);
  const guestIdRef = useRef<string | null>(null);
  if (!guestIdRef.current) {
    guestIdRef.current = getOrCreateGuestClientId();
  }
  const clientId = user?.id || guestIdRef.current;

  const [room, setRoom] = useState<WatchPartyRoom | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isConnected, setIsConnected] = useState(false);
  const [socketId, setSocketId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalInitialMedia, setModalInitialMedia] = useState<WatchPartyInitialMedia | null>(null);
  const [onStartWatchingInRoom, setOnStartWatchingInRoom] = useState<(() => void) | null>(null);

  const roomRef = useRef<WatchPartyRoom | null>(null);
  useEffect(() => {
    roomRef.current = room;
  }, [room]);

  const clientIdRef = useRef<string>(clientId);
  useEffect(() => {
    clientIdRef.current = clientId;
  }, [clientId]);

  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);

  const clockSyncRef = useRef<ClockSynchronizer>(new ClockSynchronizer());
  const revisionGuardRef = useRef<RevisionGuard>(new RevisionGuard(256));
  const syncMetricsRef = useRef<SyncMetricsTracker>(new SyncMetricsTracker());
  const clockCalibratingRef = useRef(false);
  const activeGuardRoomIdRef = useRef<string | null>(null);
  const disconnectAtPerfRef = useRef<number | null>(null);

  const hostPlaybackListenersRef = useRef<Set<(event: HostPlaybackSyncEvent) => void>>(new Set());
  const hostTimeListenersRef = useRef<Set<(payload: HostTimePayload) => void>>(new Set());

  const syncClockMetrics = useCallback(() => {
    const est = clockSyncRef.current.getEstimate();
    syncMetricsRef.current.updateNetwork({
      rttMs: est.rttMs,
      jitterMs: est.jitterMs,
      clockOffsetMs: Math.round(est.offsetMs),
      clockUncertaintyMs: est.uncertaintyMs,
      calibrated: est.calibrated,
    });
  }, []);

  const updateClockOffset = useCallback(
    (serverNow?: number, rttMs?: number) => {
      if (typeof serverNow !== 'number' || !Number.isFinite(serverNow)) return;
      if (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0) {
        clockSyncRef.current.recordRttSample(serverNow, rttMs);
      } else {
        clockSyncRef.current.observePassiveServerNow(serverNow);
      }
      syncClockMetrics();
    },
    [syncClockMetrics]
  );

  const calibrateClock = useCallback(
    (socket: Socket) => {
      if (!socket || !socket.connected || clockCalibratingRef.current) return;
      clockCalibratingRef.current = true;
      const samples: PingSample[] = [];
      let index = 0;

      const finish = () => {
        clockCalibratingRef.current = false;
        if (samples.length > 0) {
          const est = clockSyncRef.current.applyCalibrationBurst(samples);
          syncClockMetrics();
          const activeRoomId = roomRef.current?.roomId;
          if (activeRoomId && socket.connected) {
            socket.emit('sync_telemetry', {
              roomId: activeRoomId,
              rttMs: est.rttMs,
            });
          }
        }
      };

      const sendNextPing = () => {
        if (!socket.connected || index >= 6) {
          finish();
          return;
        }

        index += 1;
        const sentPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
        let settled = false;
        const timeoutId = setTimeout(() => {
          if (settled) return;
          settled = true;
          sendNextPing();
        }, 1200);

        socket.emit('time_ping', { clientPerfMs: sentPerf }, (res: { serverNow?: number }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          const recvAt = Date.now();
          const recvPerf = typeof performance !== 'undefined' ? performance.now() : recvAt;
          const rttMs = Math.max(0, recvPerf - sentPerf);
          if (typeof res?.serverNow === 'number' && Number.isFinite(res.serverNow)) {
            const offsetMs = res.serverNow + rttMs / 2 - recvAt;
            samples.push({ offsetMs, rttMs, recordedAtPerfMs: recvPerf });
          }
          sendNextPing();
        });
      };

      sendNextPing();
    },
    [syncClockMetrics]
  );

  const getEstimatedServerNow = useCallback(() => {
    return clockSyncRef.current.getEstimatedServerNow();
  }, []);

  const serverToLocalWallMs = useCallback((serverTs: number) => {
    return clockSyncRef.current.serverToLocalWallMs(serverTs);
  }, []);

  const getExpectedHostTime = useCallback((state?: RoomMediaState | null) => {
    return predictHostPosition(state, clockSyncRef.current.getEstimatedServerNow());
  }, []);

  const getNetworkRttMs = useCallback(() => {
    return clockSyncRef.current.getEstimate().rttMs;
  }, []);

  const reportPrepLatencyMs = useCallback((prepMs: number) => {
    const activeRoomId = roomRef.current?.roomId;
    const socket = socketRef.current;
    if (!activeRoomId || !socket || !socket.connected) return;
    socket.emit('sync_telemetry', {
      roomId: activeRoomId,
      prepMs,
    });
  }, []);

  const getSyncDiagnostics = useCallback(() => {
    return syncMetricsRef.current.getSnapshot();
  }, []);

  const subscribeHostPlayback = useCallback((cb: (event: HostPlaybackSyncEvent) => void) => {
    hostPlaybackListenersRef.current.add(cb);
    return () => {
      hostPlaybackListenersRef.current.delete(cb);
    };
  }, []);

  const subscribeHostTime = useCallback((cb: (payload: HostTimePayload) => void) => {
    hostTimeListenersRef.current.add(cb);
    return () => {
      hostTimeListenersRef.current.delete(cb);
    };
  }, []);

  const getMemberName = useCallback(() => {
    if (!user) return 'Guest';
    const full = user.fullName || [user.firstName, user.lastName].filter(Boolean).join(' ');
    return (
      full ||
      user.username ||
      user.primaryEmailAddress?.emailAddress?.split('@')[0] ||
      'Member'
    );
  }, [user]);

  const syncRevisionGuardForRoom = useCallback((roomObj: WatchPartyRoom) => {
    if (activeGuardRoomIdRef.current !== roomObj.roomId) {
      activeGuardRoomIdRef.current = roomObj.roomId;
      revisionGuardRef.current.reset(roomObj.state.revision || 1);
      return true;
    }
    return revisionGuardRef.current.accept(roomObj.state.revision, undefined, {
      allowEqualRevision: true,
    });
  }, []);

  const ensureSocket = useCallback((): Socket => {
    if (socketRef.current) {
      if (!socketRef.current.connected) {
        socketRef.current.connect();
      }
      return socketRef.current;
    }

    const socket = io({
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      autoConnect: true,
      auth: (cb) => {
        getTokenRef
          .current()
          .then((token) => cb({ token: token || '' }))
          .catch(() => cb({ token: '' }));
      },
    });

    socket.on('connect', () => {
      setIsConnected(true);
      setSocketId(socket.id || null);
      setError(null);
      if (disconnectAtPerfRef.current !== null) {
        const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
        syncMetricsRef.current.recordReconnectRecovery(nowPerf - disconnectAtPerfRef.current);
        disconnectAtPerfRef.current = null;
      }

      if (roomRef.current) {
        const sentPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
        socket.emit(
          'join_room',
          {
            roomId: roomRef.current.roomId,
            clientId: clientIdRef.current,
            memberName: getMemberName(),
          },
          (res: { ok: boolean; room?: WatchPartyRoom }) => {
            if (res?.ok && res.room) {
              const recvPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
              updateClockOffset(res.room.serverNow, Math.max(0, recvPerf - sentPerf));
              revisionGuardRef.current.reset(res.room.state.revision || 1);
              activeGuardRoomIdRef.current = res.room.roomId;
              roomRef.current = res.room;
              setRoom(res.room);
              calibrateClock(socket);
            }
          }
        );
      }
    });

    socket.on('connect_error', (err) => {
      setIsConnected(false);
      if (err?.message?.toLowerCase().includes('unauthorized')) {
        setError('Please sign in to create or join a Watch Party.');
      }
    });

    socket.on('disconnect', () => {
      clockCalibratingRef.current = false;
      disconnectAtPerfRef.current =
        typeof performance !== 'undefined' ? performance.now() : Date.now();
      setIsConnected(false);
    });

    socket.on('room_state', (updatedRoom: WatchPartyRoom) => {
      updateClockOffset(updatedRoom.serverNow);
      const stateAccepted = syncRevisionGuardForRoom(updatedRoom);
      setRoom((prev) => {
        const nextRoom =
          !prev || stateAccepted
            ? updatedRoom
            : {
                ...updatedRoom,
                state: prev.state,
              };
        roomRef.current = nextRoom;
        return nextRoom;
      });
      if (Array.isArray(updatedRoom.messages)) {
        setMessages((prev) => {
          const map = new Map<string, ChatMessage>();
          for (const m of prev) map.set(m.id, m);
          for (const m of updatedRoom.messages) map.set(m.id, m);
          return Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp).slice(-100);
        });
      }
    });

    socket.on('host_update', (newState: RoomMediaState & { serverNow?: number; eventId?: string }) => {
      updateClockOffset(newState.serverNow);
      if (!revisionGuardRef.current.accept(newState.revision, newState.eventId, { allowEqualRevision: true })) {
        syncMetricsRef.current.recordDroppedEvent(
          revisionGuardRef.current.hasSeen(newState.eventId) ? 'duplicate' : 'stale'
        );
        return;
      }
      setRoom((prev) => {
        if (!prev) return prev;
        const nextRoom = {
          ...prev,
          state: {
            ...prev.state,
            ...newState,
          },
        };
        roomRef.current = nextRoom;
        return nextRoom;
      });
    });

    socket.on('host_playback', (payload: HostPlaybackEvent) => {
      updateClockOffset(payload.serverNow);
      if (!revisionGuardRef.current.accept(payload.revision, payload.eventId)) {
        syncMetricsRef.current.recordDroppedEvent(
          revisionGuardRef.current.hasSeen(payload.eventId) ? 'duplicate' : 'stale'
        );
        return;
      }

      const estimatedServerNow = clockSyncRef.current.getEstimatedServerNow();
      const estimatedDelaySec = Math.max(
        0,
        Math.min(5, (estimatedServerNow - payload.updatedAt) / 1000)
      );
      syncMetricsRef.current.recordCommandPropagation(
        Math.max(0, estimatedServerNow - payload.serverNow),
        payload.scheduleWindowMs
      );

      setRoom((prev) => {
        if (!prev) return prev;
        const nextRoom = {
          ...prev,
          state: {
            ...prev.state,
            hostTime: payload.time,
            playing: payload.playing,
            updatedAt: payload.updatedAt,
            revision: payload.revision,
          },
        };
        roomRef.current = nextRoom;
        return nextRoom;
      });

      const syncEvent: HostPlaybackSyncEvent = {
        ...payload,
        estimatedDelaySec,
      };
      hostPlaybackListenersRef.current.forEach((cb) => cb(syncEvent));
    });

    socket.on('host_time', (payload: HostTimePayload) => {
      updateClockOffset(payload.serverNow);
      if (!revisionGuardRef.current.accept(payload.revision, payload.eventId)) {
        syncMetricsRef.current.recordDroppedEvent(
          revisionGuardRef.current.hasSeen(payload.eventId) ? 'duplicate' : 'stale'
        );
        return;
      }

      syncMetricsRef.current.recordHostSampleAge(
        Math.max(0, payload.serverNow - payload.updatedAt)
      );

      setRoom((prev) => {
        if (!prev) return prev;
        const nextRoom = {
          ...prev,
          state: {
            ...prev.state,
            hostTime: payload.hostTime,
            playing: typeof payload.playing === 'boolean' ? payload.playing : prev.state.playing,
            updatedAt: payload.updatedAt,
            revision: payload.revision,
            ...(typeof payload.duration === 'number' && payload.duration > 0
              ? { duration: payload.duration }
              : {}),
          },
        };
        roomRef.current = nextRoom;
        return nextRoom;
      });
      hostTimeListenersRef.current.forEach((cb) => cb(payload));
    });

    socket.on('chat_message', (msg: ChatMessage) => {
      setMessages((prev) => {
        if (prev.some((m) => m.id === msg.id)) return prev;
        const next = [...prev, msg];
        return next.length > 100 ? next.slice(-100) : next;
      });
    });

    socket.on('chat_rate_limited', (payload: { error?: string }) => {
      if (payload?.error) {
        setError(payload.error);
      }
    });

    socketRef.current = socket;
    return socket;
  }, [updateClockOffset, calibrateClock, getMemberName, syncRevisionGuardForRoom]);

  // Periodic recalibration + recalibrate when returning to backgrounded tab
  useEffect(() => {
    if (!room?.roomId) return;
    const interval = setInterval(() => {
      const socket = socketRef.current;
      if (socket && socket.connected) {
        calibrateClock(socket);
      }
    }, 45000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        const socket = socketRef.current;
        if (socket && socket.connected) {
          calibrateClock(socket);
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [room?.roomId, calibrateClock]);

  useEffect(() => {
    return () => {
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, []);

  const createRoom = useCallback(
    (initialState: WatchPartyInitialMedia): Promise<{ ok: boolean; room?: WatchPartyRoom; error?: string }> => {
      return new Promise((resolve) => {
        setError(null);
        const socket = ensureSocket();

        const emitCreate = () => {
          const sentPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
          socket.emit(
            'create_room',
            {
              clientId: clientIdRef.current,
              memberName: getMemberName(),
              state: {
                tmdbId: initialState.tmdbId,
                type: initialState.type,
                season: initialState.season ?? 1,
                episode: initialState.episode ?? 1,
                server: 'server2',
                title: initialState.title,
                posterPath: initialState.posterPath,
                backdropPath: initialState.backdropPath,
                hostTime: initialState.hostTime ?? 0,
                playing: Boolean(initialState.playing),
              },
            },
            (res: { ok: boolean; room?: WatchPartyRoom; error?: string }) => {
              if (res?.ok && res.room) {
                const recvPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
                updateClockOffset(res.room.serverNow, Math.max(0, recvPerf - sentPerf));
                activeGuardRoomIdRef.current = res.room.roomId;
                revisionGuardRef.current.reset(res.room.state.revision || 1);
                roomRef.current = res.room;
                setRoom(res.room);
                setMessages(res.room.messages || []);
                setSocketId(socket.id || null);
                calibrateClock(socket);
                resolve({ ok: true, room: res.room });
              } else {
                const errMsg = res?.error || 'Could not create Watch Party room.';
                setError(errMsg);
                resolve({ ok: false, error: errMsg });
              }
            }
          );
        };

        if (socket.connected) {
          emitCreate();
        } else {
          const onConnectError = (err: Error) => {
            socket.off('connect', onConnect);
            const msg = err?.message?.toLowerCase().includes('unauthorized')
              ? 'Please sign in to create a Watch Party room.'
              : 'Could not connect to Watch Party server.';
            setError(msg);
            resolve({ ok: false, error: msg });
          };
          const onConnect = () => {
            socket.off('connect_error', onConnectError);
            emitCreate();
          };
          socket.once('connect', onConnect);
          socket.once('connect_error', onConnectError);
        }
      });
    },
    [ensureSocket, getMemberName, updateClockOffset, calibrateClock]
  );

  const joinRoom = useCallback(
    (rawRoomId: string): Promise<{ ok: boolean; room?: WatchPartyRoom; error?: string }> => {
      return new Promise((resolve) => {
        setError(null);
        const normalizedId = rawRoomId.trim().toUpperCase();
        if (!normalizedId) {
          const errMsg = 'Please enter a valid 6-character room code.';
          setError(errMsg);
          resolve({ ok: false, error: errMsg });
          return;
        }

        const socket = ensureSocket();

        const emitJoin = () => {
          if (roomRef.current && roomRef.current.roomId !== normalizedId) {
            socket.emit('leave_room', { roomId: roomRef.current.roomId, clientId: clientIdRef.current });
          }

          const sentPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
          socket.emit(
            'join_room',
            {
              roomId: normalizedId,
              clientId: clientIdRef.current,
              memberName: getMemberName(),
            },
            (res: { ok: boolean; room?: WatchPartyRoom; error?: string }) => {
              if (res?.ok && res.room) {
                const recvPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
                updateClockOffset(res.room.serverNow, Math.max(0, recvPerf - sentPerf));
                activeGuardRoomIdRef.current = res.room.roomId;
                revisionGuardRef.current.reset(res.room.state.revision || 1);
                roomRef.current = res.room;
                setRoom(res.room);
                setMessages(res.room.messages || []);
                setSocketId(socket.id || null);
                calibrateClock(socket);
                resolve({ ok: true, room: res.room });
              } else {
                const errMsg = res?.error || 'Room not found or has ended.';
                setError(errMsg);
                resolve({ ok: false, error: errMsg });
              }
            }
          );
        };

        if (socket.connected) {
          emitJoin();
        } else {
          const onConnectError = (err: Error) => {
            socket.off('connect', onConnect);
            const msg = err?.message?.toLowerCase().includes('unauthorized')
              ? 'Please sign in to join a Watch Party room.'
              : 'Could not connect to Watch Party server.';
            setError(msg);
            resolve({ ok: false, error: msg });
          };
          const onConnect = () => {
            socket.off('connect_error', onConnectError);
            emitJoin();
          };
          socket.once('connect', onConnect);
          socket.once('connect_error', onConnectError);
        }
      });
    },
    [ensureSocket, getMemberName, updateClockOffset, calibrateClock]
  );

  const leaveRoom = useCallback(() => {
    const current = roomRef.current;
    if (current && socketRef.current) {
      socketRef.current.emit('leave_room', { roomId: current.roomId, clientId: clientIdRef.current });
    }
    activeGuardRoomIdRef.current = null;
    revisionGuardRef.current.reset(0);
    roomRef.current = null;
    setRoom(null);
    setMessages([]);
    setError(null);
  }, []);

  const sendHostUpdate = useCallback((partialState: Partial<RoomMediaState>) => {
    const current = roomRef.current;
    const socket = socketRef.current;
    if (!current || !socket || current.hostId !== clientIdRef.current) return;

    const serverNow = clockSyncRef.current.getEstimatedServerNow();
    setRoom((prev) => {
      if (!prev) return prev;
      const nextRoom = {
        ...prev,
        state: {
          ...prev.state,
          ...partialState,
          server: 'server2' as const,
          updatedAt: serverNow,
          revision: (prev.state.revision || 1) + 1,
        },
      };
      roomRef.current = nextRoom;
      return nextRoom;
    });

    socket.emit('host_update', {
      roomId: current.roomId,
      state: partialState,
    });
  }, []);

  const sendHostPlayback = useCallback(
    (action: HostPlaybackAction, time: number, options?: HostPlaybackSendOptions) => {
      const current = roomRef.current;
      const socket = socketRef.current;
      if (!current || !socket || current.hostId !== clientIdRef.current) return;

      const cleanTime = Math.max(0, Number(time) || 0);
      const serverNow = clockSyncRef.current.getEstimatedServerNow();
      const eventId = createEventId('pb');

      setRoom((prev) => {
        if (!prev) return prev;
        const nextRoom = {
          ...prev,
          state: {
            ...prev.state,
            hostTime: cleanTime,
            playing: action === 'play' ? true : action === 'pause' ? false : prev.state.playing,
            updatedAt: action === 'pause' ? serverNow : serverNow + 700,
          },
        };
        roomRef.current = nextRoom;
        return nextRoom;
      });

      socket.emit('host_playback', {
        roomId: current.roomId,
        action,
        time: cleanTime,
        eventId,
        capturedAtServer: serverNow,
        ...(typeof options?.sampleAgeMs === 'number' ? { sampleAgeMs: options.sampleAgeMs } : {}),
      });
    },
    []
  );

  const sendHostTime = useCallback(
    (hostTime: number, playing?: boolean, options?: HostTimeSendOptions) => {
      const current = roomRef.current;
      const socket = socketRef.current;
      if (!current || !socket || current.hostId !== clientIdRef.current) return;

      const cleanTime = Math.max(0, Number(hostTime) || 0);
      const capturedAtServer = clockSyncRef.current.getEstimatedServerNow();
      const eventId = createEventId('hb');

      // Keep local host room state fresh since server excludes sender from host_time echoes
      setRoom((prev) => {
        if (!prev) return prev;
        const nextRoom = {
          ...prev,
          state: {
            ...prev.state,
            hostTime: cleanTime,
            playing: typeof playing === 'boolean' ? playing : prev.state.playing,
            updatedAt: capturedAtServer,
            ...(typeof options?.duration === 'number' && options.duration > 0
              ? { duration: options.duration }
              : {}),
          },
        };
        roomRef.current = nextRoom;
        return nextRoom;
      });

      socket.emit('host_time', {
        roomId: current.roomId,
        eventId,
        hostTime: cleanTime,
        capturedAtServer,
        ...(typeof options?.sampleAgeMs === 'number' ? { sampleAgeMs: options.sampleAgeMs } : {}),
        ...(typeof options?.duration === 'number' && options.duration > 0
          ? { duration: options.duration }
          : {}),
        ...(typeof playing === 'boolean' ? { playing } : {}),
      });
    },
    []
  );

  const fetchLatestRoomState = useCallback((): Promise<RoomMediaState | null> => {
    return new Promise((resolve) => {
      const current = roomRef.current;
      const socket = socketRef.current;
      if (!current || !socket) {
        resolve(current?.state ?? null);
        return;
      }

      const roomId = current.roomId;
      let settled = false;
      const timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(roomRef.current?.state ?? current.state);
      }, 2500);

      const emitGetState = () => {
        const sentPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
        socket.emit(
          'get_room_state',
          { roomId },
          (res: { ok?: boolean; state?: RoomMediaState; serverNow?: number }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            if (res?.ok && res.state) {
              const recvPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
              updateClockOffset(res.serverNow, Math.max(0, recvPerf - sentPerf));
              revisionGuardRef.current.accept(res.state.revision, undefined, {
                allowEqualRevision: true,
              });
              setRoom((prev) => {
                if (!prev || prev.roomId !== roomId) return prev;
                const nextRoom = {
                  ...prev,
                  state: res.state!,
                  serverNow: res.serverNow,
                };
                roomRef.current = nextRoom;
                return nextRoom;
              });
              resolve(res.state);
            } else {
              resolve(roomRef.current?.state ?? null);
            }
          }
        );
      };

      if (socket.connected) {
        emitGetState();
      } else {
        socket.connect();
        socket.once('connect', emitGetState);
      }
    });
  }, [updateClockOffset]);

  const sendChatMessage = useCallback((text: string) => {
    const current = roomRef.current;
    const socket = socketRef.current;
    const trimmed = text.trim();
    if (!current || !socket || !trimmed) return;

    socket.emit('chat_message', {
      roomId: current.roomId,
      text: trimmed,
    });
  }, []);

  const openWatchPartyModal = useCallback(
    (media: WatchPartyInitialMedia | null = null, onStartWatching?: () => void) => {
      setError(null);
      setModalInitialMedia(media);
      setOnStartWatchingInRoom(() => onStartWatching || null);
      setIsModalOpen(true);
    },
    []
  );

  const closeWatchPartyModal = useCallback(() => {
    setIsModalOpen(false);
    setError(null);
  }, []);

  const isHost = Boolean(room && clientId && room.hostId === clientId);

  return (
    <WatchPartyContext.Provider
      value={{
        room,
        messages,
        isHost,
        isConnected,
        clientId,
        socketId,
        error,
        clearError: () => setError(null),
        createRoom,
        joinRoom,
        leaveRoom,
        sendHostUpdate,
        sendHostPlayback,
        sendHostTime,
        sendChatMessage,
        subscribeHostPlayback,
        subscribeHostTime,
        fetchLatestRoomState,
        getEstimatedServerNow,
        serverToLocalWallMs,
        getExpectedHostTime,
        getNetworkRttMs,
        reportPrepLatencyMs,
        syncMetrics: syncMetricsRef.current,
        getSyncDiagnostics,
        isModalOpen,
        modalInitialMedia,
        onStartWatchingInRoom,
        openWatchPartyModal,
        closeWatchPartyModal,
      }}
    >
      {children}
    </WatchPartyContext.Provider>
  );
};

export const useWatchParty = () => {
  const ctx = useContext(WatchPartyContext);
  if (!ctx) {
    throw new Error('useWatchParty must be used within a WatchPartyProvider');
  }
  return ctx;
};
