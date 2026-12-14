import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X, ChevronLeft, List, Play, ChevronRight, Search, ToggleLeft as Toggle, ToggleRight, Maximize, Minimize, Server, Users, RefreshCw, Check } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useMovieDetails, useTVSeason, useSaveProgress } from '../hooks/useMovies';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useWatchParty } from '../context/WatchPartyContext';
import { WatchPartyPanel } from './WatchPartyPanel';
import { isFinished } from '../utils/watchProgress';
import {
  VidCorePlayerAdapter,
  type ParsedVidCoreEvent,
} from '../lib/watchParty/playerAdapter';
import { PlaybackSyncController } from '../lib/watchParty/playbackSync';

const VIDCORE_ORIGIN = 'https://vidcore.io';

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
    serverToLocalWallMs,
    getExpectedHostTime,
    getNetworkRttMs,
    reportPrepLatencyMs,
    syncMetrics,
  } = useWatchParty();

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
      return Math.floor(getExpectedHostTime(room.state));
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
  const isMountedRef = useRef<boolean>(true);
  const lastTimeupdateAtRef = useRef<number>(Date.now());
  const iframeLoadStartMsRef = useRef<number | null>(null);
  const nextLoadModeRef = useRef<'join' | 'reload'>('join');
  const pendingLoadMeasureRef = useRef<'join' | 'reload' | null>(null);
  const pendingLoadCorrectRef = useRef<'join' | 'reload' | null>(null);
  const hasJoinedPlaybackRef = useRef<boolean>(hasJoinedPlayback);
  const isMemberDivergedRef = useRef<boolean>(isMemberDiverged);
  const hostSyncStartPendingRef = useRef<boolean>(false);
  const hostSyncPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const currentSeasonRef = useRef(currentSeason);
  currentSeasonRef.current = currentSeason;
  const currentEpisodeRef = useRef(currentEpisode);
  currentEpisodeRef.current = currentEpisode;

  const playerAdapterRef = useRef<VidCorePlayerAdapter | null>(null);
  const syncControllerRef = useRef<PlaybackSyncController | null>(null);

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
        const loadLead = syncControllerRef.current?.getLatencies().loadLatency ?? 4.5;
        const startWithLead = Math.floor(expected + (room.state.playing ? loadLead : 0));
        setHasJoinedPlayback(false);
        setIsMemberDiverged(false);
        nextLoadModeRef.current = 'join';
        setSyncAutoPlay(Boolean(room.state.playing));
        setSyncStartTime(startWithLead);
        setSyncNonce((n) => n + 1);
        progressRef.current = expected;
        setLocalProgress(expected);
        syncControllerRef.current?.suppressDivergence(2500);
      }
      setSelectedServer('server2');
    } else if (!isInRoomNow && wasInRoomRef.current) {
      syncControllerRef.current?.cancelScheduledPlay();
      hostSyncStartPendingRef.current = false;
      setSelectedServer('server2');
      setSyncStartTime(null);
      setSyncAutoPlay(null);
      setSyncStatus('idle');
      setOutOfSyncSeconds(null);
      setHasJoinedPlayback(true);
      setIsMemberDiverged(false);
      isHostPlayingRef.current = false;
    } else if (isInRoomNow && selectedServer !== 'server2') {
      setSelectedServer('server2');
    }
    wasInRoomRef.current = isInRoomNow;
  }, [room, isHost, selectedServer, startTime, getExpectedHostTime]);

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
      const loadLead = syncControllerRef.current?.getLatencies().loadLatency ?? 4.5;
      const startWithLead = Math.floor(expected + (room.state.playing ? loadLead : 0));
      nextLoadModeRef.current = 'join';
      setSyncAutoPlay(Boolean(room.state.playing));
      setSyncStartTime(startWithLead);
      setSyncNonce((n) => n + 1);
      progressRef.current = expected;
      setLocalProgress(expected);
      setIsMemberDiverged(false);
      syncControllerRef.current?.suppressDivergence(2500);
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

  const autoNextContextRef = useRef({
    autoNext,
    activeType,
    currentSeason,
    currentEpisode,
    seasonDetails,
    details,
  });
  autoNextContextRef.current = {
    autoNext,
    activeType,
    currentSeason,
    currentEpisode,
    seasonDetails,
    details,
  };

  const handleEpisodeChangeRef = useRef(handleEpisodeChange);
  handleEpisodeChangeRef.current = handleEpisodeChange;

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

  // Initialize VidCorePlayerAdapter + PlaybackSyncController cleanly once for this player lifecycle
  useEffect(() => {
    isMountedRef.current = true;

    const handleAdapterEvent = (parsed: ParsedVidCoreEvent) => {
      if (!isMountedRef.current) return;

      if (
        typeof parsed.currentTime === 'number' &&
        !Number.isNaN(parsed.currentTime) &&
        parsed.currentTime >= 0
      ) {
        progressRef.current = parsed.currentTime;
        setLocalProgress(parsed.currentTime);
        lastTimeupdateAtRef.current = Date.now();
      }

      if (typeof parsed.duration === 'number' && !Number.isNaN(parsed.duration) && parsed.duration > 0) {
        durationRef.current = parsed.duration;
        setLocalDuration(parsed.duration);
      }

      const prevHostPlaying = isHostPlayingRef.current;

      if (parsed.name === 'play') {
        isHostPlayingRef.current = true;
        if (durationRef.current > 0 && progressRef.current < durationRef.current * 0.8) {
          endedSavedKeyRef.current = null;
        }
      } else if (parsed.name === 'pause' || parsed.name === 'ended') {
        isHostPlayingRef.current = false;
      } else if (parsed.name === 'playerstatus') {
        if (typeof parsed.playing === 'boolean' && !hostSyncStartPendingRef.current) {
          isHostPlayingRef.current = parsed.playing;
        }
      }

      // Measure loadLatency & trigger post-load join sync for non-host Watch Party loads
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
            const loadMs = Math.max(0, Date.now() - iframeLoadStartMsRef.current);
            syncControllerRef.current?.recordLoadDurationMs(loadMs);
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
          if (hasJoinedPlaybackRef.current && !syncControllerRef.current?.isSyncingNow()) {
            void syncControllerRef.current?.correctTo('join', {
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

      // Watch Party host & guest playback event handling
      const activeRoom = roomRef.current;
      if (activeRoom && selectedServerRef.current === 'server2') {
        const hasMsgTime =
          typeof parsed.currentTime === 'number' &&
          !Number.isNaN(parsed.currentTime) &&
          parsed.currentTime >= 0;

        if (isHostRef.current) {
          if (
            !parsed.isProgrammatic &&
            (parsed.name === 'play' || parsed.name === 'pause' || parsed.name === 'seeked')
          ) {
            const seekWhilePlaying =
              parsed.name === 'seeked' &&
              (parsed.playing === true || (parsed.playing !== false && prevHostPlaying));

            if (parsed.name === 'play' || seekWhilePlaying) {
              hostSyncStartPendingRef.current = true;
              if (hostSyncPendingTimerRef.current) clearTimeout(hostSyncPendingTimerRef.current);
              hostSyncPendingTimerRef.current = setTimeout(() => {
                hostSyncStartPendingRef.current = false;
              }, 3000);

              playerAdapterRef.current?.pause();
              isHostPlayingRef.current = false;
              setIsStartingTogether(true);

              if (hasMsgTime) {
                const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
                const sampleAgeMs = Math.max(0, nowPerf - parsed.capturedPerfMs);
                sendHostPlayback('play', parsed.currentTime!, { sampleAgeMs });
              } else {
                void playerAdapterRef.current?.getStatus(600).then((st) => {
                  if (!isMountedRef.current || !roomRef.current || !isHostRef.current) {
                    hostSyncStartPendingRef.current = false;
                    return;
                  }
                  const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
                  const freshTime = st ? st.currentTime : Math.max(0, progressRef.current);
                  const sampleAgeMs = st ? Math.max(0, nowPerf - st.capturedPerfMs) : 0;
                  sendHostPlayback('play', freshTime, { sampleAgeMs });
                });
              }
            } else if (parsed.name === 'pause') {
              syncControllerRef.current?.cancelScheduledPlay();
              hostSyncStartPendingRef.current = false;
              if (hasMsgTime) {
                const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
                sendHostPlayback('pause', parsed.currentTime!, {
                  sampleAgeMs: Math.max(0, nowPerf - parsed.capturedPerfMs),
                });
              } else {
                void playerAdapterRef.current?.getStatus(600).then((st) => {
                  if (!isMountedRef.current || !roomRef.current || !isHostRef.current) return;
                  const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
                  const freshTime = st ? st.currentTime : Math.max(0, progressRef.current);
                  const sampleAgeMs = st ? Math.max(0, nowPerf - st.capturedPerfMs) : 0;
                  sendHostPlayback('pause', freshTime, { sampleAgeMs });
                });
              }
            } else if (parsed.name === 'seeked') {
              if (hasMsgTime) {
                const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
                sendHostPlayback('seek', parsed.currentTime!, {
                  sampleAgeMs: Math.max(0, nowPerf - parsed.capturedPerfMs),
                });
              } else {
                void playerAdapterRef.current?.getStatus(600).then((st) => {
                  if (!isMountedRef.current || !roomRef.current || !isHostRef.current) return;
                  const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
                  const freshTime = st ? st.currentTime : Math.max(0, progressRef.current);
                  const sampleAgeMs = st ? Math.max(0, nowPerf - st.capturedPerfMs) : 0;
                  sendHostPlayback('seek', freshTime, { sampleAgeMs });
                });
              }
            }
          }
        } else {
          // Non-host members never broadcast playback events
          if (!hasJoinedPlaybackRef.current) {
            if (!syncControllerRef.current?.isSyncingNow() && parsed.name === 'play') {
              playerAdapterRef.current?.pause();
            }
          } else if (
            !parsed.isProgrammatic &&
            syncControllerRef.current?.canEvaluateAutoDrift()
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
      const autoCtx = autoNextContextRef.current;
      if (parsed.name === 'ended' && !isNonHost && autoCtx.autoNext && autoCtx.activeType === 'tv') {
        const nextEp = autoCtx.seasonDetails?.episodes?.find(
          (e: any) => e.episode_number === autoCtx.currentEpisode + 1
        );
        if (nextEp) {
          handleEpisodeChangeRef.current(autoCtx.currentSeason, nextEp.episode_number);
        } else if (autoCtx.details?.seasons) {
          const nextSeason = autoCtx.details.seasons.find(
            (s: any) => s.season_number === autoCtx.currentSeason + 1
          );
          if (nextSeason) {
            handleEpisodeChangeRef.current(nextSeason.season_number, 1);
          }
        }
      }
    };

    const adapter = new VidCorePlayerAdapter({
      origin: VIDCORE_ORIGIN,
      getIframeWindow: () => iframeRef.current?.contentWindow ?? null,
      isEnabled: () => selectedServerRef.current === 'server2',
      metrics: syncMetrics,
      onEvent: handleAdapterEvent,
    });

    const controller = new PlaybackSyncController(adapter, syncMetrics, {
      getRoomState: () => roomRef.current?.state ?? null,
      fetchLatestRoomState,
      getEstimatedServerNow,
      getExpectedHostTime,
      getNetworkRttMs,
      serverToLocalWallMs,
      reportPrepLatencyMs,
      onEpisodeSync: (s, e) => {
        if (s && s !== currentSeasonRef.current) setCurrentSeason(s);
        if (e && e !== currentEpisodeRef.current) setCurrentEpisode(e);
      },
      onProgressUpdate: (timeSec, playing) => {
        progressRef.current = timeSec;
        setLocalProgress(timeSec);
        lastTimeupdateAtRef.current = Date.now();
        if (typeof playing === 'boolean' && isHostRef.current && !hostSyncStartPendingRef.current) {
          isHostPlayingRef.current = playing;
        }
      },
      onSyncStatusChange: setSyncStatus,
      onStartingTogetherChange: setIsStartingTogether,
      onDivergedChange: setIsMemberDiverged,
      onOutOfSyncChange: setOutOfSyncSeconds,
      onTriggerIframeReload: (startAtTarget, playing) => {
        nextLoadModeRef.current = 'reload';
        setSyncAutoPlay(playing);
        setSyncStartTime(startAtTarget);
        setSyncNonce((n) => n + 1);
      },
    });

    playerAdapterRef.current = adapter;
    syncControllerRef.current = controller;
    const detachAdapter = adapter.attach();

    return () => {
      isMountedRef.current = false;
      if (hostSyncPendingTimerRef.current) {
        clearTimeout(hostSyncPendingTimerRef.current);
      }
      controller.destroy();
      detachAdapter();
      playerAdapterRef.current = null;
      syncControllerRef.current = null;
    };
  }, [
    syncMetrics,
    fetchLatestRoomState,
    getEstimatedServerNow,
    getExpectedHostTime,
    getNetworkRttMs,
    serverToLocalWallMs,
    reportPrepLatencyMs,
    sendHostPlayback,
    buildProgressDataFromRefs,
  ]);

  const syncToHost = useCallback(async () => {
    const controller = syncControllerRef.current;
    if (!controller || controller.isSyncingNow() || !roomRef.current) return;
    const isInitialJoin = !hasJoinedPlaybackRef.current;
    if (isInitialJoin) {
      setHasJoinedPlayback(true);
      pendingLoadCorrectRef.current = null;
    }
    setOutOfSyncSeconds(null);
    resetHideTimer();
    await controller.correctTo(isInitialJoin ? 'join' : 'resync', {
      fetchFreshState: true,
      showBadge: true,
    });
  }, []);

  // Host emits host_time every 2 seconds with exact monotonic sampleAgeMs from VidCore's reply
  useEffect(() => {
    if (!room || !isHost) return;
    let cancelled = false;

    const emitHeartbeat = async () => {
      const adapter = playerAdapterRef.current;
      const controller = syncControllerRef.current;
      if (
        !adapter ||
        !controller ||
        selectedServerRef.current !== 'server2' ||
        controller.isScheduledPlayActive() ||
        hostSyncStartPendingRef.current ||
        controller.isSyncingNow()
      ) {
        return;
      }

      const status = await adapter.getStatus(800);
      if (
        cancelled ||
        !roomRef.current ||
        !isHostRef.current ||
        controller.isScheduledPlayActive() ||
        hostSyncStartPendingRef.current ||
        controller.isSyncingNow()
      ) {
        return;
      }

      const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (status && Number.isFinite(status.currentTime) && status.currentTime >= 0) {
        progressRef.current = status.currentTime;
        setLocalProgress(status.currentTime);
        lastTimeupdateAtRef.current = Date.now();
        if (typeof status.playing === 'boolean') {
          isHostPlayingRef.current = status.playing;
        }
        const sampleAgeMs = Math.max(0, nowPerf - status.capturedPerfMs);
        sendHostTime(status.currentTime, isHostPlayingRef.current, {
          sampleAgeMs,
          duration: status.duration || durationRef.current || undefined,
        });
      } else {
        // Fallback when VidCore didn't reply to getStatus in time
        const sampleAgeMs = Math.max(0, Date.now() - lastTimeupdateAtRef.current);
        sendHostTime(Math.max(0, Number(progressRef.current) || 0), isHostPlayingRef.current, {
          sampleAgeMs: Math.min(3000, sampleAgeMs),
          duration: durationRef.current || undefined,
        });
      }
    };

    void emitHeartbeat();
    const interval = setInterval(() => {
      void emitHeartbeat();
    }, 2000);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [room?.roomId, isHost, sendHostTime]);

  // Everyone (host included): subscribe to scheduled play/seek and guest pause
  useEffect(() => {
    return subscribeHostPlayback((event) => {
      const controller = syncControllerRef.current;
      if (!controller || !roomRef.current || selectedServerRef.current !== 'server2') return;
      if (!isHostRef.current && (!hasJoinedPlaybackRef.current || isMemberDivergedRef.current)) {
        return;
      }
      if (isHostRef.current && event.action !== 'pause') {
        hostSyncStartPendingRef.current = false;
      }
      controller.handleScheduledPlaybackEvent(event, isHostRef.current);
    });
  }, [subscribeHostPlayback]);

  // Member: automatic drift correction on host_time heartbeat via PlaybackSyncController
  useEffect(() => {
    return subscribeHostTime((payload) => {
      const controller = syncControllerRef.current;
      if (!controller || !roomRef.current || isHostRef.current || selectedServerRef.current !== 'server2') {
        return;
      }
      if (!hasJoinedPlaybackRef.current || isMemberDivergedRef.current) {
        return;
      }
      void controller.handleHeartbeat(payload);
    });
  }, [subscribeHostTime]);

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
    playerAdapterRef.current?.resetForReload();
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
