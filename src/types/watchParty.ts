export type HostPlaybackAction = 'play' | 'pause' | 'seek';

export interface RoomMediaState {
  tmdbId: string;
  type: 'movie' | 'tv';
  season: number;
  episode: number;
  server: 'server1' | 'server2';
  title: string;
  posterPath?: string;
  backdropPath?: string;
  hostTime: number;
  playing: boolean;
  updatedAt: number;
  revision: number;
  duration?: number;
}

export interface HostPlaybackEvent {
  eventId?: string;
  roomId?: string;
  revision: number;
  action: HostPlaybackAction;
  time: number;
  playing: boolean;
  updatedAt: number;
  startAt?: number;
  scheduleWindowMs?: number;
  serverNow: number;
}

export interface HostTimePayload {
  eventId?: string;
  roomId?: string;
  revision: number;
  hostTime: number;
  playing: boolean;
  updatedAt: number;
  serverNow: number;
  duration?: number;
}

export interface RoomMember {
  id: string;
  name: string;
  isHost: boolean;
  joinedAt: number;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: number;
}

export interface WatchPartyRoom {
  roomId: string;
  hostId: string;
  members: RoomMember[];
  state: RoomMediaState;
  messages: ChatMessage[];
  serverNow?: number;
}
