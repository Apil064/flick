import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X, ChevronLeft, List, Play, ChevronRight, Search, ToggleLeft as Toggle, ToggleRight, Maximize, Minimize, Server, Users, RefreshCw, Check } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useMovieDetails, useTVSeason, useSaveProgress } from '../hooks/useMovies';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useWatchParty } from '../context/WatchPartyContext';
import { WatchPartyPanel } from './WatchPartyPanel';
import { isFinished } from '../utils/watchProgress';

const VIDCORE_ORIGIN = 'https://vidcore.io';
const SYNC_LATENCY_STORAGE_KEY = 'flick_sync_latency';

type SyncReason =
  | 'join'
  | 'resync'
  | 'drift'
  | 'host_pause'
  | 'reload';

interface SyncLatencies {
  seekLatencyShort: number;
  seekLatencyLong: number;
  loadLatency: number;
  playLatency: number;
}

const DEFAULT_SYNC_LATENCIES: SyncLatencies = {
  seekLatencyShort: 1.5,
  seekLatencyLong: 3,
  loadLatency: 6,
  playLatency: 0.15,
};

function clampLatency(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(20, value));
}

function clampSeekLatency(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(3, value));
}

function loadSyncLatencies(): SyncLatencies {
  try {
    const raw = localStorage.getItem(SYNC_LATENCY_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SYNC_LATENCIES };
    const parsed = JSON.parse(raw);
    return {
      seekLatencyShort:
        typeof parsed?.seekLatencyShort === 'number'
          ? clampSeekLatency(parsed.seekLatencyShort)
          : DEFAULT_SYNC_LATENCIES.seekLatencyShort,
      seekLatencyLong:
        typeof parsed?.seekLatencyLong === 'number'
          ? clampSeekLatency(parsed.seekLatencyLong)
          : DEFAULT_SYNC_LATENCIES.seekLatencyLong,
      loadLatency:
        typeof parsed?.loadLatency === 'number'
          ? clampLatency(parsed.loadLatency)
          : DEFAULT_SYNC_LATENCIES.loadLatency,
      playLatency:
        typeof parsed?.playLatency === 'number'
          ? clampSeekLatency(parsed.playLatency)
          : DEFAULT_SYNC_LATENCIES.playLatency,
    };
  } catch {
    return { ...DEFAULT_SYNC_LATENCIES };
  }
}

function saveSyncLatencies(latencies: SyncLatencies): void {
  try {
    localStorage.setItem(SYNC_LATENCY_STORAGE_KEY, JSON.stringify(latencies));
  } catch {
    // ignore storage errors
  }
}

interface ParsedVidCoreEvent {
  name: string;
  currentTime?: number;
  duration?: number;
  playing?: boolean;
}

function formatSeconds(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function parseVidCoreMessage(msg: any): ParsedVidCoreEvent | null {
  if (!msg || typeof msg !== 'object') return null;

  if (msg.type === 'PLAYER_EVENT' && msg.data && typeof msg.data === 'object') {
    const name = typeof msg.data.event === 'string' ? msg.data.event : '';
    if (!name) return null;
    return {
      name,
      currentTime: typeof msg.data.currentTime === 'number' ? msg.data.currentTime : undefined,
      duration: typeof msg.data.duration === 'number' ? msg.data.duration : undefined,
      playing:
        typeof msg.data.playing === 'boolean'
          ? msg.data.playing
          : typeof msg.data.paused === 'boolean'
            ? !msg.data.paused
            : undefined,
    };
  }

  if (
    typeof msg.type === 'string' &&
    ['timeupdate', 'play', 'pause', 'seeked', 'ended', 'playerstatus'].includes(msg.type)
  ) {
    const data = msg.data && typeof msg.data === 'object' ? msg.data : msg;
    return {
      name: msg.type,
      currentTime: typeof data.currentTime === 'number' ? data.currentTime : undefined,
      duration: typeof data.duration === 'number' ? data.duration : undefined,
      playing:
        typeof data.playing === 'boolean'
          ? data.playing
          : typeof data.paused === 'boolean'
            ? !data.paused
            : undefined,
    };
  }

  if (msg.event === 'playerstatus') {
    const data = msg.data && typeof msg.data === 'object' ? msg.data : msg;
    return {
      name: 'playerstatus',
      currentTime: typeof data.currentTime === 'number' ? data.currentTime : undefined,
      duration: typeof data.duration === 'number' ? data.duration : undefined,
      playing:
        typeof data.playing === 'boolean'
          ? data.playing
          : typeof data.paused === 'boolean'
            ? !data.paused
            : undefined,
    };
  }

  return null;
}

interface EmbedPlayerProps {
  tmdbId: string;
  type: 'movie' | 'tv';
  season?: number;
  episode?: number;
  title?: string;
  onClose: () => void;
  posterPath?: string;
  backdropPath?: string;
  startTime?: number;
  initialShowWatchParty?: boolean;
  onLeaveRoom?: () => void;
}

export const EmbedPlayer: React.FC<EmbedPlayerProps> = ({ 
  tmdbId,
  type,
  season = 1,
  episode = 1,
  title,
  onClose,
  posterPath,
  backdropPath,
  startTime = 0,
  initialShowWatchParty = false,
  onLeaveRoom,
}) => {
  const {
    room,
    isHost,
    sendHostUpdate,
    sendHostPlayback,
    sendHostTime,
    subscribeHostPlayback,
    subscribeHostTime,
    fetchLatestRoomState,
    getEstimatedServerNow,
    getExpectedHostTime,
  } = useWatchParty();

  const seekLatencyShortRef = useRef<number>(DEFAULT_SYNC_LATENCIES.seekLatencyShort);
  const seekLatencyLongRef = useRef<number>(DEFAULT_SYNC_LATENCIES.seekLatencyLong);
  const loadLatencyRef = useRef<number>(DEFAULT_SYNC_LATENCIES.loadLatency);
  const latenciesInitializedRef = useRef<boolean>(false);
  // Resync v2: runway (seconds ahead of the host we seek to while paused) and
  // how long the play command takes to actually start playback.
  const prerollRef = useRef<number>(3);
  const playLatencyRef = useRef<number>(DEFAULT_SYNC_LATENCIES.playLatency);
  if (!latenciesInitializedRef.current) {
    latenciesInitializedRef.current = true;
    const loaded = loadSyncLatencies();
    seekLatencyShortRef.current = loaded.seekLatencyShort;
    seekLatencyLongRef.current = loaded.seekLatencyLong;
    loadLatencyRef.current = loaded.loadLatency;
    playLatencyRef.current = loaded.playLatency;
  }

  const useRoomDefaults = Boolean(room && (!tmdbId || room.state.tmdbId === tmdbId));
  const [currentSeason, setCurrentSeason] = useState(useRoomDefaults ? (room?.state.season || season) : season);
  const [currentEpisode, setCurrentEpisode] = useState(useRoomDefaults ? (room?.state.episode || episode) : episode);
  const [selectedServer, setSelectedServer] = useState<'server1' | 'server2'>('server2');
  const [showEpisodeList, setShowEpisodeList] = useState(false);
  const [showWatchParty, setShowWatchParty] = useState(initialShowWatchParty);
  const [episodeSearch, setEpisodeSearch] = useState('');
  const [autoNext, setAutoNext] = useState(true);
  const [hasJoinedPlayback, setHasJoinedPlayback] = useState<boolean>(() => !room || isHost);
  const [isMemberDiverged, setIsMemberDiverged] = useState<boolean>(false);
  const [syncStartTime, setSyncStartTime] = useState<number | null>(() => {
    if (room && !isHost) {
      const base = getExpectedHostTime(room.state);
      return Math.floor(base + (room.state.playing ? loadLatencyRef.current : 0));
    }
    return null;
  });
  const [syncAutoPlay, setSyncAutoPlay] = useState<boolean | null>(() =>
    room && !isHost ? Boolean(room.state.playing) : null
  );
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'synced'>('idle');
  const [isStartingTogether, setIsStartingTogether] = useState<boolean>(false);
  const [outOfSyncSeconds, setOutOfSyncSeconds] = useState<number | null>(null);
  const [syncNonce, setSyncNonce] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [showControls, setShowControls] = useState(true);
  const [isHoveringControls, setIsHoveringControls] = useState(false);
  
  const showControlsRef = useRef(true);
  const showEpisodeListRef = useRef(showEpisodeList);
  const showWatchPartyRef = useRef(showWatchParty);
  const isHoveringControlsRef = useRef(isHoveringControls);
  const hideTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastResetRef = useRef<number>(0);

  const inRoom = Boolean(room);
  const isNonHostMember = Boolean(inRoom && !isHost);
  const activeTmdbId = inRoom && room?.state.tmdbId ? room.state.tmdbId : tmdbId;
  const activeType = inRoom && room?.state.type ? room.state.type : type;
  const activeTitle = inRoom && room?.state.title ? room.state.title : title;
  const activePosterPath = inRoom && room?.state.posterPath !== undefined ? room.state.posterPath : posterPath;
  const activeBackdropPath = inRoom && room?.state.backdropPath !== undefined ? room.state.backdropPath : backdropPath;

  const playerDocTitle = activeTitle
    ? inRoom
      ? `Watch Party · ${activeTitle}`
      : activeType === 'tv'
        ? `Watching ${activeTitle} · S${currentSeason}E${currentEpisode}`
        : `Watching ${activeTitle}`
    : null;
  useDocumentTitle(playerDocTitle);

  const roomRef = useRef(room);
  const isHostRef = useRef(isHost);
  const selectedServerRef = useRef(selectedServer);
  const isHostPlayingRef = useRef<boolean>(false);
  const isPlayerPlayingRef = useRef<boolean>(false);
  const isSyncingRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const syncedBadgeTimerRef = useRef<NodeJS.Timeout | null>(null);
  const autoDriftCooldownUntilRef = useRef<number>(0);
  const lastTimeupdateAtRef = useRef<number>(Date.now());
  const iframeLoadStartMsRef = useRef<number | null>(null);
  const nextLoadModeRef = useRef<'join' | 'reload'>('join');
  const pendingLoadMeasureRef = useRef<'join' | 'reload' | null>(null);
  const pendingLoadCorrectRef = useRef<'join' | 'reload' | null>(null);
  const statusResolversRef = useRef<Set<(status: { currentTime?: number; playing?: boolean }) => void>>(new Set());
  const hasJoinedPlaybackRef = useRef<boolean>(hasJoinedPlayback);
  const isMemberDivergedRef = useRef<boolean>(isMemberDiverged);
  const suppressMemberDivergeUntilRef = useRef<number>(Date.now() + 2500);
  const ignoreHostEventsUntilRef = useRef<number>(0);
  const scheduledPlayRunIdRef = useRef<number>(0);
  const scheduledPlayActiveRef = useRef<boolean>(false);
  const scheduledPlayTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const lastPausedSyncTargetRef = useRef<number | null>(null);
  const hostSyncStartPendingRef = useRef<boolean>(false);

  const cancelScheduledPlay = useCallback(() => {
    scheduledPlayRunIdRef.current += 1;
    scheduledPlayActiveRef.current = false;
    hostSyncStartPendingRef.current = false;
    for (const t of scheduledPlayTimersRef.current) {
      clearTimeout(t);
    }
    scheduledPlayTimersRef.current = [];
    setIsStartingTogether(false);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const loaded = loadSyncLatencies();
    seekLatencyShortRef.current = loaded.seekLatencyShort;
    seekLatencyLongRef.current = loaded.seekLatencyLong;
    loadLatencyRef.current = loaded.loadLatency;
    playLatencyRef.current = loaded.playLatency;
    return () => {
      isMountedRef.current = false;
      if (syncedBadgeTimerRef.current) {
        clearTimeout(syncedBadgeTimerRef.current);
      }
      for (const t of scheduledPlayTimersRef.current) {
        clearTimeout(t);
      }
      scheduledPlayTimersRef.current = [];
      statusResolversRef.current.clear();
    };
  }, []);

  useEffect(() => {
    roomRef.current = room;
  }, [room]);

  useEffect(() => {
    isHostRef.current = isHost;
  }, [isHost]);

  useEffect(() => {
    selectedServerRef.current = selectedServer;
  }, [selectedServer]);

  useEffect(() => {
    hasJoinedPlaybackRef.current = hasJoinedPlayback;
  }, [hasJoinedPlayback]);

  useEffect(() => {
    isMemberDivergedRef.current = isMemberDiverged;
  }, [isMemberDiverged]);

  const sendVidCoreCommand = useCallback(
    (msg: { command: 'play' | 'pause' | 'getStatus' } | { command: 'seek'; time: number }) => {
      if (selectedServerRef.current !== 'server2') return;
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      if (msg.command === 'play' || msg.command === 'pause' || msg.command === 'seek') {
        ignoreHostEventsUntilRef.current = Math.max(
          ignoreHostEventsUntilRef.current,
          Date.now() + 2500
        );
      }
      const payload =
        msg.command === 'seek'
          ? { command: 'seek', time: Math.max(0, Number(msg.time) || 0) }
          : msg;
      win.postMessage(payload, VIDCORE_ORIGIN);
    },
    []
  );

  useEffect(() => {
    showEpisodeListRef.current = showEpisodeList;
  }, [showEpisodeList]);

  useEffect(() => {
    showWatchPartyRef.current = showWatchParty;
  }, [showWatchParty]);

  useEffect(() => {
    isHoveringControlsRef.current = isHoveringControls;
  }, [isHoveringControls]);

  const resetHideTimer = () => {
    const now = Date.now();

    if (!showControlsRef.current) {
      showControlsRef.current = true;
      setShowControls(true);
    }

    if (now - lastResetRef.current > 150 || !hideTimerRef.current) {
      lastResetRef.current = now;

      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }

      if (!showEpisodeListRef.current && !showWatchPartyRef.current && !isHoveringControlsRef.current) {
        hideTimerRef.current = setTimeout(() => {
          showControlsRef.current = false;
          setShowControls(false);
        }, 2800);
      }
    }
  };

  useEffect(() => {
    resetHideTimer();
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, [showEpisodeList, showWatchParty, isHoveringControls, isFullscreen]);

  useEffect(() => {
    const handleActivity = () => {
      resetHideTimer();
    };

    window.addEventListener('mousemove', handleActivity, { passive: true });
    window.addEventListener('pointermove', handleActivity, { passive: true });
    window.addEventListener('touchstart', handleActivity, { passive: true });
    window.addEventListener('keydown', handleActivity, { passive: true });

    return () => {
      window.removeEventListener('mousemove', handleActivity);
      window.removeEventListener('pointermove', handleActivity);
      window.removeEventListener('touchstart', handleActivity);
      window.removeEventListener('keydown', handleActivity);
    };
  }, []);

  const toggleFullscreen = async () => {
    try {
      const doc = document as any;
      const elem = (containerRef.current || document.documentElement) as any;

      const isFull = !!(
        document.fullscreenElement ||
        doc.webkitFullscreenElement ||
        doc.mozFullScreenElement ||
        doc.msFullscreenElement
      );

      if (!isFull) {
        if (elem.requestFullscreen) {
          await elem.requestFullscreen();
        } else if (elem.webkitRequestFullscreen) {
          await elem.webkitRequestFullscreen();
        } else if (elem.mozRequestFullScreen) {
          await elem.mozRequestFullScreen();
        } else if (elem.msRequestFullscreen) {
          await elem.msRequestFullscreen();
        }
      } else {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        } else if (doc.mozCancelFullScreen) {
          await doc.mozCancelFullScreen();
        } else if (doc.msExitFullscreen) {
          await doc.msExitFullscreen();
        }
      }
    } catch (err) {
      console.warn('Fullscreen toggle failed:', err);
    }
  };

  useEffect(() => {
    const handleFullscreenChange = () => {
      const doc = document as any;
      const isFull = !!(document.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || doc.msFullscreenElement);
      setIsFullscreen(isFull);
      resetHideTimer();
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('mozfullscreenchange', handleFullscreenChange);
    document.addEventListener('MSFullscreenChange', handleFullscreenChange);

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.removeEventListener('mozfullscreenchange', handleFullscreenChange);
      document.removeEventListener('MSFullscreenChange', handleFullscreenChange);
    };
  }, []);
  
  const { data: details } = useMovieDetails(activeType, activeTmdbId);
  const { data: seasonDetails } = useTVSeason(activeTmdbId, currentSeason);
  const { mutate: saveProgress } = useSaveProgress();
  const [localProgress, setLocalProgress] = useState(startTime);
  const [localDuration, setLocalDuration] = useState(0);
  
  const progressRef = useRef(startTime);
  const durationRef = useRef(0);

  const getCleanPath = (path?: string) => {
    if (!path) return '';
    return path
      .replace('https://image.tmdb.org/t/p/w500', '')
      .replace('https://image.tmdb.org/t/p/original', '')
      .replace('https://image.tmdb.org/t/p/w780', '');
  };

  // If the host launches EmbedPlayer for a new title while already hosting a room, broadcast the change
  useEffect(() => {
    if (!room || !isHost || !tmdbId) return;
    if (
      room.state.tmdbId !== tmdbId ||
      room.state.type !== type ||
      (type === 'tv' && (room.state.season !== season || room.state.episode !== episode))
    ) {
      sendHostUpdate({
        tmdbId,
        type,
        season,
        episode,
        title: title || 'Untitled',
        posterPath,
        backdropPath,
        hostTime: startTime,
      });
    }
  }, [tmdbId, type, season, episode]);

  const wasInRoomRef = useRef<boolean>(Boolean(room));
  const prevRoomMediaKeyRef = useRef<string | null>(
    room ? `${room.state.tmdbId}-${room.state.type}-${room.state.season}-${room.state.episode}` : null
  );

  // Ensure VidCore (server2) is active when entering a Watch Party room and remains default on leave
  useEffect(() => {
    const isInRoomNow = Boolean(room);
    if (isInRoomNow && !wasInRoomRef.current && room) {
      if (isHost) {
        setHasJoinedPlayback(true);
        setIsMemberDiverged(false);
        if (selectedServer === 'server1') {
          const resumeTime = progressRef.current > 0 ? progressRef.current : startTime;
          if (resumeTime > 0) {
            setSyncStartTime(Math.floor(resumeTime));
            setSyncNonce((n) => n + 1);
          } else {
            setSyncStartTime(null);
          }
          isHostPlayingRef.current = false;
        }
      } else {
        const expected = getExpectedHostTime(room.state);
        const startWithLead = Math.floor(
          expected + (room.state.playing ? loadLatencyRef.current : 0)
        );
        setHasJoinedPlayback(false);
        setIsMemberDiverged(false);
        nextLoadModeRef.current = 'join';
        setSyncAutoPlay(Boolean(room.state.playing));
        setSyncStartTime(startWithLead);
        setSyncNonce((n) => n + 1);
        progressRef.current = expected;
        setLocalProgress(expected);
        suppressMemberDivergeUntilRef.current = Date.now() + 2500;
      }
      setSelectedServer('server2');
    } else if (!isInRoomNow && wasInRoomRef.current) {
      cancelScheduledPlay();
      setSelectedServer('server2');
      setSyncStartTime(null);
      setSyncAutoPlay(null);
      setSyncStatus('idle');
      setOutOfSyncSeconds(null);
      setHasJoinedPlayback(true);
      setIsMemberDiverged(false);
      isHostPlayingRef.current = false;
      lastPausedSyncTargetRef.current = null;
    } else if (isInRoomNow && selectedServer !== 'server2') {
      setSelectedServer('server2');
    }
    wasInRoomRef.current = isInRoomNow;
  }, [room, isHost, selectedServer, startTime, getExpectedHostTime, cancelScheduledPlay]);

  // Clear member lock overlays if host role transfers to this user
  useEffect(() => {
    if (room && isHost) {
      setHasJoinedPlayback(true);
      setIsMemberDiverged(false);
      setSyncAutoPlay(null);
      if (room.state.playing) {
        isHostPlayingRef.current = true;
      }
    }
  }, [room?.roomId, isHost]);

  // Sync member's player to host's state updates (movie / episode / server)
  useEffect(() => {
    if (!room || isHost) {
      prevRoomMediaKeyRef.current = room
        ? `${room.state.tmdbId}-${room.state.type}-${room.state.season}-${room.state.episode}`
        : null;
      return;
    }
    const nextMediaKey = `${room.state.tmdbId}-${room.state.type}-${room.state.season}-${room.state.episode}`;
    const mediaChanged = prevRoomMediaKeyRef.current !== null && prevRoomMediaKeyRef.current !== nextMediaKey;
    prevRoomMediaKeyRef.current = nextMediaKey;

    if (room.state.season && room.state.season !== currentSeason) {
      setCurrentSeason(room.state.season);
    }
    if (room.state.episode && room.state.episode !== currentEpisode) {
      setCurrentEpisode(room.state.episode);
    }
    if (room.state.server && room.state.server !== selectedServer) {
      setSelectedServer(room.state.server);
    }
    if (mediaChanged) {
      const expected = getExpectedHostTime(room.state);
      const startWithLead = Math.floor(
        expected + (room.state.playing ? loadLatencyRef.current : 0)
      );
      nextLoadModeRef.current = 'join';
      setSyncAutoPlay(Boolean(room.state.playing));
      setSyncStartTime(startWithLead);
      setSyncNonce((n) => n + 1);
      progressRef.current = expected;
      setLocalProgress(expected);
      setIsMemberDiverged(false);
      suppressMemberDivergeUntilRef.current = Date.now() + 2500;
    }
  }, [
    room?.state.tmdbId,
    room?.state.type,
    room?.state.season,
    room?.state.episode,
    room?.state.server,
    isHost,
    getExpectedHostTime,
  ]);

  const requestPlayerStatus = useCallback(
    (timeoutMs = 1200) => {
      return new Promise<{ currentTime?: number; playing?: boolean } | null>((resolve) => {
        let settled = false;
        const handler = (status: { currentTime?: number; playing?: boolean }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(status);
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          statusResolversRef.current.delete(handler);
          resolve(null);
        }, timeoutMs);
        statusResolversRef.current.add(handler);
        sendVidCoreCommand({ command: 'getStatus' });
      });
    },
    [sendVidCoreCommand]
  );

  const getFreshHostTime = useCallback(async (): Promise<number> => {
    const status = await requestPlayerStatus(800);
    if (
      status &&
      typeof status.currentTime === 'number' &&
      !Number.isNaN(status.currentTime) &&
      status.currentTime >= 0
    ) {
      progressRef.current = status.currentTime;
      setLocalProgress(status.currentTime);
      lastTimeupdateAtRef.current = Date.now();
      if (typeof status.playing === 'boolean' && !hostSyncStartPendingRef.current) {
        isHostPlayingRef.current = status.playing;
        isPlayerPlayingRef.current = status.playing;
      }
      return status.currentTime;
    }

    let fallback = Math.max(0, Number(progressRef.current) || 0);
    if (isHostPlayingRef.current && !hostSyncStartPendingRef.current) {
      const sinceUpdateSec = Math.max(0, (Date.now() - lastTimeupdateAtRef.current) / 1000);
      fallback += Math.min(3, sinceUpdateSec);
    }
    return fallback;
  }, [requestPlayerStatus]);

  const correctTo = useCallback(
    async (
      reason: SyncReason,
      options: {
        stateSnapshot?: NonNullable<typeof room>['state'];
        fetchFreshState?: boolean;
        ownStatusOverride?: { currentTime?: number; playing?: boolean } | null;
        allowReload?: boolean;
        showBadge?: boolean;
      } = {}
    ) => {
      if (isSyncingRef.current || !roomRef.current || isHostRef.current) return;
      if (selectedServerRef.current !== 'server2') return;

      const allowReload = options.allowReload !== false;
      const showBadge = options.showBadge ?? (reason === 'resync' || reason === 'join');

      isSyncingRef.current = true;
      suppressMemberDivergeUntilRef.current = Date.now() + 60000;

      if (showBadge) {
        if (syncedBadgeTimerRef.current) {
          clearTimeout(syncedBadgeTimerRef.current);
          syncedBadgeTimerRef.current = null;
        }
        setSyncStatus('syncing');
      }

      let badgeSetToSynced = false;
      let triggeredReload = false;

      try {
        let activeState = options.stateSnapshot ?? roomRef.current?.state;

        if (options.fetchFreshState) {
          const fetched = await fetchLatestRoomState();
          if (!isMountedRef.current || !roomRef.current || !fetched) return;
          activeState = fetched;
        }

        if (!activeState) return;

        if (activeState.type === 'tv') {
          if (activeState.season && activeState.season !== currentSeason) {
            setCurrentSeason(activeState.season);
          }
          if (activeState.episode && activeState.episode !== currentEpisode) {
            setCurrentEpisode(activeState.episode);
          }
        }

        const getLatestState = () => {
          const ctxState = roomRef.current?.state;
          if (!ctxState) return activeState!;
          if (!activeState) return ctxState;
          return ctxState.updatedAt >= activeState.updatedAt ? ctxState : activeState;
        };

        let correctionsMade = 0;
        let consecutiveNoReply = 0;
        let synced = false;
        let lastAbsDrift: number | null = null;

        while (correctionsMade < 4) {
          if (!isMountedRef.current || !roomRef.current || scheduledPlayActiveRef.current) return;
          suppressMemberDivergeUntilRef.current = Date.now() + 60000;

          // (a) Ask player for fresh position with getStatus (never use progressRef)
          const ownStatus =
            correctionsMade === 0 && consecutiveNoReply === 0 && options.ownStatusOverride
              ? options.ownStatusOverride
              : await requestPlayerStatus(1200);

          if (!isMountedRef.current || !roomRef.current || scheduledPlayActiveRef.current) return;

          if (
            !ownStatus ||
            typeof ownStatus.currentTime !== 'number' ||
            Number.isNaN(ownStatus.currentTime)
          ) {
            consecutiveNoReply += 1;
            console.debug('[sync]', {
              reason,
              own: null,
              target: Number(getExpectedHostTime(getLatestState()).toFixed(2)),
              lead: 0,
              landingError: null,
              consecutiveNoReply,
              seekLatencyShort: Number(seekLatencyShortRef.current.toFixed(2)),
              seekLatencyLong: Number(seekLatencyLongRef.current.toFixed(2)),
              loadLatency: Number(loadLatencyRef.current.toFixed(2)),
            });

            const reloadAfterNoReplies = reason === 'join' ? 4 : 3;
            if (consecutiveNoReply >= reloadAfterNoReplies) {
              if (allowReload) {
                const latest = getLatestState();
                const targetNow = getExpectedHostTime(latest);
                const startAtTarget = Math.floor(
                  targetNow + (latest.playing ? loadLatencyRef.current : 0)
                );
                triggeredReload = true;
                setIsMemberDiverged(false);
                setOutOfSyncSeconds(null);
                nextLoadModeRef.current = 'reload';
                setSyncAutoPlay(Boolean(latest.playing));
                setSyncStartTime(startAtTarget);
                setSyncNonce((n) => n + 1);
              }
              return;
            }

            await new Promise((r) => setTimeout(r, 700));
            continue;
          }

          consecutiveNoReply = 0;
          const own = ownStatus.currentTime;
          const ownPlaying = ownStatus.playing;
          progressRef.current = own;
          setLocalProgress(own);
          if (typeof ownPlaying === 'boolean') {
            isPlayerPlayingRef.current = ownPlaying;
          }

          // (b) target and drift
          const latestBeforeSeek = getLatestState();
          const target = getExpectedHostTime(latestBeforeSeek);
          const drift = target - own;
          lastAbsDrift = Math.abs(drift);
          const hostPlaying = Boolean(latestBeforeSeek.playing);

          // (c) Within 0.6s: do nothing if play/pause matches, else play/pause without seeking
          if (Math.abs(drift) <= 0.6) {
            if (ownPlaying !== hostPlaying) {
              if (hostPlaying) {
                sendVidCoreCommand({ command: 'play' });
                isPlayerPlayingRef.current = true;
              } else {
                sendVidCoreCommand({ command: 'pause' });
                isPlayerPlayingRef.current = false;
              }
            }
            console.debug('[sync]', {
              reason,
              own: Number(own.toFixed(2)),
              target: Number(target.toFixed(2)),
              lead: 0,
              landingError: 0,
              seekLatencyShort: Number(seekLatencyShortRef.current.toFixed(2)),
              seekLatencyLong: Number(seekLatencyLongRef.current.toFixed(2)),
              loadLatency: Number(loadLatencyRef.current.toFixed(2)),
            });
            synced = true;
            break;
          }

          // If host is paused, seek once to host's time then pause (do not seek repeatedly)
          if (!hostPlaying) {
            sendVidCoreCommand({ command: 'seek', time: target });
            sendVidCoreCommand({ command: 'pause' });
            isPlayerPlayingRef.current = false;
            lastPausedSyncTargetRef.current = latestBeforeSeek.hostTime;
            console.debug('[sync]', {
              reason,
              own: Number(own.toFixed(2)),
              target: Number(target.toFixed(2)),
              lead: 0,
              landingError: 0,
              seekLatencyShort: Number(seekLatencyShortRef.current.toFixed(2)),
              seekLatencyLong: Number(seekLatencyLongRef.current.toFixed(2)),
              loadLatency: Number(loadLatencyRef.current.toFixed(2)),
            });
            synced = true;
            break;
          }

          // (d) Seek WHILE PAUSED to a point slightly in the host's future, wait until the
          // player reports it has landed paused there, then press play at the exact moment
          // the host reaches that landed position. Nothing depends on a guessed seek lead.
          correctionsMade += 1;
          const runway = Math.min(12, prerollRef.current);
          const seekTarget = getExpectedHostTime(getLatestState()) + runway;

          sendVidCoreCommand({ command: 'pause' });
          sendVidCoreCommand({ command: 'seek', time: seekTarget });
          isPlayerPlayingRef.current = false;
          const prepStartedAt = Date.now();

          // (e) Wait (up to 15 s) for the player to report it is paused at the new position
          let landedPaused = false;
          let actualLandedTime = seekTarget;
          let lastPollPos: number | null = null;
          while (Date.now() - prepStartedAt < 15000) {
            await new Promise((r) => setTimeout(r, 150));
            if (!isMountedRef.current || !roomRef.current || scheduledPlayActiveRef.current) return;
            suppressMemberDivergeUntilRef.current = Date.now() + 60000;

            const st = await requestPlayerStatus(400);
            if (!isMountedRef.current || !roomRef.current || scheduledPlayActiveRef.current) return;
            if (
              st &&
              typeof st.currentTime === 'number' &&
              !Number.isNaN(st.currentTime)
            ) {
              const dist = Math.abs(st.currentTime - seekTarget);
              const isPausedHere = st.playing !== true;
              const settledOnKeyframe =
                Date.now() - prepStartedAt >= 1500 &&
                st.playing === false &&
                dist <= 0.8 &&
                lastPollPos !== null &&
                Math.abs(st.currentTime - lastPollPos) < 0.05;

              if ((isPausedHere && dist <= 0.35) || settledOnKeyframe) {
                progressRef.current = st.currentTime;
                setLocalProgress(st.currentTime);
                actualLandedTime = st.currentTime;
                landedPaused = true;
                break;
              }
              lastPollPos = st.currentTime;
            }
          }

          const prepSec = (Date.now() - prepStartedAt) / 1000;

          if (!landedPaused) {
            consecutiveNoReply += 1;
            // Seeking is slower than the runway: give it more room next time.
            prerollRef.current = Math.min(12, prerollRef.current + 2);
            console.debug('[sync2]', { reason, step: 'no-land', seekTarget, prepSec, runway });
            continue;
          }
          consecutiveNoReply = 0;

          // Next attempt's runway: how long prep really took, plus a safety margin.
          prerollRef.current = Math.min(12, Math.max(2, prepSec * 1.3 + 1));

          // (f) Wait until the host reaches actualLandedTime (minus the play command delay), then play
          const stateAtWait = getLatestState();
          if (!stateAtWait.playing) {
            // Host paused while we were preparing: the next loop pass takes the paused branch.
            continue;
          }
          const waitSec = actualLandedTime - getExpectedHostTime(stateAtWait) - playLatencyRef.current;
          if (waitSec < -0.5) {
            // Prep took longer than the runway; the host has already passed this point.
            prerollRef.current = Math.min(12, prerollRef.current + 1.5);
            console.debug('[sync2]', { reason, step: 'too-late', waitSec, prepSec, runway });
            continue;
          }
          if (waitSec > 0) {
            await new Promise((r) => setTimeout(r, waitSec * 1000));
            if (!isMountedRef.current || !roomRef.current || scheduledPlayActiveRef.current) return;
          }

          const stateAtPlay = getLatestState();
          if (!stateAtPlay.playing) continue;
          if (Math.abs(getExpectedHostTime(stateAtPlay) - actualLandedTime) > 1) {
            // Host seeked while we waited: start over against the new position.
            continue;
          }

          sendVidCoreCommand({ command: 'play' });
          isPlayerPlayingRef.current = true;

          // (g) Verify 1 s later, and learn how long play really takes to start
          await new Promise((r) => setTimeout(r, 1000));
          if (!isMountedRef.current || !roomRef.current || scheduledPlayActiveRef.current) return;
          const after = await requestPlayerStatus(600);
          if (!isMountedRef.current || !roomRef.current || scheduledPlayActiveRef.current) return;

          if (!after || typeof after.currentTime !== 'number' || Number.isNaN(after.currentTime)) {
            consecutiveNoReply += 1;
            continue;
          }

          progressRef.current = after.currentTime;
          setLocalProgress(after.currentTime);
          lastTimeupdateAtRef.current = Date.now();
          if (typeof after.playing === 'boolean') isPlayerPlayingRef.current = after.playing;

          const stateAfter = getLatestState();
          const expectedAfter = getExpectedHostTime(stateAfter);
          const landingError = expectedAfter - after.currentTime; // positive = we are behind
          lastAbsDrift = Math.abs(landingError);

          if (stateAfter.playing) {
            // Behind means play took effect later than assumed: send it earlier next time.
            playLatencyRef.current = clampSeekLatency(
              playLatencyRef.current + landingError * 0.5
            );
            saveSyncLatencies({
              seekLatencyShort: seekLatencyShortRef.current,
              seekLatencyLong: seekLatencyLongRef.current,
              loadLatency: loadLatencyRef.current,
              playLatency: playLatencyRef.current,
            });
          }

          console.debug('[sync2]', {
            reason,
            runway: Number(runway.toFixed(2)),
            prepSec: Number(prepSec.toFixed(2)),
            waitSec: Number(waitSec.toFixed(2)),
            landingError: Number(landingError.toFixed(2)),
            playLatency: Number(playLatencyRef.current.toFixed(2)),
            nextPreroll: Number(prerollRef.current.toFixed(2)),
          });

          if (
            Math.abs(landingError) <= 0.4 &&
            after.playing === Boolean(stateAfter.playing)
          ) {
            synced = true;
            break;
          }
        }

        if (!isMountedRef.current || !roomRef.current || scheduledPlayActiveRef.current) return;

        if (synced) {
          setIsMemberDiverged(false);
          setOutOfSyncSeconds(null);
          if (showBadge) {
            badgeSetToSynced = true;
            setSyncStatus('synced');
            syncedBadgeTimerRef.current = setTimeout(() => {
              if (isMountedRef.current) {
                setSyncStatus('idle');
              }
            }, 2000);
          }
        } else if (!triggeredReload && (correctionsMade >= 3 || consecutiveNoReply >= 3)) {
          setOutOfSyncSeconds(lastAbsDrift ?? 0);
        }
      } finally {
        const now = Date.now();
        suppressMemberDivergeUntilRef.current = now + 3000;
        autoDriftCooldownUntilRef.current = now + 4000;
        isSyncingRef.current = scheduledPlayActiveRef.current;
        if (isMountedRef.current && showBadge && !badgeSetToSynced) {
          setSyncStatus('idle');
        }
      }
    },
    [
      fetchLatestRoomState,
      requestPlayerStatus,
      getExpectedHostTime,
      sendVidCoreCommand,
      currentSeason,
      currentEpisode,
    ]
  );

  const correctToRef = useRef(correctTo);
  correctToRef.current = correctTo;

  const syncToHost = useCallback(async () => {
    if (isSyncingRef.current || !roomRef.current) return;
    const isInitialJoin = !hasJoinedPlaybackRef.current;
    if (isInitialJoin) {
      setHasJoinedPlayback(true);
      pendingLoadCorrectRef.current = null;
    }
    setOutOfSyncSeconds(null);
    lastPausedSyncTargetRef.current = null;
    resetHideTimer();
    await correctTo(isInitialJoin ? 'join' : 'resync', {
      fetchFreshState: true,
      showBadge: true,
    });
  }, [correctTo]);

  // Host emits host_time every 2 seconds while playing AND while paused, fetching fresh currentTime first
  useEffect(() => {
    if (!room || !isHost) return;
    let cancelled = false;

    const emitHeartbeat = async () => {
      if (
        selectedServerRef.current !== 'server2' ||
        scheduledPlayActiveRef.current ||
        hostSyncStartPendingRef.current ||
        isSyncingRef.current
      ) {
        return;
      }
      const hostTime = await getFreshHostTime();
      if (
        cancelled ||
        !roomRef.current ||
        !isHostRef.current ||
        scheduledPlayActiveRef.current ||
        hostSyncStartPendingRef.current ||
        isSyncingRef.current
      ) {
        return;
      }
      sendHostTime(hostTime, isHostPlayingRef.current);
    };

    void emitHeartbeat();
    const interval = setInterval(() => {
      void emitHeartbeat();
    }, 2000);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [room?.roomId, isHost, sendHostTime, getFreshHostTime]);

  // Everyone (host included): subscribe to scheduled play/seek and guest pause
  useEffect(() => {
    return subscribeHostPlayback((event) => {
      if (!roomRef.current || selectedServerRef.current !== 'server2') return;
      if (!isHostRef.current && (!hasJoinedPlaybackRef.current || isMemberDivergedRef.current)) {
        return;
      }

      if (event.action === 'pause') {
        if (isHostRef.current) return;
        cancelScheduledPlay();
        setOutOfSyncSeconds(null);
        lastPausedSyncTargetRef.current = null;
        const eventState = {
          ...roomRef.current.state,
          hostTime: event.time,
          playing: event.playing,
          updatedAt: event.updatedAt,
        };
        void correctTo('host_pause', {
          stateSnapshot: eventState,
          showBadge: false,
        });
        return;
      }

      // action === 'play' || action === 'seek'
      cancelScheduledPlay();
      setOutOfSyncSeconds(null);
      lastPausedSyncTargetRef.current = null;

      if (typeof event.startAt !== 'number') {
        return;
      }

      const startAt = event.startAt;
      const nowServer = getEstimatedServerNow();
      const startAtLocal = Date.now() + (startAt - nowServer);

      ignoreHostEventsUntilRef.current = Math.max(
        ignoreHostEventsUntilRef.current,
        startAtLocal + 1500
      );
      suppressMemberDivergeUntilRef.current = Math.max(
        suppressMemberDivergeUntilRef.current,
        startAtLocal + 2000
      );
      autoDriftCooldownUntilRef.current = Math.max(
        autoDriftCooldownUntilRef.current,
        startAtLocal + 4000
      );

      if (!event.playing) {
        sendVidCoreCommand({ command: 'pause' });
        sendVidCoreCommand({ command: 'seek', time: event.time });
        isPlayerPlayingRef.current = false;
        if (isHostRef.current) {
          isHostPlayingRef.current = false;
        }
        return;
      }

      if (nowServer - startAt > 300) {
        const lateSec = (nowServer - startAt) / 1000;
        const catchupTime = Math.max(0, event.time + lateSec);
        sendVidCoreCommand({ command: 'seek', time: catchupTime });
        sendVidCoreCommand({ command: 'play' });
        isPlayerPlayingRef.current = true;
        if (isHostRef.current) {
          isHostPlayingRef.current = true;
        }
        isSyncingRef.current = false;
        setIsStartingTogether(false);
        console.log('[sync-start]', {
          role: isHostRef.current ? 'host' : 'guest',
          startAt,
          localTimeAtPlay: Date.now(),
          serverTimeAtPlay: nowServer,
          targetTime: event.time,
          positionAtPlay: Number(catchupTime.toFixed(3)),
          lateCatchup: true,
        });
        return;
      }

      const runId = ++scheduledPlayRunIdRef.current;
      scheduledPlayActiveRef.current = true;
      isSyncingRef.current = true;
      setIsStartingTogether(true);

      sendVidCoreCommand({ command: 'pause' });
      sendVidCoreCommand({ command: 'seek', time: event.time });
      isPlayerPlayingRef.current = false;
      if (isHostRef.current) {
        isHostPlayingRef.current = false;
      }

      const playLeadMs = Math.round(playLatencyRef.current * 1000);
      const targetPlayServerAt = startAt - playLeadMs;
      const msUntilPlay = Math.max(0, targetPlayServerAt - getEstimatedServerNow());

      if (msUntilPlay > 850) {
        const precheckTimer = setTimeout(() => {
          if (runId !== scheduledPlayRunIdRef.current || !isMountedRef.current || !roomRef.current) {
            return;
          }
          void (async () => {
            const status = await requestPlayerStatus(300);
            if (runId !== scheduledPlayRunIdRef.current || !isMountedRef.current || !roomRef.current) {
              return;
            }
            if (
              status &&
              typeof status.currentTime === 'number' &&
              !Number.isNaN(status.currentTime)
            ) {
              progressRef.current = status.currentTime;
              setLocalProgress(status.currentTime);
              if (Math.abs(status.currentTime - event.time) > 1.0) {
                sendVidCoreCommand({ command: 'seek', time: event.time });
              }
            }
          })();
        }, msUntilPlay - 700);
        scheduledPlayTimersRef.current.push(precheckTimer);
      }

      const playTimer = setTimeout(() => {
        if (runId !== scheduledPlayRunIdRef.current || !isMountedRef.current || !roomRef.current) {
          return;
        }
        scheduledPlayActiveRef.current = false;
        scheduledPlayTimersRef.current = [];
        isSyncingRef.current = false;
        setIsStartingTogether(false);
        autoDriftCooldownUntilRef.current = Date.now() + 1500;
        suppressMemberDivergeUntilRef.current = Math.max(
          suppressMemberDivergeUntilRef.current,
          Date.now() + 2000
        );

        const localTimeAtPlay = Date.now();
        const serverTimeAtPlay = getEstimatedServerNow();
        sendVidCoreCommand({ command: 'play' });
        isPlayerPlayingRef.current = true;
        if (isHostRef.current) {
          isHostPlayingRef.current = true;
        }

        const fallbackPos = progressRef.current;
        void requestPlayerStatus(350).then((postStatus) => {
          const pos =
            postStatus &&
            typeof postStatus.currentTime === 'number' &&
            !Number.isNaN(postStatus.currentTime)
              ? postStatus.currentTime
              : fallbackPos;
          console.log('[sync-start]', {
            role: isHostRef.current ? 'host' : 'guest',
            startAt,
            localTimeAtPlay,
            serverTimeAtPlay,
            targetTime: event.time,
            positionAtPlay: Number(pos.toFixed(3)),
            playLeadMs,
            lateCatchup: false,
          });
        });
      }, msUntilPlay);
      scheduledPlayTimersRef.current.push(playTimer);
    });
  }, [
    subscribeHostPlayback,
    correctTo,
    cancelScheduledPlay,
    getEstimatedServerNow,
    sendVidCoreCommand,
    requestPlayerStatus,
  ]);

  // Member: automatic drift correction on host_time heartbeat (poll getStatus first, call correctTo only if |drift| > 0.8s)
  useEffect(() => {
    return subscribeHostTime((payload) => {
      if (!roomRef.current || isHostRef.current || selectedServerRef.current !== 'server2') return;
      if (
        !hasJoinedPlaybackRef.current ||
        isMemberDivergedRef.current ||
        isSyncingRef.current ||
        scheduledPlayActiveRef.current
      ) {
        return;
      }
      if (Date.now() <= suppressMemberDivergeUntilRef.current) return;
      if (Date.now() < autoDriftCooldownUntilRef.current) return;

      void (async () => {
        const status = await requestPlayerStatus(1000);
        if (!isMountedRef.current || !roomRef.current || isHostRef.current) return;
        if (selectedServerRef.current !== 'server2') return;
        if (
          !hasJoinedPlaybackRef.current ||
          isMemberDivergedRef.current ||
          isSyncingRef.current ||
          scheduledPlayActiveRef.current
        ) {
          return;
        }
        if (Date.now() <= suppressMemberDivergeUntilRef.current) return;
        if (Date.now() < autoDriftCooldownUntilRef.current) return;

        if (!status || typeof status.currentTime !== 'number' || Number.isNaN(status.currentTime)) {
          return;
        }

        const freshOwn = status.currentTime;
        progressRef.current = freshOwn;
        setLocalProgress(freshOwn);
        lastTimeupdateAtRef.current = Date.now();
        if (typeof status.playing === 'boolean') {
          isPlayerPlayingRef.current = status.playing;
        }

        const targetState = {
          ...roomRef.current.state,
          hostTime: payload.hostTime,
          playing: payload.playing,
          updatedAt: payload.updatedAt,
        };
        const expectedTime = getExpectedHostTime(targetState);
        const drift = expectedTime - freshOwn;

        if (!payload.playing) {
          if (Math.abs(drift) > 0.8) {
            if (
              lastPausedSyncTargetRef.current === null ||
              Math.abs(lastPausedSyncTargetRef.current - payload.hostTime) > 0.2
            ) {
              lastPausedSyncTargetRef.current = payload.hostTime;
              suppressMemberDivergeUntilRef.current = Date.now() + 3000;
              autoDriftCooldownUntilRef.current = Date.now() + 4000;
              sendVidCoreCommand({ command: 'seek', time: expectedTime });
              sendVidCoreCommand({ command: 'pause' });
              isPlayerPlayingRef.current = false;
            }
          } else if (status.playing === true) {
            suppressMemberDivergeUntilRef.current = Date.now() + 3000;
            sendVidCoreCommand({ command: 'pause' });
            isPlayerPlayingRef.current = false;
          }
          return;
        }

        lastPausedSyncTargetRef.current = null;
        if (Math.abs(drift) > 0.8) {
          void correctTo('drift', {
            stateSnapshot: targetState,
            ownStatusOverride: status,
            showBadge: false,
          });
        }
      })();
    });
  }, [subscribeHostTime, getExpectedHostTime, requestPlayerStatus, correctTo, sendVidCoreCommand]);

  const handleEpisodeChange = (s: number, e: number) => {
    if (roomRef.current && !isHostRef.current) return;
    const duration = Math.floor(
      durationRef.current || localDuration || (details?.episode_run_time?.[0] || 45) * 60
    );
    const progress = Math.floor(progressRef.current || localProgress);
    const epKey = `${activeTmdbId}:${activeType}:${activeType === 'tv' ? currentSeason : 0}:${activeType === 'tv' ? currentEpisode : 0}`;

    if (selectedServerRef.current !== 'server1' && endedSavedKeyRef.current !== epKey) {
      const completed = isFinished(progress, duration);
      saveProgress({
        tmdb_id: activeTmdbId,
        media_type: activeType,
        title: activeTitle,
        poster_path: getCleanPath(activePosterPath || details?.poster_url),
        backdrop_path: getCleanPath(activeBackdropPath || details?.backdrop_url),
        season: currentSeason,
        episode: currentEpisode,
        progress_seconds: progress,
        duration_seconds: duration,
        completed,
      });
    }

    setCurrentSeason(s);
    setCurrentEpisode(e);
    setSyncStartTime(null);
    setLocalProgress(0);
    progressRef.current = 0;
    isHostPlayingRef.current = false;

    if (room && isHost) {
      sendHostUpdate({
        season: s,
        episode: e,
        hostTime: 0,
        playing: false,
      });
    }

    if (window.innerWidth < 768) setShowEpisodeList(false);
  };

  const handleServerChange = (server: 'server1' | 'server2') => {
    if (room && server === 'server1') return;
    setSelectedServer(server);
    setSyncStartTime(null);
    resetHideTimer();
    if (room && isHost) {
      sendHostUpdate({
        server: 'server2',
        hostTime: progressRef.current,
      });
    }
  };

  const saveProgressRef = useRef(saveProgress);
  saveProgressRef.current = saveProgress;

  const progressContextRef = useRef({
    activeTmdbId,
    activeType,
    currentSeason,
    currentEpisode,
    activeTitle,
    activePosterPath,
    activeBackdropPath,
    details,
  });
  progressContextRef.current = {
    activeTmdbId,
    activeType,
    currentSeason,
    currentEpisode,
    activeTitle,
    activePosterPath,
    activeBackdropPath,
    details,
  };

  const lastSavedProgressRef = useRef<{ key: string; progress: number } | null>(null);
  const endedSavedKeyRef = useRef<string | null>(null);

  const buildProgressDataFromRefs = useCallback(() => {
    const ctx = progressContextRef.current;
    const duration = durationRef.current || (ctx.activeType === 'movie'
      ? (ctx.details?.runtime || 120) * 60
      : (ctx.details?.episode_run_time?.[0] || 45) * 60);

    const s = ctx.activeType === 'tv' ? ctx.currentSeason : 0;
    const e = ctx.activeType === 'tv' ? ctx.currentEpisode : 0;

    return {
      tmdb_id: ctx.activeTmdbId,
      media_type: ctx.activeType,
      title: ctx.activeTitle,
      poster_path: getCleanPath(ctx.activePosterPath || ctx.details?.poster_url),
      backdrop_path: getCleanPath(ctx.activeBackdropPath || ctx.details?.backdrop_url),
      season: s,
      episode: e,
      progress_seconds: Math.floor(progressRef.current),
      duration_seconds: Math.floor(duration),
    };
  }, []);

  const getMediaKey = (data: {
    tmdb_id: any;
    media_type: string;
    season: number;
    episode: number;
  }) => `${data.tmdb_id}:${data.media_type}:${data.season}:${data.episode}`;

  const handleClose = () => {
    onClose();
  };

  // Watch Progress & Playback Sync Listener from VidCore Player
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== VIDCORE_ORIGIN) return;

      console.debug('[VidCore message]', event.data);

      let msg: any = event.data;
      if (typeof msg === 'string') {
        try {
          msg = JSON.parse(msg);
        } catch {
          return;
        }
      }

      const parsed = parseVidCoreMessage(msg);
      if (!parsed) return;

      if (typeof parsed.currentTime === 'number' && !isNaN(parsed.currentTime) && parsed.currentTime >= 0) {
        progressRef.current = parsed.currentTime;
        setLocalProgress(parsed.currentTime);
        lastTimeupdateAtRef.current = Date.now();
      }

      if (typeof parsed.duration === 'number' && !isNaN(parsed.duration) && parsed.duration > 0) {
        durationRef.current = parsed.duration;
        setLocalDuration(parsed.duration);
      }

      const prevHostPlaying = isHostPlayingRef.current;

      if (parsed.name === 'play') {
        isHostPlayingRef.current = true;
        isPlayerPlayingRef.current = true;
        if (durationRef.current > 0 && progressRef.current < durationRef.current * 0.8) {
          endedSavedKeyRef.current = null;
        }
      } else if (parsed.name === 'pause' || parsed.name === 'ended') {
        isHostPlayingRef.current = false;
        isPlayerPlayingRef.current = false;
      } else if (parsed.name === 'playerstatus') {
        if (typeof parsed.playing === 'boolean') {
          isHostPlayingRef.current = parsed.playing;
          isPlayerPlayingRef.current = parsed.playing;
        }
        const snapshot = { currentTime: parsed.currentTime, playing: parsed.playing };
        statusResolversRef.current.forEach((resolve) => resolve(snapshot));
        statusResolversRef.current.clear();
      }

      // Measure loadLatency & trigger post-load correctTo('join') for non-host Watch Party loads
      if (
        roomRef.current &&
        !isHostRef.current &&
        selectedServerRef.current === 'server2'
      ) {
        const measureMode = pendingLoadMeasureRef.current;
        const shouldMeasure =
          (measureMode === 'reload' && parsed.name === 'timeupdate') ||
          (measureMode === 'join' &&
            (parsed.name === 'timeupdate' || parsed.name === 'playerstatus'));

        if (shouldMeasure) {
          if (iframeLoadStartMsRef.current !== null) {
            const loadSec = Math.max(0, (Date.now() - iframeLoadStartMsRef.current) / 1000);
            loadLatencyRef.current = clampLatency(
              loadLatencyRef.current * 0.3 + loadSec * 0.7
            );
            saveSyncLatencies({
              seekLatencyShort: seekLatencyShortRef.current,
              seekLatencyLong: seekLatencyLongRef.current,
              loadLatency: loadLatencyRef.current,
              playLatency: playLatencyRef.current,
            });
            console.debug('[sync]', {
              reason: `${measureMode}_loaded`,
              loadSec: Number(loadSec.toFixed(2)),
              loadLatency: Number(loadLatencyRef.current.toFixed(2)),
            });
          }
          pendingLoadMeasureRef.current = null;
        }

        const correctMode = pendingLoadCorrectRef.current;
        const shouldCorrectAfterLoad =
          (correctMode === 'reload' && parsed.name === 'timeupdate') ||
          (correctMode === 'join' &&
            (parsed.name === 'timeupdate' || parsed.name === 'playerstatus'));

        if (shouldCorrectAfterLoad) {
          pendingLoadCorrectRef.current = null;
          if (hasJoinedPlaybackRef.current && !isSyncingRef.current) {
            void correctToRef.current('join', {
              allowReload: correctMode !== 'reload',
              showBadge: correctMode === 'reload',
            });
          }
        }
      }

      if (parsed.name === 'ended' && selectedServerRef.current === 'server2') {
        const data = buildProgressDataFromRefs();
        const endedKey = getMediaKey(data);
        if (endedSavedKeyRef.current !== endedKey) {
          endedSavedKeyRef.current = endedKey;
          lastSavedProgressRef.current = {
            key: endedKey,
            progress: data.duration_seconds > 0 ? data.duration_seconds : data.progress_seconds,
          };
          saveProgressRef.current({ ...data, completed: true, invalidate: true });
        }
      }

      const activeRoom = roomRef.current;
      if (activeRoom && selectedServerRef.current === 'server2') {
        const hasMsgTime =
          typeof parsed.currentTime === 'number' &&
          !isNaN(parsed.currentTime) &&
          parsed.currentTime >= 0;

        if (isHostRef.current) {
          if (parsed.name === 'play' || parsed.name === 'pause' || parsed.name === 'seeked') {
            if (Date.now() > ignoreHostEventsUntilRef.current) {
              const seekWhilePlaying =
                parsed.name === 'seeked' &&
                (parsed.playing === true || (parsed.playing !== false && prevHostPlaying));

              if (parsed.name === 'play' || seekWhilePlaying) {
                ignoreHostEventsUntilRef.current = Math.max(
                  ignoreHostEventsUntilRef.current,
                  Date.now() + 2500
                );
                hostSyncStartPendingRef.current = true;
                setTimeout(() => {
                  hostSyncStartPendingRef.current = false;
                }, 3500);
                sendVidCoreCommand({ command: 'pause' });
                isHostPlayingRef.current = false;
                isPlayerPlayingRef.current = false;
                setIsStartingTogether(true);
                void getFreshHostTime().then((freshTime) => {
                  if (!isMountedRef.current || !roomRef.current || !isHostRef.current) {
                    hostSyncStartPendingRef.current = false;
                    return;
                  }
                  sendHostPlayback('play', freshTime);
                });
              } else if (parsed.name === 'pause') {
                cancelScheduledPlay();
                if (hasMsgTime) {
                  sendHostPlayback('pause', parsed.currentTime!);
                } else {
                  void getFreshHostTime().then((freshTime) => {
                    if (!isMountedRef.current || !roomRef.current || !isHostRef.current) return;
                    sendHostPlayback('pause', freshTime);
                  });
                }
              } else if (parsed.name === 'seeked') {
                if (hasMsgTime) {
                  sendHostPlayback('seek', parsed.currentTime!);
                } else {
                  void getFreshHostTime().then((freshTime) => {
                    if (!isMountedRef.current || !roomRef.current || !isHostRef.current) return;
                    sendHostPlayback('seek', freshTime);
                  });
                }
              }
            }
          }
        } else {
          // Non-host members never broadcast playback events
          if (!hasJoinedPlaybackRef.current) {
            if (!isSyncingRef.current && parsed.name === 'play') {
              sendVidCoreCommand({ command: 'pause' });
            }
          } else if (
            !isSyncingRef.current &&
            !scheduledPlayActiveRef.current &&
            Date.now() > suppressMemberDivergeUntilRef.current
          ) {
            if (parsed.name === 'pause' || parsed.name === 'seeked') {
              setIsMemberDiverged(true);
            } else if (parsed.name === 'play' && !activeRoom.state.playing) {
              setIsMemberDiverged(true);
            }
          }
        }
      }

      // Non-host members ignore 'ended' auto-next and follow host only
      const isNonHost = Boolean(roomRef.current && !isHostRef.current);
      if (parsed.name === 'ended' && !isNonHost && autoNext && activeType === 'tv') {
        const nextEp = seasonDetails?.episodes?.find((e: any) => e.episode_number === currentEpisode + 1);
        if (nextEp) {
          handleEpisodeChange(currentSeason, nextEp.episode_number);
        } else if (details?.seasons) {
          const nextSeason = details.seasons.find((s: any) => s.season_number === currentSeason + 1);
          if (nextSeason) {
            handleEpisodeChange(nextSeason.season_number, 1);
          }
        }
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [autoNext, activeType, currentSeason, currentEpisode, seasonDetails, details, sendHostPlayback, sendVidCoreCommand, buildProgressDataFromRefs, getFreshHostTime, cancelScheduledPlay]);

  // Initialize localProgress and ref correctly when startTime or episode changes
  useEffect(() => {
    const initial = syncStartTime !== null ? syncStartTime : startTime;
    setLocalProgress(initial);
    progressRef.current = initial;
  }, [startTime, activeTmdbId, currentSeason, currentEpisode]);

  // Auto-next logic - reading from refs for stability (disabled for non-host members in a Watch Party)
  useEffect(() => {
    if (isNonHostMember || !autoNext || activeType !== 'tv' || !details || !seasonDetails) return;
    
    const checkAutoNext = () => {
      if (roomRef.current && !isHostRef.current) return;
      const duration = durationRef.current || (details?.episode_run_time?.[0] || 45) * 60;
      const progress = progressRef.current;
      
      // If we're near the end (e.g., last 30 seconds), check for next episode
      if (progress >= duration - 30 && duration > 0) {
        const nextEp = seasonDetails.episodes.find((e: any) => e.episode_number === currentEpisode + 1);
        if (nextEp) {
          handleEpisodeChange(currentSeason, nextEp.episode_number);
        } else {
          // Check next season
          const nextSeason = details.seasons.find((s: any) => s.season_number === currentSeason + 1);
          if (nextSeason) {
            handleEpisodeChange(nextSeason.season_number, 1);
          }
        }
      }
    };

    const interval = setInterval(checkAutoNext, 10000);
    return () => clearInterval(interval);
  }, [isNonHostMember, autoNext, activeType, details, seasonDetails, currentEpisode, currentSeason]);

  useEffect(() => {
    const savePeriodic = () => {
      if (selectedServerRef.current === 'server1') return;
      const data = buildProgressDataFromRefs();
      const key = getMediaKey(data);
      const last = lastSavedProgressRef.current;
      if (last && last.key === key && last.progress === data.progress_seconds) {
        return;
      }
      lastSavedProgressRef.current = { key, progress: data.progress_seconds };
      saveProgressRef.current({ ...data, invalidate: false });
    };

    const saveInterval = setInterval(savePeriodic, 30000);

    const handleBeaconUnload = () => {
      if (selectedServerRef.current === 'server1') return;
      const data = buildProgressDataFromRefs();
      const key = getMediaKey(data);
      const last = lastSavedProgressRef.current;
      if (last && last.key === key && last.progress === data.progress_seconds) {
        return;
      }
      lastSavedProgressRef.current = { key, progress: data.progress_seconds };
      const completed =
        isFinished(progressRef.current, data.duration_seconds) ||
        endedSavedKeyRef.current === key;
      const blob = new Blob([JSON.stringify({ ...data, completed })], { type: 'application/json' });
      try {
        if (navigator.sendBeacon) {
          navigator.sendBeacon('/api/user/progress', blob);
        } else {
          saveProgressRef.current({ ...data, completed, invalidate: false });
        }
      } catch {
        saveProgressRef.current({ ...data, completed, invalidate: false });
      }
    };

    // Immediate save after mount so it appears in Continue Watching right away (server2 only)
    const initialSaveTimeout = setTimeout(savePeriodic, 2000);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleBeaconUnload();
      }
    };

    window.addEventListener('beforeunload', handleBeaconUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(saveInterval);
      clearTimeout(initialSaveTimeout);
      window.removeEventListener('beforeunload', handleBeaconUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);

      // Run close save once on player unmount (never for server1), invalidating continue-watching
      if (selectedServerRef.current === 'server1') return;
      const data = buildProgressDataFromRefs();
      const key = getMediaKey(data);
      const completed =
        isFinished(progressRef.current, data.duration_seconds) ||
        endedSavedKeyRef.current === key;
      lastSavedProgressRef.current = {
        key,
        progress: data.progress_seconds,
      };
      saveProgressRef.current({ ...data, completed, invalidate: true });
    };
  }, [buildProgressDataFromRefs]);

  const effectiveStartTime = syncStartTime !== null ? syncStartTime : startTime;
  const startAtParam = effectiveStartTime > 0 ? `&startAt=${Math.floor(effectiveStartTime)}` : '';
  const vidCoreAutoPlay = isNonHostMember
    ? syncAutoPlay
      ? 'true'
      : 'false'
    : 'true';
  const playerUrl = selectedServer === 'server1'
    ? (activeType === 'movie'
        ? `https://embedmaster.link/movie/${activeTmdbId}`
        : `https://embedmaster.link/tv/${activeTmdbId}/${currentSeason}/${currentEpisode}`)
    : (activeType === 'movie'
        ? `${VIDCORE_ORIGIN}/movie/${activeTmdbId}?autoPlay=${vidCoreAutoPlay}&theme=E50914${startAtParam}`
        : `${VIDCORE_ORIGIN}/tv/${activeTmdbId}/${currentSeason}/${currentEpisode}?autoPlay=${vidCoreAutoPlay}&theme=E50914${startAtParam}`);

  useEffect(() => {
    if (!isNonHostMember || selectedServer !== 'server2') {
      iframeLoadStartMsRef.current = null;
      pendingLoadMeasureRef.current = null;
      pendingLoadCorrectRef.current = null;
      return;
    }
    const mode = nextLoadModeRef.current;
    nextLoadModeRef.current = 'join';
    iframeLoadStartMsRef.current = Date.now();
    pendingLoadMeasureRef.current = mode;
    pendingLoadCorrectRef.current = mode;
  }, [playerUrl, syncNonce, isNonHostMember, selectedServer]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore shortcuts while typing in chat or search inputs
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        if (e.key === 'Escape') {
          target.blur();
        }
        return;
      }
      if (e.key === 'Escape') {
        handleClose();
      } else if (e.key.toLowerCase() === 'l' || e.key.toLowerCase() === 'e') {
        if (activeType === 'tv') {
          setShowWatchParty(false);
          setShowEpisodeList(prev => !prev);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeType, details, currentSeason, currentEpisode, activeTitle, activePosterPath, activeBackdropPath]);

  const filteredEpisodes = seasonDetails?.episodes?.filter((ep: any) => 
    ep.name.toLowerCase().includes(episodeSearch.toLowerCase()) ||
    ep.episode_number.toString() === episodeSearch
  );

  return (
    <motion.div
      ref={containerRef}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[200] bg-black flex flex-col overflow-hidden font-sans"
    >
      {/* Video Container */}
      <div 
        className={`flex-1 relative bg-black select-none ${
          !showControls && !showEpisodeList && !showWatchParty && !isHoveringControls ? 'cursor-none' : 'cursor-default'
        }`}
        onMouseMove={resetHideTimer}
        onTouchStart={resetHideTimer}
      >
        <>
          {/* Top-edge hover strip to reveal controls when mouse enters/moves over cross-origin iframe */}
          <div
            onMouseEnter={resetHideTimer}
            onMouseMove={resetHideTimer}
            className="absolute top-0 left-0 right-0 h-3 z-30 bg-transparent"
            aria-hidden="true"
          />

          {/* Top Bar Overlay */}
          <div 
            onMouseEnter={() => setIsHoveringControls(true)}
            onMouseLeave={() => setIsHoveringControls(false)}
            className={`absolute top-0 left-0 right-0 z-50 h-24 px-6 flex items-center justify-between bg-gradient-to-b from-black/95 via-black/50 to-transparent transition-all duration-300 ease-out ${
              showControls || showEpisodeList || showWatchParty || isHoveringControls
                ? 'opacity-100 translate-y-0 pointer-events-auto'
                : 'opacity-0 -translate-y-4 pointer-events-none'
            }`}
          >
            <div className="flex items-center gap-6 pointer-events-auto">
              <button
                onClick={handleClose}
                title="Close"
                className="p-2.5 bg-black/40 backdrop-blur-xl hover:bg-white/10 rounded-full transition-all border border-white/10 group shadow-2xl"
              >
                <X className="w-6 h-6 group-hover:scale-110 transition-transform text-white" />
              </button>
              <div className="flex flex-col">
                <h2 className="text-lg font-black tracking-tighter text-white drop-shadow-2xl truncate max-w-[180px] md:max-w-lg">
                  {activeTitle}
                </h2>
                {activeType === 'tv' && (
                  <div className="flex items-center gap-2.5 mt-0.5">
                    <span className="text-[10px] text-accent-red font-black uppercase tracking-[0.2em] drop-shadow-md">
                      S{currentSeason} • E{currentEpisode}
                    </span>
                    <span className="w-1 h-1 rounded-full bg-white/20" />
                    <span className="text-[10px] text-white/40 font-bold uppercase tracking-widest truncate max-w-[120px] md:max-w-xs">
                      {seasonDetails?.episodes?.find((e: any) => e.episode_number === currentEpisode)?.name}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-3 pointer-events-auto">
              {/* Server Switcher */}
              <div className="flex items-center bg-black/40 backdrop-blur-xl border border-white/10 rounded-full p-1 shadow-2xl">
                <div className="hidden sm:flex items-center gap-1.5 px-2.5 text-white/50">
                  <Server className="w-3 h-3 text-accent-red" />
                  <span className="text-[9px] font-black uppercase tracking-widest">Server</span>
                </div>
                <button
                  onClick={() => handleServerChange('server1')}
                  disabled={Boolean(room)}
                  title={
                    room
                      ? 'Watch Party uses the VidCore player so playback stays in sync.'
                      : 'Server 1 (EmbedMaster - Fallback)'
                  }
                  className={`px-3 py-1 rounded-full font-black text-[10px] uppercase tracking-widest transition-all whitespace-nowrap ${
                    selectedServer === 'server1'
                      ? 'bg-accent-red text-white shadow-lg shadow-accent-red/20'
                      : 'text-white/60 hover:text-white hover:bg-white/10'
                  } ${room ? 'opacity-40 cursor-not-allowed hover:bg-transparent hover:text-white/60' : ''}`}
                >
                  Server 1
                </button>
                <button
                  onClick={() => handleServerChange('server2')}
                  title="Server 2 (VidCore)"
                  className={`px-3 py-1 rounded-full font-black text-[10px] uppercase tracking-widest transition-all whitespace-nowrap ${
                    selectedServer === 'server2'
                      ? 'bg-accent-red text-white shadow-lg shadow-accent-red/20'
                      : 'text-white/60 hover:text-white hover:bg-white/10'
                  }`}
                >
                  Server 2
                </button>
              </div>

              {/* Re-sync button when member manually paused/sought, failed sync, or during sync feedback */}
              {isNonHostMember && hasJoinedPlayback && (isMemberDiverged || outOfSyncSeconds !== null || syncStatus !== 'idle') && (
                <button
                  type="button"
                  onClick={syncToHost}
                  disabled={syncStatus === 'syncing'}
                  title="Re-sync playback time and play/pause state to host"
                  className={`flex items-center gap-2 px-4 py-2 rounded-full font-black text-[10px] uppercase tracking-widest transition-all border text-white shadow-2xl whitespace-nowrap ${
                    syncStatus === 'synced'
                      ? 'bg-emerald-600 border-emerald-500'
                      : 'bg-accent-red border-accent-red hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed'
                  }`}
                >
                  {syncStatus === 'synced' ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <RefreshCw className={`w-3.5 h-3.5 ${syncStatus === 'syncing' ? 'animate-spin' : ''}`} />
                  )}
                  <span>
                    {syncStatus === 'syncing'
                      ? 'Syncing...'
                      : syncStatus === 'synced'
                        ? 'In sync'
                        : 'Re-sync'}
                  </span>
                </button>
              )}

              {/* Watch Party Button */}
              <button
                onClick={() => {
                  setShowEpisodeList(false);
                  setShowWatchParty((prev) => !prev);
                  resetHideTimer();
                }}
                title="Watch Party"
                className={`flex items-center gap-2 px-4 py-2 rounded-full font-black text-[10px] uppercase tracking-widest transition-all border backdrop-blur-xl shadow-2xl whitespace-nowrap ${
                  showWatchParty || room
                    ? 'bg-accent-red border-accent-red text-white'
                    : 'bg-black/40 border-white/10 text-white hover:bg-white/10'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span className="hidden md:inline">
                  {room ? `Party · ${room.roomId}` : 'Watch Party'}
                </span>
              </button>

              {activeType === 'tv' && (
                <button
                  onClick={() => {
                    setShowWatchParty(false);
                    setShowEpisodeList(!showEpisodeList);
                    resetHideTimer();
                  }}
                  className={`flex items-center gap-2 px-4 py-2 rounded-full font-black text-[10px] uppercase tracking-widest transition-all border backdrop-blur-xl shadow-2xl whitespace-nowrap ${
                    showEpisodeList 
                      ? 'bg-accent-red border-accent-red text-white' 
                      : 'bg-black/40 border-white/10 text-white hover:bg-white/10'
                  }`}
                >
                  <List className="w-3.5 h-3.5" />
                  <span className="hidden md:inline">Episodes</span>
                </button>
              )}

              <button
                onClick={() => {
                  toggleFullscreen();
                  resetHideTimer();
                }}
                title={isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
                className="p-2.5 bg-black/40 backdrop-blur-xl hover:bg-white/10 rounded-full transition-all border border-white/10 shadow-2xl text-white group"
              >
                {isFullscreen ? (
                  <Minimize className="w-6 h-6 group-hover:scale-110 transition-transform" />
                ) : (
                  <Maximize className="w-6 h-6 group-hover:scale-110 transition-transform" />
                )}
              </button>
            </div>
          </div>

          <iframe
            key={`${selectedServer}-${activeType}-${activeTmdbId}-${currentSeason}-${currentEpisode}-${syncNonce}`}
            ref={iframeRef}
            src={playerUrl}
            className="w-full h-full border-none"
            allowFullScreen
            allow="autoplay *; fullscreen *; encrypted-media *; picture-in-picture *"
            title="Video Player"
          />

          {/* Member autoplay unlock overlay */}
          {isNonHostMember && !hasJoinedPlayback && (
            <button
              type="button"
              onClick={syncToHost}
              disabled={syncStatus === 'syncing'}
              className="absolute inset-0 z-40 bg-black/75 backdrop-blur-sm flex flex-col items-center justify-center gap-4 text-white cursor-pointer group focus:outline-none disabled:cursor-not-allowed"
            >
              <span className="w-20 h-20 rounded-full bg-accent-red group-hover:bg-red-700 group-hover:scale-105 transition-all flex items-center justify-center shadow-2xl shadow-accent-red/30">
                <Play className="w-8 h-8 fill-white text-white ml-1" />
              </span>
              <span className="text-xl md:text-2xl font-black tracking-tight">
                {syncStatus === 'syncing' ? 'Syncing...' : 'Tap to join playback'}
              </span>
              <span className="text-xs text-text-secondary tabular-nums">
                {room?.state.playing ? 'Host is playing' : 'Host is paused'}
                {' · '}
                {formatSeconds(room ? getExpectedHostTime(room.state) : 0)}
              </span>
            </button>
          )}

          {/* Non-blocking Watch Party sync status text */}
          {inRoom && selectedServer === 'server2' && isStartingTogether && (
            <div className="absolute top-24 left-1/2 -translate-x-1/2 z-40 pointer-events-none px-3.5 py-1.5 rounded-full bg-black/75 backdrop-blur-md border border-white/10 text-xs font-semibold text-white/90 shadow-lg whitespace-nowrap">
              Starting together...
            </div>
          )}

          {isNonHostMember && hasJoinedPlayback && selectedServer === 'server2' && outOfSyncSeconds !== null && !isStartingTogether && (
            <div className="absolute top-24 left-1/2 -translate-x-1/2 z-40 pointer-events-none px-3.5 py-1.5 rounded-full bg-black/75 backdrop-blur-md border border-amber-500/30 text-xs font-semibold text-amber-300 shadow-lg whitespace-nowrap">
              {`Out of sync by ${outOfSyncSeconds.toFixed(1)}s, tap Re-sync`}
            </div>
          )}

          {/* Persistent Re-sync floating CTA when diverged and panels are closed */}
          {isNonHostMember && hasJoinedPlayback && (isMemberDiverged || outOfSyncSeconds !== null || syncStatus !== 'idle') && !showWatchParty && !showEpisodeList && (
            <button
              type="button"
              onClick={syncToHost}
              disabled={syncStatus === 'syncing'}
              title="Re-sync playback time and play/pause state to host"
              className={`absolute bottom-6 right-6 z-40 px-4 py-2.5 text-white rounded-full font-black text-xs uppercase tracking-wider shadow-2xl flex items-center gap-2 whitespace-nowrap transition-colors ${
                syncStatus === 'synced'
                  ? 'bg-emerald-600'
                  : 'bg-accent-red hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed'
              }`}
            >
              {syncStatus === 'synced' ? (
                <Check className="w-4 h-4" />
              ) : (
                <RefreshCw className={`w-4 h-4 ${syncStatus === 'syncing' ? 'animate-spin' : ''}`} />
              )}
              {syncStatus === 'syncing'
                ? 'Syncing...'
                : syncStatus === 'synced'
                  ? 'In sync'
                  : 'Re-sync'}
            </button>
          )}
        </>

        {/* Watch Party Side Panel */}
        <AnimatePresence>
          {showWatchParty && (
            <WatchPartyPanel
              currentMedia={{
                tmdbId: activeTmdbId,
                type: activeType,
                season: currentSeason,
                episode: currentEpisode,
                server: selectedServer,
                title: activeTitle || 'Untitled',
                posterPath: activePosterPath,
                backdropPath: activeBackdropPath,
                hostTime: progressRef.current,
                playing: selectedServer === 'server2' ? isHostPlayingRef.current : false,
              }}
              ownTime={localProgress}
              isMemberDiverged={isMemberDiverged}
              syncStatus={syncStatus}
              onSyncToHost={syncToHost}
              onClose={() => setShowWatchParty(false)}
              onLeaveRoom={onLeaveRoom}
            />
          )}
        </AnimatePresence>

        {/* Episode Sidebar */}
        <AnimatePresence>
          {showEpisodeList && activeType === 'tv' && (
            <motion.div
              initial={{ x: '100%' }}
              animate={{ x: 0 }}
              exit={{ x: '100%' }}
              transition={{ type: 'spring', damping: 30, stiffness: 300 }}
              className="absolute right-0 top-0 bottom-0 w-full md:w-[500px] bg-bg-primary/98 backdrop-blur-3xl border-l border-white/10 z-[160] flex flex-col shadow-[-20px_0_50px_rgba(0,0,0,0.5)]"
            >
              <div className="p-8 border-b border-white/5 space-y-6">
                <div className="flex items-center justify-between">
                  <h3 className="text-2xl font-black tracking-tighter uppercase italic text-accent-red">Episodes</h3>
                  <button 
                    onClick={() => setShowEpisodeList(false)}
                    className="p-2 hover:bg-white/10 rounded-full transition-colors border border-white/5"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <div className="flex items-center gap-4">
                  <div className="relative flex-1">
                    <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-muted" />
                    <input 
                      type="text"
                      placeholder="Search episodes..."
                      value={episodeSearch}
                      onChange={(e) => setEpisodeSearch(e.target.value)}
                      className="w-full bg-bg-secondary border border-white/10 rounded-xl pl-10 pr-4 py-2 text-[10px] font-bold uppercase tracking-widest outline-none focus:border-accent-red transition-all"
                    />
                  </div>
                  <div
                    title={isNonHostMember ? 'Only the host can change this' : undefined}
                    className={`flex items-center gap-2 bg-bg-secondary border border-white/10 rounded-xl px-4 py-2 ${
                      isNonHostMember ? 'opacity-50 cursor-not-allowed' : ''
                    }`}
                  >
                    <span className="text-[9px] font-black uppercase tracking-widest text-text-muted">Auto Next</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (isNonHostMember) return;
                        setAutoNext(!autoNext);
                      }}
                      disabled={isNonHostMember}
                      title={isNonHostMember ? 'Only the host can change this' : 'Toggle Auto Next'}
                      className={`text-accent-red ${isNonHostMember ? 'cursor-not-allowed' : ''}`}
                    >
                      {autoNext ? <ToggleRight className="w-5 h-5" /> : <Toggle className="w-5 h-5 opacity-40" />}
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-4">
                  <div
                    className="relative"
                    title={isNonHostMember ? 'Only the host can change this' : undefined}
                  >
                    <select 
                      value={currentSeason}
                      disabled={isNonHostMember}
                      title={isNonHostMember ? 'Only the host can change this' : undefined}
                      onChange={(e) => {
                        if (isNonHostMember) return;
                        setCurrentSeason(Number(e.target.value));
                      }}
                      className={`appearance-none bg-bg-secondary border border-white/10 rounded-xl px-6 py-2.5 text-xs font-black uppercase tracking-widest outline-none focus:border-accent-red transition-all pr-12 ${
                        isNonHostMember ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
                      }`}
                    >
                      {details?.seasons?.filter((s: any) => s.season_number > 0).map((s: any) => (
                        <option key={s.id} value={s.season_number}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                    <ChevronRight className="absolute right-4 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted pointer-events-none rotate-90" />
                  </div>
                  <span className="text-[10px] font-bold text-text-muted uppercase tracking-widest">
                    {filteredEpisodes?.length || 0} Episodes
                  </span>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-6 space-y-5 scrollbar-hide">
                {filteredEpisodes?.map((ep: any) => {
                  const isActive = currentEpisode === ep.episode_number;
                  return (
                    <button
                      key={ep.id}
                      type="button"
                      disabled={isNonHostMember}
                      title={isNonHostMember ? 'Only the host can change this' : undefined}
                      onClick={() => {
                        if (isNonHostMember) return;
                        handleEpisodeChange(currentSeason, ep.episode_number);
                      }}
                      className={`w-full flex gap-5 p-4 rounded-3xl transition-all border text-left group relative overflow-hidden ${
                        isActive 
                          ? 'bg-accent-red/10 border-accent-red/50 shadow-[0_0_30px_rgba(229,9,20,0.1)]' 
                          : isNonHostMember
                            ? 'bg-white/5 border-transparent'
                            : 'bg-white/5 border-transparent hover:bg-white/10 hover:border-white/20'
                      } ${isNonHostMember ? 'cursor-not-allowed opacity-80' : ''}`}
                    >
                      <div className="relative flex-shrink-0 w-36 md:w-44 aspect-video rounded-2xl overflow-hidden bg-bg-secondary shadow-lg">
                        <img
                          src={ep.still_path ? `https://image.tmdb.org/t/p/w300${ep.still_path}` : details?.backdrop_url}
                          alt=""
                          className="w-full h-full object-cover group-hover:scale-110 transition-transform duration-700"
                          referrerPolicy="no-referrer"
                        />
                        <div className={`absolute inset-0 flex items-center justify-center bg-black/50 transition-opacity duration-300 ${isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
                          <div className="w-10 h-10 rounded-full bg-white/20 backdrop-blur-md border border-white/20 flex items-center justify-center">
                            <Play className="w-5 h-5 fill-white text-white" />
                          </div>
                        </div>
                        {isActive && (
                          <div className="absolute top-2 left-2 px-2 py-0.5 bg-accent-red rounded-md text-[8px] font-black tracking-widest uppercase shadow-lg">
                            Watching
                          </div>
                        )}
                        <div className="absolute bottom-3 right-3 px-2 py-1 bg-black/70 backdrop-blur-md rounded-lg text-[10px] font-black tracking-tighter">
                          EP {ep.episode_number}
                        </div>
                      </div>
                      
                      <div className="flex-1 min-w-0 py-1">
                        <h4 className={`text-sm font-black tracking-tight truncate mb-1.5 ${isActive ? 'text-accent-red' : 'text-white'}`}>
                          {ep.name}
                        </h4>
                        <p className="text-[11px] text-text-secondary line-clamp-2 leading-relaxed font-medium opacity-80">
                          {ep.overview || "No description available for this episode."}
                        </p>
                        <div className="flex items-center gap-4 mt-3">
                          <span className="text-[10px] font-black text-text-muted flex items-center gap-1.5 bg-white/5 px-2 py-0.5 rounded-md">
                            <Star className="w-3 h-3 fill-yellow-500 text-yellow-500" />
                            {ep.vote_average?.toFixed(1) || 'N/A'}
                          </span>
                          <span className="text-[10px] font-black text-text-muted bg-white/5 px-2 py-0.5 rounded-md uppercase tracking-tighter">
                            {ep.runtime ? `${ep.runtime} MIN` : 'N/A'}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  );
};

const Star = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="currentColor">
    <path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z" />
  </svg>
);
