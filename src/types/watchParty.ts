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
  updatedAt: number;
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
}
