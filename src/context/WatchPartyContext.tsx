import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { io, Socket } from 'socket.io-client';
import { useUser } from '@clerk/clerk-react';
import type { WatchPartyRoom, RoomMediaState, ChatMessage } from '../types/watchParty';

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
}

interface WatchPartyContextValue {
  room: WatchPartyRoom | null;
  messages: ChatMessage[];
  isHost: boolean;
  isConnected: boolean;
  socketId: string | null;
  error: string | null;
  clearError: () => void;
  createRoom: (initialState: WatchPartyInitialMedia) => Promise<{ ok: boolean; room?: WatchPartyRoom; error?: string }>;
  joinRoom: (roomId: string) => Promise<{ ok: boolean; room?: WatchPartyRoom; error?: string }>;
  leaveRoom: () => void;
  sendHostUpdate: (partialState: Partial<RoomMediaState>) => void;
  sendHostTime: (hostTime: number) => void;
  sendChatMessage: (text: string) => void;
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
  const socketRef = useRef<Socket | null>(null);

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
    });

    socket.on('connect', () => {
      setIsConnected(true);
      setSocketId(socket.id || null);
    });

    socket.on('disconnect', () => {
      setIsConnected(false);
    });

    socket.on('room_state', (updatedRoom: WatchPartyRoom) => {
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

    socket.on('host_update', (newState: RoomMediaState) => {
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

    socket.on('host_time', (payload: { hostTime: number; updatedAt: number }) => {
      setRoom((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          state: {
            ...prev.state,
            hostTime: payload.hostTime,
            updatedAt: payload.updatedAt,
          },
        };
      });
    });

    socket.on('chat_message', (msg: ChatMessage) => {
      setMessages((prev) => {
        if (prev.some((m) => m.id === msg.id)) return prev;
        const next = [...prev, msg];
        return next.length > 100 ? next.slice(-100) : next;
      });
    });

    socketRef.current = socket;
    return socket;
  }, []);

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
          socket.emit(
            'create_room',
            {
              memberName: getMemberName(),
              state: {
                tmdbId: initialState.tmdbId,
                type: initialState.type,
                season: initialState.season ?? 1,
                episode: initialState.episode ?? 1,
                server: initialState.server ?? 'server1',
                title: initialState.title,
                posterPath: initialState.posterPath,
                backdropPath: initialState.backdropPath,
                hostTime: initialState.hostTime ?? 0,
              },
            },
            (res: { ok: boolean; room?: WatchPartyRoom; error?: string }) => {
              if (res?.ok && res.room) {
                setRoom(res.room);
                setMessages(res.room.messages || []);
                setSocketId(socket.id || null);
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
          socket.once('connect', emitCreate);
        }
      });
    },
    [ensureSocket, getMemberName]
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
          // Leave previous room if switching
          if (roomRef.current && roomRef.current.roomId !== normalizedId) {
            socket.emit('leave_room', { roomId: roomRef.current.roomId });
          }

          socket.emit(
            'join_room',
            {
              roomId: normalizedId,
              memberName: getMemberName(),
            },
            (res: { ok: boolean; room?: WatchPartyRoom; error?: string }) => {
              if (res?.ok && res.room) {
                setRoom(res.room);
                setMessages(res.room.messages || []);
                setSocketId(socket.id || null);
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
          socket.once('connect', emitJoin);
        }
      });
    },
    [ensureSocket, getMemberName]
  );

  const leaveRoom = useCallback(() => {
    const current = roomRef.current;
    if (current && socketRef.current) {
      socketRef.current.emit('leave_room', { roomId: current.roomId });
    }
    setRoom(null);
    setMessages([]);
    setError(null);
  }, []);

  const sendHostUpdate = useCallback((partialState: Partial<RoomMediaState>) => {
    const current = roomRef.current;
    const socket = socketRef.current;
    if (!current || !socket || current.hostId !== socket.id) return;

    // Optimistic local state update
    setRoom((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        state: {
          ...prev.state,
          ...partialState,
          updatedAt: Date.now(),
        },
      };
    });

    socket.emit('host_update', {
      roomId: current.roomId,
      state: partialState,
    });
  }, []);

  const sendHostTime = useCallback((hostTime: number) => {
    const current = roomRef.current;
    const socket = socketRef.current;
    if (!current || !socket || current.hostId !== socket.id) return;

    socket.emit('host_time', {
      roomId: current.roomId,
      hostTime: Math.max(0, Math.floor(hostTime)),
    });
  }, []);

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

  const isHost = Boolean(room && socketId && room.hostId === socketId);

  return (
    <WatchPartyContext.Provider
      value={{
        room,
        messages,
        isHost,
        isConnected,
        socketId,
        error,
        clearError: () => setError(null),
        createRoom,
        joinRoom,
        leaveRoom,
        sendHostUpdate,
        sendHostTime,
        sendChatMessage,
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
