import React, { useMemo, useState } from 'react';
import { useParams, useSearchParams, useNavigate } from 'react-router-dom';
import { AnimatePresence } from 'motion/react';
import { ArrowLeft, Loader2, AlertCircle, Film } from 'lucide-react';
import { useBrowseInfinite } from '../hooks/useMovies';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { MovieCard } from '../components/MovieCard';
import { MovieDetail } from './MovieDetail';

const GENRE_LABELS: Record<string, string> = {
  action: 'Action',
  adventure: 'Adventure',
  animation: 'Animation',
  comedy: 'Comedy',
  crime: 'Crime',
  documentary: 'Documentary',
  drama: 'Drama',
  family: 'Family',
  fantasy: 'Fantasy',
  history: 'History',
  horror: 'Horror',
  music: 'Music',
  mystery: 'Mystery',
  romance: 'Romance',
  science_fiction: 'Sci-Fi',
  'sci-fi': 'Sci-Fi',
  thriller: 'Thriller',
  war: 'War',
  western: 'Western',
  '28': 'Action',
  '35': 'Comedy',
  '18': 'Drama',
  '27': 'Horror',
  '878': 'Sci-Fi',
  '53': 'Thriller',
  '16': 'Animation',
  '10759': 'Action & Adventure',
  '10765': 'Sci-Fi & Fantasy',
  '9648': 'Mystery',
};

function formatBrowseTitle(
  category: string,
  mediaType: 'movie' | 'tv',
  genre?: string,
  customTitle?: string | null
): string {
  if (customTitle && customTitle.trim()) {
    return customTitle.trim();
  }

  const mediaSuffix = mediaType === 'tv' ? 'TV Shows' : 'Movies';

  switch (category) {
    case 'trending':
      return `Trending ${mediaSuffix}`;
    case 'popular':
      return `Popular ${mediaSuffix}`;
    case 'top-rated':
      return `Top Rated ${mediaSuffix}`;
    case 'now-playing':
      return 'New & Now Playing Movies';
    case 'on-air':
      return 'TV Shows On The Air';
    case 'related':
      return 'More Like This';
    case 'genre': {
      const normalized = (genre || '').toLowerCase();
      const label =
        GENRE_LABELS[normalized] ||
        normalized
          .replace(/[-_]+/g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase()) ||
        'Genre';
      return `${label} ${mediaType === 'tv' ? 'Shows' : 'Movies'}`;
    }
    default:
      return category
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase());
  }
}

export const BrowsePage: React.FC = () => {
  const { category = 'trending' } = useParams<{ category: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const rawType = searchParams.get('type');
  const inferredType: 'movie' | 'tv' =
    rawType === 'tv' || category === 'on-air' ? 'tv' : 'movie';
  const genre = searchParams.get('genre') || undefined;
  const id = searchParams.get('id') || undefined;
  const customTitle = searchParams.get('title');

  const [selectedItem, setSelectedItem] = useState<any>(null);
  const [detailType, setDetailType] = useState<'movie' | 'tv'>(inferredType);

  const {
    data,
    isLoading,
    isError,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useBrowseInfinite(category, { type: inferredType, genre, id });

  const items = useMemo(() => {
    const pages = data?.pages || [];
    const seen = new Set<string>();
    const combined: any[] = [];
    for (const page of pages) {
      for (const item of page.results || []) {
        const key = String(item.tmdb_id || item.id);
        if (!seen.has(key)) {
          seen.add(key);
          combined.push(item);
        }
      }
    }
    return combined;
  }, [data]);

  const pageTitle = formatBrowseTitle(category, inferredType, genre, customTitle);
  useDocumentTitle(pageTitle);

  const handleItemClick = (item: any, type: 'movie' | 'tv' = inferredType) => {
    const normalizedItem = {
      ...item,
      id: item.tmdb_id || item.id,
    };
    setSelectedItem(normalizedItem);
    setDetailType(type);
  };

  return (
    <div className="min-h-screen bg-bg-primary pt-24 md:pt-28 px-6 md:px-16 pb-20">
      <div className="flex flex-wrap items-center gap-4 mb-10">
        <button
          type="button"
          onClick={() => navigate(-1)}
          aria-label="Go back"
          className="p-2.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-white/70 hover:text-white transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <p className="text-[10px] font-black uppercase tracking-[0.25em] text-accent-red mb-1">
            Browse Catalog
          </p>
          <h1 className="text-3xl md:text-5xl font-black tracking-tighter uppercase italic text-white">
            {pageTitle}
          </h1>
        </div>
      </div>

      {isLoading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-6">
          {Array.from({ length: 18 }).map((_, idx) => (
            <div
              key={idx}
              className="aspect-[2/3] bg-bg-secondary animate-pulse rounded-lg border border-white/5"
            />
          ))}
        </div>
      ) : isError ? (
        <div className="min-h-[45vh] flex flex-col items-center justify-center text-center p-8 bg-white/5 border border-white/10 rounded-3xl">
          <AlertCircle className="w-12 h-12 text-accent-red mb-4" />
          <h2 className="text-xl font-black uppercase tracking-tight text-white mb-2">
            Failed to load titles
          </h2>
          <p className="text-sm text-text-secondary max-w-md mb-6">
            Something went wrong while fetching this category. Please try again.
          </p>
          <button
            type="button"
            onClick={() => refetch()}
            className="px-8 py-3 bg-accent-red hover:bg-red-700 text-white font-black text-xs uppercase tracking-widest rounded-full transition-colors"
          >
            Try Again
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="min-h-[45vh] flex flex-col items-center justify-center text-center p-8 bg-white/5 border border-white/10 rounded-3xl">
          <Film className="w-12 h-12 text-white/30 mb-4" />
          <h2 className="text-xl font-black uppercase tracking-tight text-white mb-2">
            No titles found
          </h2>
          <p className="text-sm text-text-secondary max-w-md mb-6">
            There are no matching movies or TV shows available in this section right now.
          </p>
          <button
            type="button"
            onClick={() => navigate('/')}
            className="px-8 py-3 bg-white text-black font-black text-xs uppercase tracking-widest rounded-full hover:bg-zinc-200 transition-colors"
          >
            Back to Home
          </button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-6">
            {items.map((item) => (
              <MovieCard
                key={`${item.media_type || inferredType}-${item.id}`}
                item={item}
                type={item.media_type === 'tv' || item.media_type === 'movie' ? item.media_type : inferredType}
                onClick={() =>
                  handleItemClick(
                    item,
                    item.media_type === 'tv' || item.media_type === 'movie' ? item.media_type : inferredType
                  )
                }
              />
            ))}
          </div>

          {hasNextPage && (
            <div className="mt-14 flex justify-center">
              <button
                type="button"
                onClick={() => fetchNextPage()}
                disabled={isFetchingNextPage}
                className="px-10 py-3.5 bg-white text-black hover:bg-zinc-200 disabled:opacity-60 font-black text-xs uppercase tracking-widest rounded-full transition-all flex items-center gap-2.5 shadow-xl"
              >
                {isFetchingNextPage && <Loader2 className="w-4 h-4 animate-spin" />}
                <span>{isFetchingNextPage ? 'Loading...' : 'Load more'}</span>
              </button>
            </div>
          )}
        </>
      )}

      <AnimatePresence>
        {selectedItem && (
          <MovieDetail
            key={selectedItem.id}
            item={selectedItem}
            type={detailType}
            onClose={() => setSelectedItem(null)}
            onItemClick={handleItemClick}
          />
        )}
      </AnimatePresence>
    </div>
  );
};
