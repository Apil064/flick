import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { X, Play, Plus, Star, Clock, Calendar, ChevronLeft, ChevronRight, Check, Users, RotateCcw } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useMovieDetails, useMovieCredits, useRelated, useAddToWatchlist, useRemoveFromWatchlist, useWatchlist, useTVSeason, useWatchHistory } from '../hooks/useMovies';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { isFinished } from '../utils/watchProgress';
import { EmbedPlayer } from '../components/EmbedPlayer';
import { useUser } from '@clerk/clerk-react';
import { useWatchParty } from '../context/WatchPartyContext';

function getInitials(name?: string): string {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

interface MovieDetailProps {
  item: any;
  type: 'movie' | 'tv';
  onClose: () => void;
  onItemClick?: (item: any, type: 'movie' | 'tv') => void;
}

export const MovieDetail: React.FC<MovieDetailProps> = ({ item, type, onClose, onItemClick }) => {
  const { isSignedIn } = useUser();
  const { openWatchPartyModal } = useWatchParty();
  const [showPlayer, setShowPlayer] = useState(false);
  const [openWithWatchParty, setOpenWithWatchParty] = useState(false);
  const [selectedEpisode, setSelectedEpisode] = useState({
    season: item?.season || 1,
    episode: item?.episode || 1,
    startTime: item?.progress_seconds || 0,
    title: item?.title,
    posterPath: item?.poster_path || item?.poster_url?.replace('https://image.tmdb.org/t/p/w500', '').replace('https://image.tmdb.org/t/p/original', '').replace('https://image.tmdb.org/t/p/w780', ''),
    backdropPath: item?.backdrop_path || item?.backdrop_url?.replace('https://image.tmdb.org/t/p/original', '').replace('https://image.tmdb.org/t/p/w500', '').replace('https://image.tmdb.org/t/p/w780', '')
  });
  const [activeSeason, setActiveSeason] = useState(item?.season || 1);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const castScrollRef = useRef<HTMLDivElement>(null);
  const [canScrollCastLeft, setCanScrollCastLeft] = useState(false);
  const [canScrollCastRight, setCanScrollCastRight] = useState(false);
  const [isDraggingCast, setIsDraggingCast] = useState(false);
  const castDragStateRef = useRef({ startX: 0, scrollLeft: 0 });
  const [failedCastImages, setFailedCastImages] = useState<Record<string, boolean>>({});

  // ALL hooks must be called unconditionally before any early return
  const itemId = item?.id?.toString() ?? '';
  const { data: details, isLoading } = useMovieDetails(type, itemId);
  const { data: credits } = useMovieCredits(type, itemId);
  const { data: related } = useRelated(type, itemId);
  const { data: seasonDetails } = useTVSeason(itemId, activeSeason);
  const { data: watchlist } = useWatchlist();
  const { data: watchHistory } = useWatchHistory();

  const matchingHistory = (watchHistory || [])
    .filter((entry: any) => String(entry.tmdb_id) === String(itemId))
    .sort((a: any, b: any) => {
      const ta = new Date(a.last_watched || 0).getTime();
      const tb = new Date(b.last_watched || 0).getTime();
      return tb - ta;
    });
  const latestSaved = matchingHistory[0];
  const savedProgressSec = Math.max(0, Number(latestSaved?.progress_seconds) || 0);
  const savedDurationSec = Math.max(0, Number(latestSaved?.duration_seconds) || 0);
  const savedIsFinished = Boolean(latestSaved && isFinished(savedProgressSec, savedDurationSec));
  const hasSavedProgress = Boolean(latestSaved && savedProgressSec > 0 && !savedIsFinished);
  const savedSeason = type === 'tv' ? Math.max(1, Number(latestSaved?.season) || 1) : 1;
  const savedEpisode = type === 'tv' ? Math.max(1, Number(latestSaved?.episode) || 1) : 1;

  const { data: savedSeasonDetails } = useTVSeason(
    itemId,
    type === 'tv' && latestSaved ? savedSeason : 0
  );

  const { mutate: addToWatchlist } = useAddToWatchlist();
  const { mutate: removeFromWatchlist } = useRemoveFromWatchlist();

  const checkCastScroll = useCallback(() => {
    const el = castScrollRef.current;
    if (!el) return;
    setCanScrollCastLeft(el.scrollLeft > 2);
    setCanScrollCastRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 2);
  }, []);

  // Scroll modal back to top when title changes
  useEffect(() => {
    contentScrollRef.current?.scrollTo({ top: 0 });
    if (castScrollRef.current) {
      castScrollRef.current.scrollLeft = 0;
    }
    setFailedCastImages({});
    checkCastScroll();
  }, [itemId, checkCastScroll]);

  // Update arrow button visibility on resize or cast data load
  useEffect(() => {
    checkCastScroll();
    window.addEventListener('resize', checkCastScroll);
    return () => window.removeEventListener('resize', checkCastScroll);
  }, [credits?.cast, checkCastScroll]);

  // Native non-passive wheel handler so wheel scrolls cast row sideways without scrolling page/modal
  useEffect(() => {
    const el = castScrollRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (delta === 0) return;

      e.preventDefault();
      e.stopPropagation();
      el.scrollLeft += delta;
      checkCastScroll();
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [credits?.cast, checkCastScroll]);

  // Click-and-drag scrolling handlers (window listeners prevent sticking when cursor exits row)
  useEffect(() => {
    if (!isDraggingCast) return;

    const handleMouseMove = (e: MouseEvent) => {
      const el = castScrollRef.current;
      if (!el) return;
      e.preventDefault();
      const dx = e.pageX - castDragStateRef.current.startX;
      el.scrollLeft = castDragStateRef.current.scrollLeft - dx * 1.5;
      checkCastScroll();
    };

    const handleMouseUp = () => {
      setIsDraggingCast(false);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDraggingCast, checkCastScroll]);

  const handleCastMouseDown = (e: React.MouseEvent) => {
    const el = castScrollRef.current;
    if (!el || e.button !== 0) return;
    castDragStateRef.current = {
      startX: e.pageX,
      scrollLeft: el.scrollLeft,
    };
    setIsDraggingCast(true);
  };

  const scrollCast = (direction: 'left' | 'right') => {
    const el = castScrollRef.current;
    if (!el) return;
    const distance = Math.max(240, el.clientWidth * 0.75);
    el.scrollBy({
      left: direction === 'left' ? -distance : distance,
      behavior: 'smooth',
    });
  };

  const detailDocName = item?.title || item?.name || details?.title;
  const detailDocYear = item?.release_year || details?.release_year;
  useDocumentTitle(
    detailDocName
      ? detailDocYear
        ? `${detailDocName} (${detailDocYear})`
        : detailDocName
      : null
  );

  // Early return AFTER all hooks
  if (!item) return null;

  const isInWatchlist = watchlist?.some((w: any) => String(w.tmdb_id) === String(item.id));

  let nextTvEpisode: { season: number; episode: number } | null = null;
  if (type === 'tv' && savedIsFinished) {
    const savedSeasonInfo = details?.seasons?.find(
      (s: any) => Number(s.season_number) === savedSeason
    );
    const hasNextInSameSeason =
      Boolean(
        savedSeasonDetails?.episodes?.some(
          (e: any) => Number(e.episode_number) === savedEpisode + 1
        )
      ) || (Number(savedSeasonInfo?.episode_count) || 0) > savedEpisode;

    if (hasNextInSameSeason) {
      nextTvEpisode = { season: savedSeason, episode: savedEpisode + 1 };
    } else if (Array.isArray(details?.seasons)) {
      const nextSeason = details.seasons
        .filter(
          (s: any) =>
            Number(s.season_number) > savedSeason &&
            (s.episode_count === undefined || Number(s.episode_count) > 0)
        )
        .sort((a: any, b: any) => Number(a.season_number) - Number(b.season_number))[0];
      if (nextSeason) {
        nextTvEpisode = { season: Number(nextSeason.season_number), episode: 1 };
      }
    }
  }

  const formatTimeLeft = (progressSec: number, durationSec: number): string => {
    if (durationSec <= 0) return '';
    const remaining = Math.max(0, durationSec - progressSec);
    if (remaining <= 0) return '0m left';
    const hours = Math.floor(remaining / 3600);
    const mins = Math.floor((remaining % 3600) / 60);
    if (hours > 0) return `${hours}h ${mins}m left`;
    if (mins > 0) return `${mins}m left`;
    return '<1m left';
  };
  const resumeTimeLeft = hasSavedProgress ? formatTimeLeft(savedProgressSec, savedDurationSec) : '';

  const handleWatchNow = (s = 1, e = 1, t = 0, withWatchParty = false) => {
    const cleanPoster = item.poster_path || item.poster_url?.replace('https://image.tmdb.org/t/p/w500', '').replace('https://image.tmdb.org/t/p/original', '').replace('https://image.tmdb.org/t/p/w780', '');
    const cleanBackdrop = item.backdrop_path || item.backdrop_url?.replace('https://image.tmdb.org/t/p/original', '').replace('https://image.tmdb.org/t/p/w500', '').replace('https://image.tmdb.org/t/p/w780', '');

    setSelectedEpisode({
      season: s,
      episode: e,
      startTime: t,
      title: item.title,
      posterPath: cleanPoster,
      backdropPath: cleanBackdrop
    });
    setOpenWithWatchParty(withWatchParty);
    setShowPlayer(true);
  };

  const handleWatchPartyClick = () => {
    const cleanPoster = item.poster_path || item.poster_url?.replace('https://image.tmdb.org/t/p/w500', '').replace('https://image.tmdb.org/t/p/original', '').replace('https://image.tmdb.org/t/p/w780', '');
    const cleanBackdrop = item.backdrop_path || item.backdrop_url?.replace('https://image.tmdb.org/t/p/original', '').replace('https://image.tmdb.org/t/p/w500', '').replace('https://image.tmdb.org/t/p/w780', '');

    openWatchPartyModal(
      {
        tmdbId: item.id.toString(),
        type,
        season: activeSeason,
        episode: 1,
        title: item.title || item.name,
        posterPath: cleanPoster,
        backdropPath: cleanBackdrop,
        hostTime: item.progress_seconds || 0,
      },
      () => handleWatchNow(activeSeason, 1, item.progress_seconds || 0, true)
    );
  };

  const handleWatchlistClick = () => {
    if (!isSignedIn) return;

    if (isInWatchlist) {
      removeFromWatchlist(String(item.id));
    } else {
      addToWatchlist({
        tmdb_id: item.id,
        media_type: type,
        title: item.title,
        poster_path: item.poster_url?.replace('https://image.tmdb.org/t/p/w500', '').replace('https://image.tmdb.org/t/p/original', '').replace('https://image.tmdb.org/t/p/w780', ''),
        backdrop_path: item.backdrop_url?.replace('https://image.tmdb.org/t/p/original', '').replace('https://image.tmdb.org/t/p/w500', '').replace('https://image.tmdb.org/t/p/w780', ''),
        overview: item.description,
        vote_average: item.rating,
        release_date: item.release_year
      });
    }
  };

  const backdropUrl = item.backdrop_url || item.poster_url;
  const posterUrl = item.poster_url;
  const rating = item.rating?.toFixed(1) || 'N/A';
  const year = item.release_year;

  return (
    <>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-[150] bg-black/80 backdrop-blur-md flex items-center justify-center p-4 md:p-10"
        onClick={onClose}
      >
        <motion.div
          initial={{ scale: 0.9, opacity: 0, y: 20 }}
          animate={{ scale: 1, opacity: 1, y: 0 }}
          exit={{ scale: 0.9, opacity: 0, y: 20 }}
          className="relative w-full max-w-6xl max-h-[90vh] bg-bg-primary rounded-3xl overflow-hidden shadow-2xl flex flex-col md:flex-row"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={onClose}
            className="absolute top-6 right-6 z-50 p-2 bg-black/40 hover:bg-black/60 rounded-full transition-colors border border-white/10"
          >
            <X className="w-6 h-6" />
          </button>

          {/* Left Side: Poster */}
          <div className="hidden md:block w-1/3 relative">
            <img
              src={posterUrl}
              alt={item.title || item.name}
              className="w-full h-full object-cover"
              referrerPolicy="no-referrer"
            />
            <div className="absolute inset-0 bg-gradient-to-r from-transparent to-bg-primary" />
          </div>

          {/* Right Side: Content */}
          <div ref={contentScrollRef} className="flex-1 overflow-y-auto p-8 md:p-12 space-y-8 no-scrollbar">
            {/* Backdrop for mobile */}
            <div className="md:hidden absolute top-0 left-0 right-0 h-64 -z-10">
              <img
                src={backdropUrl}
                alt=""
                className="w-full h-full object-cover opacity-40"
                referrerPolicy="no-referrer"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-bg-primary to-transparent" />
            </div>

            <div className="space-y-4 pt-20 md:pt-0">
              <div className="flex items-center gap-3">
                <span className="px-3 py-1 bg-accent-red text-[10px] font-black uppercase rounded">
                  {type === 'movie' ? 'Movie' : 'TV Series'}
                </span>
                {details?.genres?.map((g: any) => (
                  <span key={g.id} className="text-xs font-medium text-text-secondary">
                    {g.name}
                  </span>
                ))}
              </div>

              <h1 className="text-4xl md:text-6xl font-black tracking-tighter leading-none">
                {item.title}
              </h1>

              {details?.tagline && (
                <p className="text-xl italic text-text-secondary font-medium">
                  "{details.tagline}"
                </p>
              )}

              <div className="flex items-center gap-6 text-sm font-bold">
                <div className="flex items-center gap-1 text-yellow-500">
                  <Star className="w-5 h-5 fill-yellow-500" />
                  {rating}
                </div>
                <div className="flex items-center gap-1 text-text-secondary">
                  <Calendar className="w-4 h-4" />
                  {year}
                </div>
                {details?.runtime && (
                  <div className="flex items-center gap-1 text-text-secondary">
                    <Clock className="w-4 h-4" />
                    {details.runtime} min
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-wrap gap-4">
              {hasSavedProgress ? (
                <>
                  <button
                    onClick={() => handleWatchNow(savedSeason, savedEpisode, savedProgressSec)}
                    className="flex-1 md:flex-none px-8 py-4 bg-white text-black font-black rounded-full hover:bg-zinc-200 transition-all flex items-center justify-center gap-3 group shadow-xl whitespace-nowrap shrink-0"
                  >
                    <Play className="w-5 h-5 fill-black group-hover:scale-110 transition-transform shrink-0" />
                    <span className="tabular-nums">
                      RESUME{type === 'tv' ? ` S${savedSeason}·E${savedEpisode}` : ''}
                      {resumeTimeLeft ? ` · ${resumeTimeLeft}` : ''}
                    </span>
                  </button>
                  <button
                    onClick={() => handleWatchNow(1, 1, 0)}
                    className="px-6 py-4 bg-white/10 hover:bg-white/20 text-white font-bold text-xs uppercase tracking-wider rounded-full transition-all border border-white/15 flex items-center justify-center gap-2 whitespace-nowrap shrink-0"
                  >
                    <RotateCcw className="w-4 h-4 shrink-0" />
                    START OVER
                  </button>
                </>
              ) : savedIsFinished ? (
                type === 'tv' && nextTvEpisode ? (
                  <button
                    onClick={() => handleWatchNow(nextTvEpisode.season, nextTvEpisode.episode, 0)}
                    className="flex-1 md:flex-none px-10 py-4 bg-white text-black font-black rounded-full hover:bg-zinc-200 transition-all flex items-center justify-center gap-3 group shadow-xl whitespace-nowrap"
                  >
                    <Play className="w-6 h-6 fill-black group-hover:scale-110 transition-transform" />
                    <span className="tabular-nums">
                      NEXT EPISODE · S{nextTvEpisode.season}·E{nextTvEpisode.episode}
                    </span>
                  </button>
                ) : (
                  <button
                    onClick={() => handleWatchNow(1, 1, 0)}
                    className="flex-1 md:flex-none px-10 py-4 bg-white text-black font-black rounded-full hover:bg-zinc-200 transition-all flex items-center justify-center gap-3 group shadow-xl whitespace-nowrap"
                  >
                    <RotateCcw className="w-5 h-5 group-hover:-rotate-45 transition-transform" />
                    WATCH AGAIN
                  </button>
                )
              ) : (
                <button
                  onClick={() => handleWatchNow()}
                  className="flex-1 md:flex-none px-10 py-4 bg-white text-black font-black rounded-full hover:bg-zinc-200 transition-all flex items-center justify-center gap-3 group shadow-xl whitespace-nowrap"
                >
                  <Play className="w-6 h-6 fill-black group-hover:scale-110 transition-transform" />
                  WATCH NOW
                </button>
              )}
              <button
                onClick={handleWatchPartyClick}
                className="flex-1 md:flex-none px-8 py-4 bg-accent-red hover:bg-red-700 text-white font-black rounded-full transition-all flex items-center justify-center gap-3 shadow-xl shadow-accent-red/20 whitespace-nowrap"
              >
                <Users className="w-5 h-5" />
                WATCH PARTY
              </button>
              <button
                onClick={handleWatchlistClick}
                disabled={!isSignedIn}
                className={`flex-1 md:flex-none px-10 py-4 font-black rounded-full transition-all border flex items-center justify-center gap-3 shadow-2xl group/watchlist whitespace-nowrap ${
                  isInWatchlist
                    ? 'bg-accent-red border-accent-red text-white scale-105 shadow-accent-red/20'
                    : 'bg-white/5 text-white hover:bg-white/10 border-white/20'
                }`}
              >
                {isInWatchlist ? (
                  <>
                    <Check className="w-6 h-6" />
                    ADDED TO LIST
                  </>
                ) : (
                  <>
                    <Plus className="w-6 h-6 group-hover/watchlist:rotate-90 transition-transform" />
                    ADD TO LIST
                  </>
                )}
              </button>
            </div>

            {/* Episodes Section for TV Shows */}
            {type === 'tv' && details?.seasons && (
              <div className="space-y-6">
                <div className="flex items-center justify-between">
                  <h3 className="text-xl font-black tracking-tighter uppercase italic text-accent-red">Episodes</h3>
                  <select
                    value={activeSeason}
                    onChange={(e) => setActiveSeason(Number(e.target.value))}
                    className="bg-bg-secondary border border-white/10 rounded-xl px-4 py-2 text-xs font-black uppercase tracking-widest outline-none focus:border-accent-red transition-all cursor-pointer"
                  >
                    {details.seasons.filter((s: any) => s.season_number > 0).map((s: any) => (
                      <option key={s.id} value={s.season_number}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {seasonDetails?.episodes?.map((ep: any) => (
                    <button
                      key={ep.id}
                      onClick={() => handleWatchNow(activeSeason, ep.episode_number)}
                      className="flex gap-4 p-3 rounded-2xl bg-white/5 border border-transparent hover:border-white/20 transition-all text-left group"
                    >
                      <div className="relative flex-shrink-0 w-32 aspect-video rounded-xl overflow-hidden bg-bg-secondary">
                        <img
                          src={ep.still_path ? `https://image.tmdb.org/t/p/w300${ep.still_path}` : posterUrl}
                          alt=""
                          className="w-full h-full object-cover group-hover:scale-110 transition-transform duration-500"
                          referrerPolicy="no-referrer"
                        />
                        <div className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity">
                          <Play className="w-5 h-5 fill-white text-white" />
                        </div>
                        <div className="absolute bottom-2 right-2 px-1.5 py-0.5 bg-black/60 backdrop-blur-md rounded text-[10px] font-black">
                          EP {ep.episode_number}
                        </div>
                      </div>
                      <div className="flex-1 min-w-0 py-1">
                        <h4 className="text-sm font-bold truncate mb-1 group-hover:text-accent-red transition-colors">
                          {ep.name}
                        </h4>
                        <p className="text-[10px] text-text-secondary line-clamp-2 leading-relaxed">
                          {ep.overview || 'No description available.'}
                        </p>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-4">
              <h3 className="text-lg font-bold uppercase tracking-widest text-text-secondary">Overview</h3>
              <p className="text-lg leading-relaxed text-text-secondary max-w-3xl">
                {item.description}
              </p>
            </div>

            {/* Cast */}
            {credits?.cast && credits.cast.length > 0 && (
              <div className="space-y-4">
                <h3 className="text-lg font-bold uppercase tracking-widest text-text-secondary">Top Cast</h3>
                <div className="relative group/cast">
                  {canScrollCastLeft && (
                    <button
                      type="button"
                      onClick={() => scrollCast('left')}
                      aria-label="Scroll cast left"
                      className="absolute left-0 top-12 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-black/80 hover:bg-accent-red border border-white/15 backdrop-blur-md flex items-center justify-center text-white shadow-xl transition-all duration-200 opacity-100 md:opacity-0 md:group-hover/cast:opacity-100 focus-visible:opacity-100"
                    >
                      <ChevronLeft className="w-5 h-5" />
                    </button>
                  )}

                  <div
                    ref={castScrollRef}
                    onScroll={checkCastScroll}
                    onMouseDown={handleCastMouseDown}
                    className={`flex gap-6 overflow-x-auto pb-4 scrollbar-hide select-none ${
                      isDraggingCast ? 'cursor-grabbing' : 'cursor-grab'
                    }`}
                  >
                    {credits.cast.slice(0, 20).map((person: any) => {
                      const personKey = String(person.credit_id || person.id || person.name);
                      const showInitials = !person.profile_path || failedCastImages[personKey];

                      return (
                        <div key={personKey} className="flex-shrink-0 w-24 text-center space-y-2">
                          <div className="w-24 h-24 rounded-full overflow-hidden border-2 border-white/10 bg-zinc-900">
                            {showInitials ? (
                              <div className="w-full h-full bg-gradient-to-br from-zinc-800 via-zinc-900 to-black flex items-center justify-center text-xl font-black tracking-tight text-white/80">
                                {getInitials(person.name)}
                              </div>
                            ) : (
                              <img
                                src={`https://image.tmdb.org/t/p/w185${person.profile_path}`}
                                alt={person.name}
                                draggable={false}
                                onError={() =>
                                  setFailedCastImages((prev) => ({ ...prev, [personKey]: true }))
                                }
                                className="w-full h-full object-cover pointer-events-none"
                                referrerPolicy="no-referrer"
                              />
                            )}
                          </div>
                          <p className="text-xs font-bold truncate">{person.name}</p>
                          <p className="text-[10px] text-text-muted truncate">{person.character}</p>
                        </div>
                      );
                    })}
                  </div>

                  {canScrollCastRight && (
                    <button
                      type="button"
                      onClick={() => scrollCast('right')}
                      aria-label="Scroll cast right"
                      className="absolute right-0 top-12 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-black/80 hover:bg-accent-red border border-white/15 backdrop-blur-md flex items-center justify-center text-white shadow-xl transition-all duration-200 opacity-100 md:opacity-0 md:group-hover/cast:opacity-100 focus-visible:opacity-100"
                    >
                      <ChevronRight className="w-5 h-5" />
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Related ("More Like This") */}
            {related && related.length > 0 && (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-lg font-bold uppercase tracking-widest text-text-secondary">More Like This</h3>
                  <Link
                    to={`/browse/related?type=${type}&id=${itemId}`}
                    onClick={onClose}
                    className="text-xs font-bold text-accent-red hover:text-white transition-colors flex items-center gap-1"
                  >
                    View All <ChevronRight className="w-4 h-4" />
                  </Link>
                </div>
                <div className="flex gap-4 overflow-x-auto pb-4 scrollbar-hide">
                  {related.slice(0, 12).map((s: any) => (
                    <div
                      key={s.id}
                      onClick={() => {
                        if (onItemClick) {
                          onItemClick(s, type);
                        }
                      }}
                      className="flex-shrink-0 w-32 aspect-[2/3] rounded-lg overflow-hidden relative group cursor-pointer"
                    >
                      <img
                        src={s.poster_url}
                        alt={s.title}
                        className="w-full h-full object-cover"
                        referrerPolicy="no-referrer"
                      />
                      <div className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                        <Play className="w-8 h-8 fill-white" />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </motion.div>
      </motion.div>

      <AnimatePresence>
        {showPlayer && (
          <EmbedPlayer
            tmdbId={item.id.toString()}
            type={type}
            season={selectedEpisode.season}
            episode={selectedEpisode.episode}
            title={item.title || item.name}
            posterPath={selectedEpisode.posterPath}
            backdropPath={selectedEpisode.backdropPath}
            startTime={selectedEpisode.startTime}
            initialShowWatchParty={openWithWatchParty}
            onClose={() => {
              setShowPlayer(false);
              setOpenWithWatchParty(false);
            }}
          />
        )}
      </AnimatePresence>
    </>
  );
};