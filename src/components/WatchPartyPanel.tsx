import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  Users,
  Copy,
  Check,
  Send,
  RefreshCw,
  Crown,
  LogOut,
  Info,
  ArrowRight,
  Clock,
} from 'lucide-react';
import { motion } from 'motion/react';
import { useWatchParty, WatchPartyInitialMedia } from '../context/WatchPartyContext';

interface WatchPartyPanelProps {
  currentMedia: WatchPartyInitialMedia;
  ownTime: number;
  isMemberDiverged?: boolean;
  syncStatus?: 'idle' | 'syncing' | 'synced';
  onSyncToHost: () => void;
  onClose: () => void;
  onLeaveRoom?: () => void;
}

function formatTime(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function extractRoomCode(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/\/room\/([A-Za-z0-9]{4,12})/i);
  if (match?.[1]) return match[1].toUpperCase();
  return trimmed.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6);
}

export const WatchPartyPanel: React.FC<WatchPartyPanelProps> = ({
  currentMedia,
  ownTime,
  isMemberDiverged = false,
  syncStatus = 'idle',
  onSyncToHost,
  onClose,
  onLeaveRoom,
}) => {
  const {
    room,
    messages,
    isHost,
    clientId,
    error,
    clearError,
    createRoom,
    joinRoom,
    leaveRoom,
    sendChatMessage,
    getExpectedHostTime,
  } = useWatchParty();

  const [joinCode, setJoinCode] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [showMembers, setShowMembers] = useState(true);
  const [, setTick] = useState(0);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  useEffect(() => {
    if (!room?.state.playing) return;
    const interval = setInterval(() => {
      setTick((t) => (t + 1) % 1000000);
    }, 1000);
    return () => clearInterval(interval);
  }, [room?.state.playing]);

  const shareUrl = room ? `${window.location.origin}/room/${room.roomId}` : '';

  const handleCopy = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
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

  const handleCreate = async () => {
    setIsBusy(true);
    await createRoom(currentMedia);
    setIsBusy(false);
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = extractRoomCode(joinCode);
    if (!code) return;
    setIsBusy(true);
    await joinRoom(code);
    setIsBusy(false);
  };

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatInput.trim()) return;
    sendChatMessage(chatInput);
    setChatInput('');
  };

  const handleLeave = () => {
    leaveRoom();
    if (onLeaveRoom) onLeaveRoom();
  };

  const hostTime = room ? getExpectedHostTime(room.state) : 0;
  const driftSeconds = Math.round(hostTime - ownTime);
  const absDrift = Math.abs(driftSeconds);

  return (
    <motion.aside
      initial={{ x: '100%' }}
      animate={{ x: 0 }}
      exit={{ x: '100%' }}
      transition={{ type: 'spring', damping: 32, stiffness: 320 }}
      className="absolute right-0 top-0 bottom-0 w-full sm:w-[390px] bg-bg-primary/95 backdrop-blur-3xl border-l border-white/10 z-[170] flex flex-col shadow-[-20px_0_50px_rgba(0,0,0,0.6)] text-white"
    >
      {/* Header */}
      <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2.5">
          <Users className="w-5 h-5 text-accent-red" />
          <h3 className="text-base font-black tracking-tight uppercase">Watch Party</h3>
          {room && (
            <span className="text-xs font-mono font-bold text-accent-red tabular-nums">
              · {room.roomId}
            </span>
          )}
        </div>
        <button
          onClick={onClose}
          className="p-2 hover:bg-white/10 rounded-full transition-colors text-text-secondary hover:text-white"
          title="Collapse Watch Party"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {!room ? (
        /* Not in a room yet: Create or Join */
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {error && (
            <div className="p-3 rounded-xl bg-accent-red/10 border border-accent-red/30 text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="p-4 rounded-2xl bg-bg-secondary border border-white/10 space-y-3">
            <h4 className="text-sm font-bold text-white">Create a Room</h4>
            <p className="text-xs text-text-secondary leading-relaxed">
              Start a Watch Party for <strong className="text-white">{currentMedia.title}</strong> and share the invite link with friends.
            </p>
            <button
              type="button"
              onClick={() => {
                clearError();
                handleCreate();
              }}
              disabled={isBusy}
              className="w-full py-3 px-4 bg-accent-red hover:bg-red-700 disabled:opacity-50 text-white font-bold text-xs uppercase tracking-wider rounded-full transition-colors flex items-center justify-center gap-2"
            >
              <Users className="w-4 h-4" />
              {isBusy ? 'Creating...' : 'Create Room'}
            </button>
          </div>

          <form
            onSubmit={handleJoin}
            className="p-4 rounded-2xl bg-bg-secondary border border-white/10 space-y-3"
          >
            <h4 className="text-sm font-bold text-white">Join a Room</h4>
            <input
              type="text"
              value={joinCode}
              onChange={(e) => {
                clearError();
                setJoinCode(e.target.value);
              }}
              placeholder="Enter 6-char code (e.g. ABC123)"
              className="w-full bg-black/50 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm font-mono font-bold uppercase tracking-widest text-white focus:outline-none focus:border-accent-red placeholder:font-sans placeholder:font-normal placeholder:tracking-normal placeholder:text-text-muted"
            />
            <button
              type="submit"
              disabled={isBusy || !extractRoomCode(joinCode)}
              className="w-full py-2.5 px-4 bg-white text-black hover:bg-zinc-200 disabled:opacity-40 font-bold text-xs uppercase tracking-wider rounded-full transition-colors flex items-center justify-center gap-2"
            >
              Join Room
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>

          <div className="p-3.5 rounded-xl bg-white/5 border border-white/5 flex items-start gap-2.5 text-xs text-text-secondary leading-relaxed">
            <Info className="w-4 h-4 text-accent-red shrink-0 mt-0.5" />
            <p>
              For exact play/pause sync, everyone can install the VideoTogether browser extension.
            </p>
          </div>
        </div>
      ) : (
        /* Active Room View */
        <div className="flex-1 flex flex-col min-h-0">
          {/* Room Invite & Sync Controls */}
          <div className="p-4 border-b border-white/10 space-y-3 shrink-0 bg-bg-secondary/50">
            {/* Shareable link + copy */}
            <div className="flex items-center gap-2">
              <div className="flex-1 min-w-0 bg-black/50 border border-white/10 rounded-xl px-3 py-2 text-xs text-text-secondary truncate select-all">
                /room/{room.roomId}
              </div>
              <button
                type="button"
                onClick={handleCopy}
                className="px-3 py-2 bg-white/10 hover:bg-white/20 border border-white/10 rounded-xl text-xs font-bold text-white flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-green-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>

            {/* Host vs Own Time & Sync to Host */}
            <div className="p-3 rounded-xl bg-black/40 border border-white/10 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-1.5 text-text-secondary">
                  <Clock className="w-3.5 h-3.5 text-accent-red" />
                  <span>Host time</span>
                  <span className="font-mono font-bold text-white tabular-nums">
                    {formatTime(hostTime)}
                  </span>
                </div>
                <span className="text-text-muted" aria-hidden="true">·</span>
                <div className="flex items-center gap-1.5 text-text-secondary">
                  <span>Your time</span>
                  <span className="font-mono font-bold text-white tabular-nums">
                    {formatTime(ownTime)}
                  </span>
                </div>
              </div>

              {isHost ? (
                <div className="flex items-center justify-between text-[11px] text-text-secondary pt-0.5">
                  <span className="flex items-center gap-1.5 text-white font-semibold">
                    <Crown className="w-3.5 h-3.5 text-accent-red" />
                    You are the host
                  </span>
                  <span>
                    {room.state.playing ? 'Playing · Syncing every 2s' : 'Paused'}
                  </span>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="text-[11px] text-text-secondary tabular-nums">
                    {isMemberDiverged
                      ? 'Manual playback · Out of sync'
                      : absDrift <= 3
                        ? room.state.playing
                          ? 'In sync with host'
                          : 'Paused with host'
                        : driftSeconds > 0
                          ? `${absDrift}s behind host`
                          : `${absDrift}s ahead of host`}
                  </span>
                  <button
                    type="button"
                    onClick={onSyncToHost}
                    disabled={syncStatus === 'syncing'}
                    className={`px-3.5 py-1.5 text-white text-xs font-bold rounded-full transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                      syncStatus === 'synced'
                        ? 'bg-emerald-600'
                        : 'bg-accent-red hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed'
                    }`}
                  >
                    {syncStatus === 'synced' ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <RefreshCw className={`w-3.5 h-3.5 ${syncStatus === 'syncing' ? 'animate-spin' : ''}`} />
                    )}
                    {syncStatus === 'syncing'
                      ? 'Syncing...'
                      : syncStatus === 'synced'
                        ? 'In sync'
                        : isMemberDiverged
                          ? 'Re-sync'
                          : 'Sync to host'}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Members Collapsible Section */}
          <div className="border-b border-white/10 shrink-0">
            <button
              type="button"
              onClick={() => setShowMembers((v) => !v)}
              className="w-full px-4 py-2.5 flex items-center justify-between text-xs font-bold text-text-secondary hover:text-white transition-colors"
            >
              <span>Members ({room.members.length})</span>
              <span className="text-[11px] text-text-muted">{showMembers ? 'Hide' : 'Show'}</span>
            </button>
            {showMembers && (
              <div className="px-4 pb-3 flex flex-wrap gap-x-3 gap-y-1.5 max-h-24 overflow-y-auto">
                {room.members.map((member) => (
                  <div
                    key={member.id}
                    className="flex items-center gap-1.5 text-xs text-text-secondary"
                  >
                    {member.isHost && <Crown className="w-3 h-3 text-accent-red shrink-0" />}
                    <span className={member.id === clientId ? 'text-white font-semibold' : ''}>
                      {member.name}
                      {member.id === clientId ? ' (you)' : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Live Chat Feed */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3 min-h-0">
            {messages.length === 0 ? (
              <p className="text-xs text-text-muted text-center py-8">
                No messages yet. Say hello!
              </p>
            ) : (
              messages.map((msg) => {
                const isSystem = msg.senderId === 'system';
                const isMe = msg.senderId === clientId;
                if (isSystem) {
                  return (
                    <div key={msg.id} className="text-[11px] text-text-muted text-center py-0.5">
                      {msg.text}
                    </div>
                  );
                }
                return (
                  <div key={msg.id} className="space-y-0.5">
                    <div className="flex items-baseline gap-2 text-xs">
                      <span className={`font-bold ${isMe ? 'text-accent-red' : 'text-white'}`}>
                        {msg.senderName}
                      </span>
                      <span className="text-[10px] text-text-muted tabular-nums">
                        {new Date(msg.timestamp).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-200 leading-relaxed break-words">{msg.text}</p>
                  </div>
                );
              })
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* VideoTogether Note + Chat Input + Leave */}
          <div className="p-4 border-t border-white/10 space-y-3 shrink-0 bg-bg-primary">
            <form onSubmit={handleSendChat} className="flex items-center gap-2">
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Send a message..."
                maxLength={500}
                className="flex-1 bg-bg-secondary border border-white/10 rounded-full px-4 py-2 text-xs text-white focus:outline-none focus:border-accent-red placeholder:text-text-muted"
              />
              <button
                type="submit"
                disabled={!chatInput.trim()}
                className="p-2 bg-accent-red hover:bg-red-700 disabled:opacity-40 text-white rounded-full transition-colors shrink-0"
                aria-label="Send message"
              >
                <Send className="w-4 h-4" />
              </button>
            </form>

            <p className="text-[11px] text-text-secondary leading-snug">
              For exact play/pause sync, everyone can install the VideoTogether browser extension.
            </p>

            <button
              type="button"
              onClick={handleLeave}
              className="w-full py-2 px-4 bg-white/5 hover:bg-accent-red/20 border border-white/10 hover:border-accent-red/40 text-xs font-bold text-text-secondary hover:text-white rounded-full transition-colors flex items-center justify-center gap-1.5"
            >
              <LogOut className="w-3.5 h-3.5" />
              Leave Room
            </button>
          </div>
        </div>
      )}
    </motion.aside>
  );
};
