import React, { useState, useEffect } from 'react';
import { Play, Info, Star } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useMovieImages, useMovieDetails } from '../hooks/useMovies';

interface HeroProps {
  items: any[];
  onItemClick: (item: any, type: 'movie' | 'tv') => void;
}

export const Hero: React.FC<HeroProps> = ({ items, onItemClick }) => {
  const [[page, direction], setPage] = useState([0, 0]);
  
  const safeLength = Math.min(items?.length || 0, 10);
  const index = safeLength > 0 ? Math.abs(page % safeLength) : 0;
  const currentItem = items?.[index] ?? null;
  
  // Always call hooks unconditionally - use empty string when no item
  const currentId = currentItem?.id?.toString() ?? '';
  const currentType = (currentItem?.media_type as 'movie' | 'tv') || 'movie';
  
  const { data: images } = useMovieImages(currentType, currentId);
  const { data: details } = useMovieDetails(currentType, currentId);

  const paginate = (newDirection: number) => {
    setPage(([p]) => [p + newDirection, newDirection]);
  };

  useEffect(() => {
    if (!items || items.length === 0) return;
    const interval = setInterval(() => {
      paginate(1);
    }, 7000);
    return () => clearInterval(interval);
  }, [items?.length, page]);

  // Pre-load next/prev images
  useEffect(() => {
    if (!items || items.length < 2) return;
    const nextIndex = Math.abs((page + 1) % safeLength);
    const prevIndex = Math.abs((page - 1 + safeLength) % safeLength);
    [nextIndex, prevIndex].forEach(i => {
      if (items[i]?.backdrop_url) {
        const img = new Image();
        img.src = items[i].backdrop_url;
      }
    });
  }, [page, items, safeLength]);

  if (!items || items.length === 0) {
    return <div className="h-[85vh] md:h-screen w-full bg-bg-primary" />;
  }

  if (!currentItem) return null;

  const handleDragEnd = (_event: any, info: any) => {
    const threshold = 50;
    if (info.offset.x > threshold) {
      paginate(-1);
    } else if (info.offset.x < -threshold) {
      paginate(1);
    }
  };

  const variants = {
    enter: (dir: number) => ({
      x: dir > 0 ? '100%' : '-100%',
      opacity: 0,
      scale: 1.1
    }),
    center: {
      zIndex: 1,
      x: 0,
      opacity: 1,
      scale: 1
    },
    exit: (dir: number) => ({
      zIndex: 0,
      x: dir < 0 ? '50%' : '-50%',
      opacity: 0,
      scale: 0.95,
      transition: {
        x: { type: 'tween', duration: 0.5, ease: 'easeInOut' },
        opacity: { duration: 0.3 }
      }
    })
  };

  const logo =
    images?.logos?.find((l: any) => l.iso_639_1 === 'en' && l.file_path?.endsWith('.png')) ||
    images?.logos?.find((l: any) => l.iso_639_1 === 'en') ||
    images?.logos?.[0];
  const logoUrl = logo ? `https://image.tmdb.org/t/p/w500${logo.file_path}` : null;

  return (
    <div className="relative h-[85vh] md:h-screen w-full overflow-hidden bg-bg-primary">
      <AnimatePresence initial={false} custom={direction} mode="popLayout">
        <motion.div
          key={page}
          custom={direction}
          variants={variants}
          initial="enter"
          animate="center"
          exit="exit"
          transition={{
            x: { type: 'spring', stiffness: 300, damping: 30 },
            opacity: { duration: 0.4 },
            scale: { duration: 0.5 }
          }}
          drag="x"
          dragConstraints={{ left: 0, right: 0 }}
          dragElastic={1}
          onDragEnd={handleDragEnd}
          className="absolute inset-0 cursor-grab active:cursor-grabbing will-change-transform"
        >
          <img
            src={currentItem.backdrop_url}
            alt={currentItem.title}
            className="w-full h-full object-cover object-[50%_25%] pointer-events-none"
            referrerPolicy="no-referrer"
          />
          <div className="absolute inset-0 hero-gradient pointer-events-none" />

          <div className="absolute inset-0 flex flex-col justify-end px-6 md:px-16 pt-20 pb-12 md:pb-16 pointer-events-none">
            <motion.div
              initial={{ y: 20, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              transition={{ delay: 0.3, duration: 0.8 }}
              className="max-w-2xl space-y-3 pointer-events-auto"
            >
              <div className="flex items-center gap-2 mb-1">
                <span className="px-2 py-0.5 bg-accent-red text-[9px] font-black uppercase rounded tracking-widest">
                  TOP 10 TRENDING TODAY
                </span>
                <span className="flex items-center gap-1 text-yellow-500 font-bold text-xs">
                  <Star className="w-3.5 h-3.5 fill-yellow-500" />
                  {currentItem.rating?.toFixed(1)}
                </span>
                <span className="text-text-secondary text-xs font-bold">{currentItem.release_year}</span>
              </div>

              {logoUrl ? (
                <img
                  src={logoUrl}
                  alt={currentItem.title}
                  className="h-12 md:h-20 max-w-[280px] md:max-w-[300px] object-contain drop-shadow-2xl"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <h1 className="text-2xl md:text-4xl font-black tracking-tighter leading-[0.95] text-shadow-lg text-white">
                  {currentItem.title}
                </h1>
              )}

              <div className="flex flex-wrap gap-x-2.5 gap-y-1">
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
                  className="px-5 py-2 bg-white text-black font-black rounded-full hover:bg-zinc-200 transition-all flex items-center justify-center gap-2 group shadow-lg"
                >
                  <Play className="w-4 h-4 fill-black" />
                  <span className="tracking-tighter text-xs uppercase">PLAY NOW</span>
                </button>
                <button
                  onClick={() => onItemClick(currentItem, currentType)}
                  className="px-5 py-2 bg-bg-secondary/40 backdrop-blur-xl text-white font-black rounded-full hover:bg-white/10 transition-all border border-white/10 flex items-center justify-center gap-2 shadow-lg"
                >
                  <Info className="w-4 h-4" />
                  <span className="tracking-tighter text-xs uppercase">MORE INFO</span>
                </button>
              </div>
            </motion.div>
          </div>
        </motion.div>
      </AnimatePresence>
    </div>
  );
};