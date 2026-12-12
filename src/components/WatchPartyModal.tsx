import React, { useState, useEffect } from 'react';
import { X, Users, Copy, Check, Play, LogOut, ArrowRight, Link as LinkIcon, Info } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useNavigate } from 'react-router-dom';
import { useWatchParty } from '../context/WatchPartyContext';

function extractRoomCode(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/\/room\/([A-Za-z0-9]{4,12})/i);
  if (match?.[1]) return match[1].toUpperCase();
  return trimmed.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6);
}

export const WatchPartyModal: React.FC = () => {
  const navigate = useNavigate();
  const {
    room,
    isHost,
    error,
    clearError,
    createRoom,
    leaveRoom,
    sendHostUpdate,
    isModalOpen,
    modalInitialMedia,
    onStartWatchingInRoom,
    closeWatchPartyModal,
  } = useWatchParty();

  const [activeTab, setActiveTab] = useState<'create' | 'join'>('create');
  const [joinCode, setJoinCode] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (isModalOpen) {
      setCopied(false);
      clearError();
      setActiveTab('create');
    }
  }, [isModalOpen]);

  if (!isModalOpen) return null;

  const shareUrl = room ? `${window.location.origin}/room/${room.roomId}` : '';

  const handleCreate = async () => {
    if (!modalInitialMedia) return;
    setIsCreating(true);
    await createRoom(modalInitialMedia);
    setIsCreating(false);
  };

  const handleCopy = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback copy via temporary input
      const input = document.createElement('input');
      input.value = shareUrl;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      document.body.removeChild(input);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const code = extractRoomCode(joinCode);
    if (!code) return;
    closeWatchPartyModal();
    navigate(`/room/${code}`);
  };

  const handleOpenPlayer = () => {
    if (!room) return;
    if (
      isHost &&
      modalInitialMedia &&
      (room.state.tmdbId !== modalInitialMedia.tmdbId ||
        room.state.type !== modalInitialMedia.type)
    ) {
      sendHostUpdate({
        tmdbId: modalInitialMedia.tmdbId,
        type: modalInitialMedia.type,
        season: modalInitialMedia.season ?? 1,
        episode: modalInitialMedia.episode ?? 1,
        title: modalInitialMedia.title,
        posterPath: modalInitialMedia.posterPath,
        backdropPath: modalInitialMedia.backdropPath,
        hostTime: modalInitialMedia.hostTime ?? 0,
      });
    }
    closeWatchPartyModal();
    if (onStartWatchingInRoom) {
      onStartWatchingInRoom();
    } else {
      navigate(`/room/${room.roomId}`);
    }
  };

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-[250] bg-black/80 backdrop-blur-md flex items-center justify-center p-4"
        onClick={closeWatchPartyModal}
      >
        <motion.div
          initial={{ scale: 0.95, opacity: 0, y: 12 }}
          animate={{ scale: 1, opacity: 1, y: 0 }}
          exit={{ scale: 0.95, opacity: 0, y: 12 }}
          transition={{ duration: 0.18 }}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-lg bg-bg-primary border border-white/10 rounded-3xl shadow-2xl overflow-hidden"
        >
          {/* Header */}
          <div className="px-6 py-5 border-b border-white/10 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-accent-red/15 border border-accent-red/30 flex items-center justify-center text-accent-red">
                <Users className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-lg font-black tracking-tight text-white">Watch Party</h2>
                <p className="text-xs text-text-secondary">Watch together with friends in real time</p>
              </div>
            </div>
            <button
              onClick={closeWatchPartyModal}
              className="p-2 hover:bg-white/10 rounded-full transition-colors text-text-secondary hover:text-white"
              aria-label="Close Watch Party modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="p-6 space-y-6">
            {/* Mode Switcher Tabs */}
            <div className="grid grid-cols-2 gap-1 p-1 bg-bg-secondary rounded-xl border border-white/5">
              <button
                type="button"
                onClick={() => {
                  setActiveTab('create');
                  clearError();
                }}
                className={`py-2.5 px-4 rounded-lg text-xs font-bold uppercase tracking-wider transition-all whitespace-nowrap ${
                  activeTab === 'create'
                    ? 'bg-accent-red text-white shadow-lg'
                    : 'text-text-secondary hover:text-white'
                }`}
              >
                Create Room
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('join');
                  clearError();
                }}
                className={`py-2.5 px-4 rounded-lg text-xs font-bold uppercase tracking-wider transition-all whitespace-nowrap ${
                  activeTab === 'join'
                    ? 'bg-accent-red text-white shadow-lg'
                    : 'text-text-secondary hover:text-white'
                }`}
              >
                Join Room
              </button>
            </div>

            {error && (
              <div className="p-3 rounded-xl bg-accent-red/10 border border-accent-red/30 text-xs font-medium text-red-300">
                {error}
              </div>
            )}

            {activeTab === 'create' ? (
              room ? (
                <div className="space-y-5">
                  <div className="p-4 rounded-2xl bg-bg-secondary border border-white/10 space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-text-secondary">Room Code</span>
                      <span className="text-xs text-text-secondary tabular-nums">
                        {room.members.length} {room.members.length === 1 ? 'member' : 'members'}
                      </span>
                    </div>
                    <div className="text-3xl font-black tracking-[0.2em] text-white font-mono tabular-nums">
                      {room.roomId}
                    </div>
                    <div className="flex items-center gap-2 pt-1">
                      <div className="flex-1 flex items-center gap-2 bg-black/50 border border-white/10 rounded-xl px-3 py-2.5 min-w-0">
                        <LinkIcon className="w-4 h-4 text-text-muted shrink-0" />
                        <span className="text-xs text-text-secondary truncate select-all">
                          /room/{room.roomId}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={handleCopy}
                        className="px-4 py-2.5 bg-white text-black font-bold text-xs rounded-xl hover:bg-zinc-200 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
                      >
                        {copied ? <Check className="w-4 h-4 text-green-600" /> : <Copy className="w-4 h-4" />}
                        {copied ? 'Copied' : 'Copy Link'}
                      </button>
                    </div>
                  </div>

                  {modalInitialMedia && (
                    <div className="text-xs text-text-secondary flex items-center justify-between px-1">
                      <span className="truncate">
                        Title: <strong className="text-white">{modalInitialMedia.title}</strong>
                      </span>
                      <span className="shrink-0 ml-2">
                        {isHost ? 'You are host' : 'Member'}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={handleOpenPlayer}
                      className="flex-1 py-3.5 px-6 bg-accent-red hover:bg-red-700 text-white font-bold text-xs uppercase tracking-wider rounded-full transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      <Play className="w-4 h-4 fill-white" />
                      Open Party Player
                    </button>
                    <button
                      type="button"
                      onClick={leaveRoom}
                      className="py-3.5 px-5 bg-white/5 hover:bg-white/10 border border-white/10 text-text-secondary hover:text-white font-bold text-xs uppercase tracking-wider rounded-full transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
                    >
                      <LogOut className="w-4 h-4" />
                      Leave
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-5">
                  {modalInitialMedia && (
                    <div className="p-4 rounded-2xl bg-bg-secondary border border-white/10 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <p className="text-xs text-text-secondary">Starting Watch Party for</p>
                        <p className="text-base font-bold text-white truncate mt-0.5">
                          {modalInitialMedia.title}
                        </p>
                      </div>
                      <span className="text-xs font-semibold text-accent-red shrink-0 uppercase">
                        {modalInitialMedia.type === 'tv'
                          ? `TV · S${modalInitialMedia.season ?? 1} E${modalInitialMedia.episode ?? 1}`
                          : 'Movie'}
                      </span>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={handleCreate}
                    disabled={isCreating || !modalInitialMedia}
                    className="w-full py-3.5 px-6 bg-accent-red hover:bg-red-700 disabled:opacity-50 text-white font-bold text-xs uppercase tracking-wider rounded-full transition-colors flex items-center justify-center gap-2"
                  >
                    <Users className="w-4 h-4" />
                    {isCreating ? 'Creating Room...' : 'Create Watch Party Room'}
                  </button>
                </div>
              )
            ) : (
              <form onSubmit={handleJoinSubmit} className="space-y-4">
                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-text-secondary">
                    Enter 6-character room code or paste room link
                  </label>
                  <input
                    type="text"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value)}
                    placeholder="e.g. ABC123"
                    autoFocus
                    className="w-full bg-bg-secondary border border-white/10 rounded-xl px-4 py-3.5 text-base font-mono font-bold tracking-widest uppercase text-white focus:outline-none focus:border-accent-red transition-colors placeholder:text-text-muted placeholder:tracking-normal placeholder:font-sans placeholder:font-normal"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!extractRoomCode(joinCode)}
                  className="w-full py-3.5 px-6 bg-white text-black hover:bg-zinc-200 disabled:opacity-40 font-bold text-xs uppercase tracking-wider rounded-full transition-colors flex items-center justify-center gap-2"
                >
                  Join Watch Party
                  <ArrowRight className="w-4 h-4" />
                </button>
              </form>
            )}

            <p className="text-xs text-text-secondary">
              Watch Party uses the VidCore player so everyone stays in sync.
            </p>

            <div className="pt-3 border-t border-white/5 flex items-start gap-2.5 text-xs text-text-secondary leading-relaxed">
              <Info className="w-4 h-4 text-accent-red shrink-0 mt-0.5" />
              <p>
                For exact play/pause sync, everyone can install the VideoTogether browser extension.
              </p>
            </div>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
};
