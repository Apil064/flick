import React from 'react';
import { useContinueWatching } from '../hooks/useMovies';
import { isFinished } from '../utils/watchProgress';
import { Play } from 'lucide-react';
import { useUser } from '@clerk/clerk-react';

interface ContinueWatchingProps {
  onPlay: (item: any) => void;
}

export const ContinueWatching: React.FC<ContinueWatchingProps> = ({ onPlay }) => {
  const { isSignedIn } = useUser();
  const { data: history, isLoading } = useContinueWatching();

  const getImageUrl = (item: any) => {
    // Prefer backdrop_url which is landscape and fits aspect-video better
    if (item.backdrop_url) return item.backdrop_url;
    if (item.poster_url) return item.poster_url;
    
    // Fallback to manual construction if for some reason hooks didn't process them
    if (item.backdrop_path) {
      if (item.backdrop_path.startsWith('http')) return item.backdrop_path;
      return `https://image.tmdb.org/t/p/w780${item.backdrop_path.startsWith('/') ? '' : '/'}${item.backdrop_path}`;
    }
    if (item.poster_path) {
      if (item.poster_path.startsWith('http')) return item.poster_path;
      return `https://image.tmdb.org/t/p/w500${item.poster_path.startsWith('/') ? '' : '/'}${item.poster_path}`;
    }
    return '';
  };

  const unfinishedHistory = (history || []).filter(
    (item: any) => !isFinished(Number(item.progress_seconds) || 0, Number(item.duration_seconds) || 0)
  );

  if (!isSignedIn || isLoading || unfinishedHistory.length === 0) return null;

  const displayHistory = unfinishedHistory.slice(0, 10);

  return (
    <div className="py-10 px-6 md:px-16">
      <h2 className="text-xl md:text-3xl font-black tracking-tighter uppercase italic text-white/90 mb-8">Continue Watching</h2>
      <div className="flex gap-6 overflow-x-auto scrollbar-hide pb-6">
        {displayHistory.map((item: any) => {
          const durationSec = Math.max(0, Number(item.duration_seconds) || 0);
          const progressSec = Math.max(0, Number(item.progress_seconds) || 0);
          const rawPct = durationSec > 0 ? (progressSec / durationSec) * 100 : 0;
          const progress = Number.isFinite(rawPct) ? Math.min(100, Math.max(0, rawPct)) : 0;
          const minutesLeft = durationSec > 0 ? Math.max(0, Math.floor((durationSec - progressSec) / 60)) : 0;
          const tvSeason = Math.max(1, Number(item.season) || 1);
          const tvEpisode = Math.max(1, Number(item.episode) || 1);

          return (
            <div
              key={item.id}
              className="flex-shrink-0 w-64 md:w-80 group cursor-pointer"
              onClick={() => onPlay({
                ...item,
                id: item.tmdb_id,
                progress_seconds: progressSec,
                season: item.media_type === 'tv' ? tvSeason : item.season,
                episode: item.media_type === 'tv' ? tvEpisode : item.episode
              })}
            >
              <div className="relative aspect-video rounded-2xl overflow-hidden mb-4 bg-white/5 border border-white/10 shadow-2xl">
                <img
                  src={getImageUrl(item)}
                  alt={item.title}
                  className="w-full h-full object-cover group-hover:scale-110 transition-transform duration-700"
                  referrerPolicy="no-referrer"
                />
                <div className="absolute inset-0 bg-black/20 group-hover:bg-black/50 transition-all duration-500 flex items-center justify-center">
                  <div className="w-14 h-14 rounded-full bg-accent-red flex items-center justify-center scale-0 group-hover:scale-100 transition-all duration-500 shadow-[0_0_30px_rgba(229,9,20,0.6)]">
                    <Play className="w-7 h-7 fill-white text-white ml-1" />
                  </div>
                </div>
                
                {/* Progress Bar Container */}
                <div className="absolute bottom-0 left-0 right-0 h-1.5 bg-white/20 backdrop-blur-sm">
                  <div 
                    className="h-full bg-accent-red shadow-[0_0_15px_rgba(229,9,20,0.8)] transition-all duration-1000 ease-out" 
                    style={{ width: `${progress}%` }} 
                  />
                </div>
              </div>
              <div className="space-y-2 px-1">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-black truncate text-sm tracking-tight text-white/90">{item.title}</h3>
                  {durationSec > 0 && (
                    <span className="text-[10px] font-black text-accent-red tabular-nums shrink-0 whitespace-nowrap">
                      {minutesLeft}M LEFT
                    </span>
                  )}
                </div>
                <p className="text-[10px] text-text-secondary font-black uppercase tracking-[0.2em] opacity-60 tabular-nums">
                  {item.media_type === 'tv' ? `S${tvSeason} • E${tvEpisode}` : 'Feature Film'}
                </p>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
