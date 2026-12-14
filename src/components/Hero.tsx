import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Play, Info, Star } from 'lucide-react';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { useQueryClient } from '@tanstack/react-query';
import { useMovieImages, useMovieDetails } from '../hooks/useMovies';
import { API } from '../lib/api';

interface HeroProps {
  items: any[];
  onItemClick: (item: any, type: 'movie' | 'tv') => void;
}

const SLIDE_INTERVAL_MS = 7000;
const SLIDE_EASE = [0.22, 1, 0.36, 1] as const;

function getFastBackdropUrl(url?: string | null): string | null {
  if (!url) return null;
  if (url.includes('/t/p/original/')) {
    return url.replace('/t/p/original/', '/t/p/w1280/');
  }
  return url;
}

function pickLogoUrl(images: any): string | null {
  const logo =
    images?.logos?.find((l: any) => l.iso_639_1 === 'en' && l.file_path?.endsWith('.png')) ||
    images?.logos?.find((l: any) => l.iso_639_1 === 'en') ||
    images?.logos?.[0];
  return logo?.file_path ? `https://image.tmdb.org/t/p/w500${logo.file_path}` : null;
}

export const Hero: React.FC<HeroProps> = ({ items, onItemClick }) => {
  const [[page, direction], setPage] = useState([0, 0]);
  const [isPaused, setIsPaused] = useState(false);
  const [loadedUrls, setLoadedUrls] = useState<Record<string, true>>({});
  const [fallbackToOriginal, setFallbackToOriginal] = useState<Record<string, true>>({});
  const preloadedSetRef = useRef<Set<string>>(new Set());
  const prefersReducedMotion = useReducedMotion();
  const queryClient = useQueryClient();

  const safeLength = Math.min(items?.length || 0, 10);
  const index = safeLength > 0 ? ((page % safeLength) + safeLength) % safeLength : 0;
  const currentItem = items?.[index] ?? null;

  const currentId = currentItem?.id?.toString() ?? '';
  const currentType = (currentItem?.media_type as 'movie' | 'tv') || 'movie';

  const { data: images, isLoading: imagesLoading } = useMovieImages(currentType, currentId);
  const { data: details } = useMovieDetails(currentType, currentId);

  const markUrlLoaded = useCallback((url?: string | null) => {
    if (!url) return;
    setLoadedUrls((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  }, []);

  const preloadImage = useCallback(
    (url?: string | null) => {
      if (!url || preloadedSetRef.current.has(url)) return;
      preloadedSetRef.current.add(url);
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.onload = () => {
        if (typeof img.decode === 'function') {
          img.decode().catch(() => undefined).finally(() => markUrlLoaded(url));
        } else {
          markUrlLoaded(url);
        }
      };
      img.src = url;
    },
    [markUrlLoaded]
  );

  const paginate = useCallback(
    (newDirection: number) => {
      if (safeLength <= 1) return;
      setPage(([p]) => [p + newDirection, newDirection]);
    },
    [safeLength]
  );

  // Auto-advance timer (pauses cleanly when hovering or interacting)
  useEffect(() => {
    if (safeLength <= 1 || isPaused) return;
    const interval = setInterval(() => {
      paginate(1);
    }, SLIDE_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [safeLength, page, isPaused, paginate]);

  // Eagerly preload adjacent backdrops and prefetch slide logos/details so transitions have zero flicker
  useEffect(() => {
    if (!items || safeLength === 0) return;
    const indicesToWarm = new Set<number>([index]);
    if (safeLength > 1) {
      indicesToWarm.add((index + 1) % safeLength);
      indicesToWarm.add((index - 1 + safeLength) % safeLength);
    }
    if (safeLength > 2) {
      indicesToWarm.add((index + 2) % safeLength);
    }

    indicesToWarm.forEach((i) => {
      const item = items[i];
      if (!item) return;
      const fastBackdrop = getFastBackdropUrl(item.backdrop_url);
      preloadImage(fastBackdrop || item.backdrop_url);

      const id = item.id?.toString();
      if (!id) return;
      const type = (item.media_type as 'movie' | 'tv') || 'movie';
      const prefix = type === 'movie' ? 'movies' : 'tv';

      void queryClient
        .prefetchQuery({
          queryKey: ['images', type, id],
          queryFn: () => API.get(`${prefix}/${id}/images`).then((r) => r.data),
          staleTime: 10 * 60 * 1000,
        })
        .then(() => {
          const cachedImages = queryClient.getQueryData(['images', type, id]);
          const logo = pickLogoUrl(cachedImages);
          if (logo) preloadImage(logo);
        })
        .catch(() => undefined);

      void queryClient
        .prefetchQuery({
          queryKey: ['details', type, id],
          queryFn: () => API.get(`${prefix}/${id}`).then((r) => r.data),
          staleTime: 10 * 60 * 1000,
        })
        .catch(() => undefined);
    });
  }, [index, items, safeLength, preloadImage, queryClient]);

  const activeBackdropUrl = useMemo(() => {
    if (!currentItem) return null;
    const orig = currentItem.backdrop_url || null;
    if (!orig) return null;
    if (fallbackToOriginal[orig]) return orig;
    return getFastBackdropUrl(orig) || orig;
  }, [currentItem, fallbackToOriginal]);

  const logoUrl = useMemo(() => pickLogoUrl(images), [images]);

  useEffect(() => {
    if (logoUrl) preloadImage(logoUrl);
  }, [logoUrl, preloadImage]);

  if (!items || items.length === 0) {
    return (
      <div
        className="relative h-[85vh] md:h-screen w-full overflow-hidden bg-bg-primary"
        aria-busy="true"
        aria-label="Loading featured titles"
      >
        <div className="absolute inset-0 bg-gradient-to-br from-zinc-900/90 via-bg-secondary to-bg-primary animate-pulse" />
        <div className="absolute inset-0 hero-gradient pointer-events-none" />
        <div className="absolute inset-0 flex flex-col justify-end px-6 md:px-16 pt-20 pb-12 md:pb-16">
          <div className="max-w-2xl space-y-3.5 animate-pulse">
            <div className="flex items-center gap-3">
              <div className="h-4 w-36 rounded bg-white/10" />
              <div className="h-4 w-12 rounded bg-white/10" />
              <div className="h-4 w-10 rounded bg-white/10" />
            </div>
            <div className="h-12 md:h-20 w-64 md:w-80 rounded-lg bg-white/10" />
            <div className="flex gap-2.5">
              <div className="h-3 w-14 rounded bg-white/10" />
              <div className="h-3 w-16 rounded bg-white/10" />
              <div className="h-3 w-12 rounded bg-white/10" />
            </div>
            <div className="space-y-2 max-w-md">
              <div className="h-3 w-full rounded bg-white/10" />
              <div className="h-3 w-4/5 rounded bg-white/10" />
            </div>
            <div className="flex gap-3 pt-2">
              <div className="h-9 w-28 rounded-full bg-white/15" />
              <div className="h-9 w-32 rounded-full bg-white/10" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!currentItem) return null;

  const handleDragEnd = (_event: any, info: any) => {
    setIsPaused(false);
    const threshold = 45;
    if (info.offset.x > threshold || info.velocity.x > 350) {
      paginate(-1);
    } else if (info.offset.x < -threshold || info.velocity.x < -350) {
      paginate(1);
    }
  };

  const slideVariants = prefersReducedMotion
    ? {
        enter: { opacity: 0 },
        center: { zIndex: 2, opacity: 1 },
        exit: { zIndex: 1, opacity: 0 },
      }
    : {
        enter: (dir: number) => ({
          zIndex: 2,
          x: dir === 0 ? 0 : dir > 0 ? '100%' : '-100%',
          opacity: 1,
        }),
        center: {
          zIndex: 2,
          x: 0,
          opacity: 1,
        },
        exit: (dir: number) => ({
          zIndex: 1,
          x: dir >= 0 ? '-28%' : '28%',
          opacity: 0.25,
          transition: {
            x: { duration: 0.65, ease: SLIDE_EASE },
            opacity: { duration: 0.55, ease: 'easeOut' as const },
          },
        }),
      };

  const backdropLoaded = activeBackdropUrl ? Boolean(loadedUrls[activeBackdropUrl]) : false;

  return (
    <div
      className="relative h-[85vh] md:h-screen w-full overflow-hidden bg-bg-primary group/hero"
      onMouseEnter={() => setIsPaused(true)}
      onMouseLeave={() => setIsPaused(false)}
    >
      {/* Background Backdrop Layer */}
      <AnimatePresence initial={false} custom={direction} mode="sync">
        <motion.div
          key={page}
          custom={direction}
          variants={slideVariants}
          initial="enter"
          animate="center"
          exit="exit"
          transition={
            prefersReducedMotion
              ? { opacity: { duration: 0.25 } }
              : { x: { duration: 0.65, ease: SLIDE_EASE }, opacity: { duration: 0.45 } }
          }
          drag={safeLength > 1 && !prefersReducedMotion ? 'x' : false}
          dragDirectionLock
          dragConstraints={{ left: 0, right: 0 }}
          dragElastic={0.18}
          onDragStart={() => setIsPaused(true)}
          onDragEnd={handleDragEnd}
          className="absolute inset-0 bg-bg-secondary cursor-grab active:cursor-grabbing will-change-transform"
        >
          {activeBackdropUrl ? (
            <img
              src={activeBackdropUrl}
              alt={currentItem.title}
              decoding="async"
              fetchPriority="high"
              onLoad={() => markUrlLoaded(activeBackdropUrl)}
              onError={() => {
                if (
                  currentItem.backdrop_url &&
                  activeBackdropUrl !== currentItem.backdrop_url &&
                  !fallbackToOriginal[currentItem.backdrop_url]
                ) {
                  setFallbackToOriginal((prev) => ({
                    ...prev,
                    [currentItem.backdrop_url]: true,
                  }));
                }
              }}
              className={`w-full h-full object-cover object-[50%_25%] pointer-events-none select-none transition-opacity duration-300 ${
                backdropLoaded ? 'opacity-100' : 'opacity-0'
              }`}
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="w-full h-full bg-gradient-to-br from-zinc-900 via-bg-secondary to-bg-primary" />
          )}
        </motion.div>
      </AnimatePresence>

      {/* Static Contrast Scrim (stays anchored so vignettes never tear during slide) */}
      <div className="absolute inset-0 hero-gradient pointer-events-none z-10" />

      {/* Foreground Copy & Actions */}
      <div className="absolute inset-0 z-20 flex flex-col justify-end px-6 md:px-16 pt-20 pb-12 md:pb-16 pointer-events-none">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={currentId || page}
            initial={prefersReducedMotion ? { opacity: 0 } : { y: 12, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={prefersReducedMotion ? { opacity: 0 } : { y: -8, opacity: 0 }}
            transition={{ duration: 0.32, ease: SLIDE_EASE }}
            className="max-w-2xl space-y-3 pointer-events-auto"
          >
            <div className="flex items-center gap-2 mb-1">
              <span className="px-2 py-0.5 bg-accent-red text-[9px] font-black uppercase rounded tracking-widest">
                TOP 10 TRENDING TODAY
              </span>
              <span className="flex items-center gap-1 text-yellow-500 font-bold text-xs tabular-nums">
                <Star className="w-3.5 h-3.5 fill-yellow-500" />
                {currentItem.rating?.toFixed(1)}
              </span>
              <span className="text-text-secondary text-xs font-bold tabular-nums">
                {currentItem.release_year}
              </span>
            </div>

            <div className="min-h-[3rem] md:min-h-[5rem] flex items-end">
              {logoUrl ? (
                <img
                  src={logoUrl}
                  alt={currentItem.title}
                  decoding="async"
                  onLoad={() => markUrlLoaded(logoUrl)}
                  className="h-12 md:h-20 max-w-[280px] md:max-w-[300px] object-contain object-left drop-shadow-2xl"
                  referrerPolicy="no-referrer"
                />
              ) : imagesLoading ? (
                <h1 className="text-2xl md:text-4xl font-black tracking-tighter leading-[0.95] text-shadow-lg text-white/95">
                  {currentItem.title}
                </h1>
              ) : (
                <h1 className="text-2xl md:text-4xl font-black tracking-tighter leading-[0.95] text-shadow-lg text-white">
                  {currentItem.title}
                </h1>
              )}
            </div>

            <div className="flex flex-wrap gap-x-2.5 gap-y-1 min-h-[1rem]">
              {details?.genres?.slice(0, 3).map((g: any) => (
                <span key={g.id} className="text-[10px] font-bold text-text-secondary uppercase tracking-widest">
                  {g.name}
                </span>
              ))}
            </div>

            <p className="text-xs text-text-secondary font-medium max-w-md line-clamp-2 text-shadow-lg opacity-80 leading-relaxed">
              {currentItem.description}
            </p>

            <div className="flex flex-wrap gap-3 pt-2">
              <button
                onClick={() => onItemClick(currentItem, currentType)}
                className="px-5 py-2 bg-white text-black font-black rounded-full hover:bg-zinc-200 transition-colors flex items-center justify-center gap-2 group shadow-lg whitespace-nowrap shrink-0"
              >
                <Play className="w-4 h-4 fill-black" />
                <span className="tracking-tighter text-xs uppercase">PLAY NOW</span>
              </button>
              <button
                onClick={() => onItemClick(currentItem, currentType)}
                className="px-5 py-2 bg-bg-secondary/40 backdrop-blur-xl text-white font-black rounded-full hover:bg-white/10 transition-colors border border-white/10 flex items-center justify-center gap-2 shadow-lg whitespace-nowrap shrink-0"
              >
                <Info className="w-4 h-4" />
                <span className="tracking-tighter text-xs uppercase">MORE INFO</span>
              </button>
            </div>
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
};