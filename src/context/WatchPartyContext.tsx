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
  sendHostPlayback: (action: HostPlaybackAction, time: number) => void;
  sendHostTime: (hostTime: number, playing?: boolean) => void;
  sendChatMessage: (text: string) => void;
  subscribeHostPlayback: (cb: (event: HostPlaybackSyncEvent) => void) => () => void;
  subscribeHostTime: (cb: (payload: HostTimePayload) => void) => () => void;
  fetchLatestRoomState: () => Promise<RoomMediaState | null>;
  getEstimatedServerNow: () => number;
  getExpectedHostTime: (state?: RoomMediaState | null) => number;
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

  const clockOffsetRef = useRef<number | null>(null);
  const clockCalibratedRef = useRef(false);
  const clockCalibratingRef = useRef(false);
  const hostPlaybackListenersRef = useRef<Set<(event: HostPlaybackSyncEvent) => void>>(new Set());
  const hostTimeListenersRef = useRef<Set<(payload: HostTimePayload) => void>>(new Set());

  const updateClockOffset = useCallback((serverNow?: number, rttMs?: number) => {
    if (typeof serverNow !== 'number' || !Number.isFinite(serverNow)) return;
    const recvTime = Date.now();
    const hasRtt = typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0;
    const oneWayCompensation = hasRtt ? rttMs / 2 : 0;
    const sampleOffset = serverNow + oneWayCompensation - recvTime;

    if (clockOffsetRef.current === null) {
      clockOffsetRef.current = sampleOffset;
      return;
    }

    if (hasRtt) {
      if (Math.abs(sampleOffset - clockOffsetRef.current) > 2000) {
        clockOffsetRef.current = sampleOffset;
      } else {
        clockOffsetRef.current = clockOffsetRef.current * 0.4 + sampleOffset * 0.6;
      }
      return;
    }

    // Without an RTT measurement, never allow a delayed packet to jump a calibrated offset
    if (!clockCalibratedRef.current && Math.abs(sampleOffset - clockOffsetRef.current) > 2000) {
      clockOffsetRef.current = sampleOffset;
    } else if (sampleOffset > clockOffsetRef.current && sampleOffset - clockOffsetRef.current < 500) {
      clockOffsetRef.current = clockOffsetRef.current * 0.5 + sampleOffset * 0.5;
    }
  }, []);

  const calibrateClock = useCallback((socket: Socket) => {
    if (!socket || !socket.connected || clockCalibratingRef.current) return;
    clockCalibratingRef.current = true;
    const samples: Array<{ offset: number; rtt: number }> = [];
    let index = 0;

    const finish = () => {
      clockCalibratingRef.current = false;
      if (samples.length > 0) {
        let best = samples[0];
        for (let i = 1; i < samples.length; i++) {
          if (samples[i].rtt < best.rtt) {
            best = samples[i];
          }
        }
        clockOffsetRef.current = best.offset;
        clockCalibratedRef.current = true;
      }
    };

    const sendNextPing = () => {
      if (!socket.connected || index >= 5) {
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
      }, 1500);

      socket.emit('time_ping', (res: { serverNow?: number }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        const recvAt = Date.now();
        const recvPerf = typeof performance !== 'undefined' ? performance.now() : recvAt;
        const rtt = Math.max(0, recvPerf - sentPerf);
        if (typeof res?.serverNow === 'number' && Number.isFinite(res.serverNow)) {
          const offset = res.serverNow + rtt / 2 - recvAt;
          samples.push({ offset, rtt });
        }
        sendNextPing();
      });
    };

    sendNextPing();
  }, []);

  const getEstimatedServerNow = useCallback(() => {
    return Date.now() + (clockOffsetRef.current ?? 0);
  }, []);

  const getExpectedHostTime = useCallback(
    (state?: RoomMediaState | null) => {
      if (!state) return 0;
      const baseTime = Math.max(0, Number(state.hostTime) || 0);
      if (!state.playing) return baseTime;
      const elapsedSec = Math.max(0, (getEstimatedServerNow() - state.updatedAt) / 1000);
      return Math.max(0, baseTime + elapsedSec);
    },
    [getEstimatedServerNow]
  );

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
      if (roomRef.current) {
        const sentAt = Date.now();
        socket.emit(
          'join_room',
          {
            roomId: roomRef.current.roomId,
            clientId: clientIdRef.current,
            memberName: getMemberName(),
          },
          (res: { ok: boolean; room?: WatchPartyRoom }) => {
            if (res?.ok && res.room) {
              updateClockOffset(res.room.serverNow, Date.now() - sentAt);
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
      clockCalibratedRef.current = false;
      setIsConnected(false);
    });

    socket.on('room_state', (updatedRoom: WatchPartyRoom) => {
      updateClockOffset(updatedRoom.serverNow);
      setRoom(updatedRoom);
      if (Array.isArray(updatedRoom.messages)) {
        setMessages((prev) => {
          const map = new Map<string, ChatMessage>();
          for (const m of prev) map.set(m.id, m);
          for (const m of updatedRoom.messages) map.set(m.id, m);
          return Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp).slice(-100);
        });
      }
    });

    socket.on('host_update', (newState: RoomMediaState & { serverNow?: number }) => {
      updateClockOffset(newState.serverNow);
      setRoom((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          state: {
            ...prev.state,
            ...newState,
          },
        };
      });
    });

    socket.on('host_playback', (payload: HostPlaybackEvent) => {
      updateClockOffset(payload.serverNow);
      const estimatedServerNow = Date.now() + (clockOffsetRef.current ?? (payload.serverNow - Date.now()));
      const estimatedDelaySec = Math.max(0, Math.min(5, (estimatedServerNow - payload.updatedAt) / 1000));

      setRoom((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          state: {
            ...prev.state,
            hostTime: payload.time,
            playing: payload.playing,
            updatedAt: payload.updatedAt,
          },
        };
      });

      const syncEvent: HostPlaybackSyncEvent = {
        ...payload,
        ...(typeof payload.startAt === 'number' ? { startAt: payload.startAt } : {}),
        estimatedDelaySec,
      };
      hostPlaybackListenersRef.current.forEach((cb) => cb(syncEvent));
    });

    socket.on('host_time', (payload: HostTimePayload) => {
      updateClockOffset(payload.serverNow);
      setRoom((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          state: {
            ...prev.state,
            hostTime: payload.hostTime,
            playing: typeof payload.playing === 'boolean' ? payload.playing : prev.state.playing,
            updatedAt: payload.updatedAt,
          },
        };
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
  }, [updateClockOffset, calibrateClock, getMemberName]);

  useEffect(() => {
    if (!room?.roomId) return;
    const interval = setInterval(() => {
      const socket = socketRef.current;
      if (socket && socket.connected) {
        calibrateClock(socket);
      }
    }, 60000);
    return () => clearInterval(interval);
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
          const sentAt = Date.now();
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
                updateClockOffset(res.room.serverNow, Date.now() - sentAt);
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

          const sentAt = Date.now();
          socket.emit(
            'join_room',
            {
              roomId: normalizedId,
              clientId: clientIdRef.current,
              memberName: getMemberName(),
            },
            (res: { ok: boolean; room?: WatchPartyRoom; error?: string }) => {
              if (res?.ok && res.room) {
                updateClockOffset(res.room.serverNow, Date.now() - sentAt);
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
    setRoom(null);
    setMessages([]);
    setError(null);
  }, []);

  const sendHostUpdate = useCallback((partialState: Partial<RoomMediaState>) => {
    const current = roomRef.current;
    const socket = socketRef.current;
    if (!current || !socket || current.hostId !== clientIdRef.current) return;

    setRoom((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        state: {
          ...prev.state,
          ...partialState,
          server: 'server2',
          updatedAt: Date.now(),
        },
      };
    });

    socket.emit('host_update', {
      roomId: current.roomId,
      state: partialState,
    });
  }, []);

  const sendHostPlayback = useCallback((action: HostPlaybackAction, time: number) => {
    const current = roomRef.current;
    const socket = socketRef.current;
    if (!current || !socket || current.hostId !== clientIdRef.current) return;

    const cleanTime = Math.max(0, Number(time) || 0);
    const serverNow = getEstimatedServerNow();

    setRoom((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        state: {
          ...prev.state,
          hostTime: cleanTime,
          playing: action === 'play' ? true : action === 'pause' ? false : prev.state.playing,
          updatedAt: action === 'pause' ? serverNow : serverNow + 1800,
        },
      };
    });

    socket.emit('host_playback', {
      roomId: current.roomId,
      action,
      time: cleanTime,
    });
  }, [getEstimatedServerNow]);

  const sendHostTime = useCallback((hostTime: number, playing?: boolean) => {
    const current = roomRef.current;
    const socket = socketRef.current;
    if (!current || !socket || current.hostId !== clientIdRef.current) return;

    const capturedAtServer = getEstimatedServerNow();
    socket.emit('host_time', {
      roomId: current.roomId,
      hostTime: Math.max(0, Number(hostTime) || 0),
      capturedAtServer,
      ...(typeof playing === 'boolean' ? { playing } : {}),
    });
  }, [getEstimatedServerNow]);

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
        const sentAt = Date.now();
        socket.emit(
          'get_room_state',
          { roomId },
          (res: { ok?: boolean; state?: RoomMediaState; serverNow?: number }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            if (res?.ok && res.state) {
              updateClockOffset(res.serverNow, Date.now() - sentAt);
              setRoom((prev) => {
                if (!prev || prev.roomId !== roomId) return prev;
                return {
                  ...prev,
                  state: res.state!,
                  serverNow: res.serverNow,
                };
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
        getExpectedHostTime,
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
