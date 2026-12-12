import React, { useState, useEffect, useRef } from 'react';
import { X, ChevronLeft, List, Play, ChevronRight, Search, ToggleLeft as Toggle, ToggleRight, Maximize, Minimize, Server, Users } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useMovieDetails, useTVSeason, useSaveProgress } from '../hooks/useMovies';
import { useWatchParty } from '../context/WatchPartyContext';
import { WatchPartyPanel } from './WatchPartyPanel';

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
  const { room, isHost, sendHostUpdate, sendHostTime } = useWatchParty();

  const useRoomDefaults = Boolean(room && (!tmdbId || room.state.tmdbId === tmdbId));
  const [currentSeason, setCurrentSeason] = useState(useRoomDefaults ? (room?.state.season || season) : season);
  const [currentEpisode, setCurrentEpisode] = useState(useRoomDefaults ? (room?.state.episode || episode) : episode);
  const [selectedServer, setSelectedServer] = useState<'server1' | 'server2'>(room?.state.server || 'server1');
  const [showEpisodeList, setShowEpisodeList] = useState(false);
  const [showWatchParty, setShowWatchParty] = useState(initialShowWatchParty);
  const [episodeSearch, setEpisodeSearch] = useState('');
  const [autoNext, setAutoNext] = useState(true);
  const [syncStartTime, setSyncStartTime] = useState<number | null>(null);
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
  const activeTmdbId = inRoom && room?.state.tmdbId ? room.state.tmdbId : tmdbId;
  const activeType = inRoom && room?.state.type ? room.state.type : type;
  const activeTitle = inRoom && room?.state.title ? room.state.title : title;
  const activePosterPath = inRoom && room?.state.posterPath !== undefined ? room.state.posterPath : posterPath;
  const activeBackdropPath = inRoom && room?.state.backdropPath !== undefined ? room.state.backdropPath : backdropPath;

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

  // Sync member's player to host's state updates (movie / episode / server)
  useEffect(() => {
    if (!room || isHost) return;
    if (room.state.season && room.state.season !== currentSeason) {
      setCurrentSeason(room.state.season);
    }
    if (room.state.episode && room.state.episode !== currentEpisode) {
      setCurrentEpisode(room.state.episode);
    }
    if (room.state.server && room.state.server !== selectedServer) {
      setSelectedServer(room.state.server);
    }
  }, [
    room?.state.tmdbId,
    room?.state.type,
    room?.state.season,
    room?.state.episode,
    room?.state.server,
    isHost,
  ]);

  // Host emits current progress (from postMessage progressRef) every 5 seconds
  useEffect(() => {
    if (!room || !isHost) return;
    sendHostTime(progressRef.current);
    const interval = setInterval(() => {
      sendHostTime(progressRef.current);
    }, 5000);
    return () => clearInterval(interval);
  }, [room?.roomId, isHost, sendHostTime]);

  const handleEpisodeChange = (s: number, e: number) => {
    const duration = localDuration || (details?.episode_run_time?.[0] || 45) * 60;
    
    saveProgress({
      tmdb_id: activeTmdbId,
      media_type: activeType,
      title: activeTitle,
      poster_path: getCleanPath(activePosterPath || details?.poster_url),
      backdrop_path: getCleanPath(activeBackdropPath || details?.backdrop_url),
      season: currentSeason,
      episode: currentEpisode,
      progress_seconds: Math.floor(localProgress),
      duration_seconds: Math.floor(duration)
    });

    setCurrentSeason(s);
    setCurrentEpisode(e);
    setSyncStartTime(null);
    setLocalProgress(0);
    progressRef.current = 0;

    if (room && isHost) {
      sendHostUpdate({
        season: s,
        episode: e,
        hostTime: 0,
      });
    }

    if (window.innerWidth < 768) setShowEpisodeList(false);
  };

  const handleServerChange = (server: 'server1' | 'server2') => {
    setSelectedServer(server);
    setSyncStartTime(null);
    resetHideTimer();
    if (room && isHost) {
      sendHostUpdate({
        server,
        hostTime: progressRef.current,
      });
    }
  };

  const handleSyncToHost = (hostTime: number) => {
    const target = Math.max(0, Math.floor(hostTime));
    setSyncStartTime(target);
    setSyncNonce((n) => n + 1);
    setLocalProgress(target);
    progressRef.current = target;
  };

  const handleClose = () => {
    const duration = durationRef.current || (activeType === 'movie' 
      ? (details?.runtime || 120) * 60 
      : (details?.episode_run_time?.[0] || 45) * 60);

    saveProgress({
      tmdb_id: activeTmdbId,
      media_type: activeType,
      title: activeTitle,
      poster_path: getCleanPath(activePosterPath || details?.poster_url),
      backdrop_path: getCleanPath(activeBackdropPath || details?.backdrop_url),
      season: activeType === 'tv' ? currentSeason : 0,
      episode: activeType === 'tv' ? currentEpisode : 0,
      progress_seconds: Math.floor(progressRef.current),
      duration_seconds: Math.floor(duration)
    });
    onClose();
  };

  // Watch Progress Listener from Videasy Player
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      let msg: any = event.data;
      if (typeof msg === 'string') {
        try {
          msg = JSON.parse(msg);
        } catch (e) {
          return;
        }
      }
      if (!msg || typeof msg !== 'object') return;

      let watched: number | undefined;
      let dur: number | undefined;

      if (msg.data && typeof msg.data === 'object') {
        if (msg.data.progress && typeof msg.data.progress === 'object') {
          watched = msg.data.progress.watched ?? msg.data.progress.currentTime ?? msg.data.progress.time;
          dur = msg.data.progress.duration;
        } else if (typeof msg.data.progress === 'number') {
          watched = msg.data.progress;
          dur = msg.data.duration;
        } else {
          watched = msg.data.currentTime ?? msg.data.time ?? msg.data.watched ?? msg.data.position ?? msg.data.seconds;
          dur = msg.data.duration ?? msg.data.totalDuration ?? msg.data.length;
        }
      } else if (msg.progress && typeof msg.progress === 'object') {
        watched = msg.progress.watched ?? msg.progress.currentTime ?? msg.progress.time;
        dur = msg.progress.duration;
      } else if (typeof msg.progress === 'number') {
        watched = msg.progress;
        dur = msg.duration;
      } else if (
        msg.currentTime !== undefined ||
        msg.time !== undefined ||
        msg.watched !== undefined ||
        msg.position !== undefined ||
        msg.seconds !== undefined
      ) {
        watched = msg.currentTime ?? msg.time ?? msg.watched ?? msg.position ?? msg.seconds;
        dur = msg.duration ?? msg.totalDuration ?? msg.length;
      }

      if (typeof watched === 'number' && !isNaN(watched) && watched >= 0) {
        progressRef.current = watched;
        setLocalProgress(watched);
        if (typeof dur === 'number' && !isNaN(dur) && dur > 0) {
          durationRef.current = dur;
          setLocalDuration(dur);
        }
      }

      if (
        msg.type === 'nextEpisode' ||
        msg.event === 'nextEpisode' ||
        msg.action === 'nextEpisode' ||
        msg.type === 'NEXT_EPISODE'
      ) {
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
  }, [currentSeason, currentEpisode, seasonDetails, details]);

  // Initialize localProgress and ref correctly when startTime changes
  useEffect(() => {
    setLocalProgress(startTime);
    progressRef.current = startTime;
  }, [startTime, activeTmdbId, currentSeason, currentEpisode]);

  // Auto-next logic - reading from refs for stability
  useEffect(() => {
    if (!autoNext || activeType !== 'tv' || !details || !seasonDetails) return;
    
    const checkAutoNext = () => {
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
  }, [autoNext, activeType, details, seasonDetails, currentEpisode, currentSeason]);

  useEffect(() => {
    const buildProgressData = () => {
      const duration = durationRef.current || (activeType === 'movie' 
        ? (details?.runtime || 120) * 60 
        : (details?.episode_run_time?.[0] || 45) * 60);

      return {
        tmdb_id: activeTmdbId,
        media_type: activeType,
        title: activeTitle,
        poster_path: getCleanPath(activePosterPath || details?.poster_url),
        backdrop_path: getCleanPath(activeBackdropPath || details?.backdrop_url),
        season: activeType === 'tv' ? currentSeason : 0,
        episode: activeType === 'tv' ? currentEpisode : 0,
        progress_seconds: Math.floor(progressRef.current),
        duration_seconds: Math.floor(duration)
      };
    };

    const saveInterval = setInterval(() => {
      saveProgress(buildProgressData());
    }, 15000);

    const handleUnload = () => {
      const data = buildProgressData();
      const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
      
      try {
        if (navigator.sendBeacon) {
          navigator.sendBeacon('/api/user/progress', blob);
        } else {
          saveProgress(data);
        }
      } catch (e) {
        saveProgress(data);
      }
    };

    // Immediate save after mount so it appears in Continue Watching right away
    const initialSaveTimeout = setTimeout(() => {
      saveProgress(buildProgressData());
    }, 2000);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleUnload();
      }
    };

    window.addEventListener('beforeunload', handleUnload);
    window.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(saveInterval);
      clearTimeout(initialSaveTimeout);
      window.removeEventListener('beforeunload', handleUnload);
      window.removeEventListener('visibilitychange', handleVisibilityChange);
      handleUnload();
    };
  }, [activeTmdbId, activeType, currentSeason, currentEpisode, activeTitle, activePosterPath, activeBackdropPath, details]);

  const effectiveStartTime = syncStartTime !== null ? syncStartTime : startTime;
  const timeParams = effectiveStartTime > 0 ? `&startAt=${effectiveStartTime}&t=${effectiveStartTime}&progress=${effectiveStartTime}` : '';
  const playerUrl = selectedServer === 'server1'
    ? (activeType === 'movie'
        ? `https://embedmaster.link/movie/${activeTmdbId}`
        : `https://embedmaster.link/tv/${activeTmdbId}/${currentSeason}/${currentEpisode}`)
    : (activeType === 'movie'
        ? `https://player.videasy.net/movie/${activeTmdbId}?color=E50914&overlay=true&autoplay=true${timeParams}`
        : `https://player.videasy.net/tv/${activeTmdbId}/${currentSeason}/${currentEpisode}?color=E50914&overlay=true&autoplay=true&nextEpisode=true${timeParams}`);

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
                  title="Server 1 (EmbedMaster)"
                  className={`px-3 py-1 rounded-full font-black text-[10px] uppercase tracking-widest transition-all whitespace-nowrap ${
                    selectedServer === 'server1'
                      ? 'bg-accent-red text-white shadow-lg shadow-accent-red/20'
                      : 'text-white/60 hover:text-white hover:bg-white/10'
                  }`}
                >
                  Server 1
                </button>
                <button
                  onClick={() => handleServerChange('server2')}
                  title="Server 2 (Videasy)"
                  className={`px-3 py-1 rounded-full font-black text-[10px] uppercase tracking-widest transition-all whitespace-nowrap ${
                    selectedServer === 'server2'
                      ? 'bg-accent-red text-white shadow-lg shadow-accent-red/20'
                      : 'text-white/60 hover:text-white hover:bg-white/10'
                  }`}
                >
                  Server 2
                </button>
              </div>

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
            allow="autoplay *; fullscreen *; encrypted-media *; picture-in-picture *; display-capture *; clipboard-write *; clipboard-read *; screen-wake-lock *; web-share *; accelerometer *; gyroscope *"
            title="Video Player"
          />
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
              }}
              ownTime={localProgress}
              onSyncToHost={handleSyncToHost}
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
                  <div className="flex items-center gap-2 bg-bg-secondary border border-white/10 rounded-xl px-4 py-2">
                    <span className="text-[9px] font-black uppercase tracking-widest text-text-muted">Auto Next</span>
                    <button onClick={() => setAutoNext(!autoNext)} className="text-accent-red">
                      {autoNext ? <ToggleRight className="w-5 h-5" /> : <Toggle className="w-5 h-5 opacity-40" />}
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-4">
                  <div className="relative">
                    <select 
                      value={currentSeason}
                      onChange={(e) => setCurrentSeason(Number(e.target.value))}
                      className="appearance-none bg-bg-secondary border border-white/10 rounded-xl px-6 py-2.5 text-xs font-black uppercase tracking-widest outline-none focus:border-accent-red transition-all pr-12 cursor-pointer"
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
                      onClick={() => handleEpisodeChange(currentSeason, ep.episode_number)}
                      className={`w-full flex gap-5 p-4 rounded-3xl transition-all border text-left group relative overflow-hidden ${
                        isActive 
                          ? 'bg-accent-red/10 border-accent-red/50 shadow-[0_0_30px_rgba(229,9,20,0.1)]' 
                          : 'bg-white/5 border-transparent hover:bg-white/10 hover:border-white/20'
                      }`}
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
