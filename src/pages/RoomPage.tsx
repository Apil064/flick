import React, { useEffect, useState, useRef } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useUser } from '@clerk/clerk-react';
import { Users, ArrowRight, ChevronLeft, AlertCircle } from 'lucide-react';
import { useWatchParty } from '../context/WatchPartyContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { EmbedPlayer } from '../components/EmbedPlayer';

export const RoomPage: React.FC = () => {
  const { roomId } = useParams<{ roomId: string }>();
  const navigate = useNavigate();
  const { isLoaded } = useUser();
  const { room, joinRoom, leaveRoom, getExpectedHostTime } = useWatchParty();

  const normalizedId = (roomId || '').trim().toUpperCase();
  useDocumentTitle(normalizedId ? `Watch Party ${normalizedId}` : 'Watch Party');
  const [status, setStatus] = useState<'joining' | 'ready' | 'error'>('joining');
  const [errorText, setErrorText] = useState<string>('');
  const [initialStartTime, setInitialStartTime] = useState<number>(0);
  const [retryCode, setRetryCode] = useState('');
  const attemptedRoomRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isLoaded) return;
    if (!normalizedId) {
      setStatus('error');
      setErrorText('No room code provided.');
      return;
    }

    // Already connected to this room (e.g. host or just joined)
    if (room && room.roomId === normalizedId) {
      setInitialStartTime((prev) => (prev > 0 ? prev : Math.floor(getExpectedHostTime(room.state))));
      setStatus('ready');
      return;
    }

    if (attemptedRoomRef.current === normalizedId) return;
    attemptedRoomRef.current = normalizedId;

    setStatus('joining');
    setErrorText('');

    joinRoom(normalizedId).then((res) => {
      if (res.ok && res.room) {
        setInitialStartTime(Math.floor(getExpectedHostTime(res.room.state)));
        setStatus('ready');
      } else {
        setStatus('error');
        setErrorText(res.error || `Room "${normalizedId}" was not found or has ended.`);
      }
    });
  }, [isLoaded, normalizedId, room?.roomId, joinRoom, getExpectedHostTime]);

  const handleTryAnotherCode = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = retryCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6);
    if (!cleaned) return;
    attemptedRoomRef.current = null;
    setRetryCode('');
    navigate(`/room/${cleaned}`);
  };

  if (status === 'joining') {
    return (
      <div className="min-h-screen bg-bg-primary flex flex-col items-center justify-center p-6 text-center space-y-5">
        <div className="w-14 h-14 border-4 border-accent-red border-t-transparent rounded-full animate-spin" />
        <div className="space-y-2">
          <h1 className="text-2xl font-black tracking-tight text-white">
            Joining Watch Party <span className="text-accent-red font-mono">{normalizedId}</span>
          </h1>
          <p className="text-sm text-text-secondary">
            Connecting to the room and syncing playback details...
          </p>
        </div>
      </div>
    );
  }

  if (status === 'error' || !room) {
    return (
      <div className="min-h-screen bg-bg-primary pt-28 pb-20 px-6 flex flex-col items-center justify-center">
        <div className="w-full max-w-md bg-bg-secondary border border-white/10 rounded-3xl p-8 text-center space-y-6 shadow-2xl">
          <div className="w-14 h-14 rounded-2xl bg-accent-red/15 border border-accent-red/30 flex items-center justify-center mx-auto text-accent-red">
            <AlertCircle className="w-7 h-7" />
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-black tracking-tight text-white">Room Unavailable</h1>
            <p className="text-sm text-text-secondary">
              {errorText || 'This Watch Party room does not exist or has already ended.'}
            </p>
          </div>

          <form onSubmit={handleTryAnotherCode} className="space-y-3 pt-2">
            <input
              type="text"
              value={retryCode}
              onChange={(e) => setRetryCode(e.target.value)}
              placeholder="Enter another 6-char code"
              className="w-full bg-black/50 border border-white/10 rounded-xl px-4 py-3 text-sm font-mono font-bold uppercase tracking-widest text-white text-center focus:outline-none focus:border-accent-red placeholder:font-sans placeholder:font-normal placeholder:tracking-normal placeholder:text-text-muted"
            />
            <button
              type="submit"
              disabled={!retryCode.trim()}
              className="w-full py-3 px-6 bg-accent-red hover:bg-red-700 disabled:opacity-40 text-white font-bold text-xs uppercase tracking-wider rounded-full transition-colors flex items-center justify-center gap-2"
            >
              <Users className="w-4 h-4" />
              Join Room
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>

          <Link
            to="/"
            className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-text-secondary hover:text-white transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            Back to Home
          </Link>
        </div>
      </div>
    );
  }

  return (
    <EmbedPlayer
      tmdbId={room.state.tmdbId}
      type={room.state.type}
      season={room.state.season}
      episode={room.state.episode}
      title={room.state.title}
      posterPath={room.state.posterPath}
      backdropPath={room.state.backdropPath}
      startTime={initialStartTime}
      initialShowWatchParty={true}
      onClose={() => {
        leaveRoom();
        navigate('/');
      }}
      onLeaveRoom={() => {
        navigate('/');
      }}
    />
  );
};
