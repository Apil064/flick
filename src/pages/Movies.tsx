import React, { useState } from 'react';
import { useTrending, usePopular, useTopRated, useByGenre } from '../hooks/useMovies';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { Carousel } from '../components/Carousel';
import { MovieDetail } from './MovieDetail';
import { AnimatePresence, motion } from 'motion/react';
import { Play, Info } from 'lucide-react';

const GENRES = [
  { id: '28', name: 'Action' },
  { id: '35', name: 'Comedy' },
  { id: '18', name: 'Drama' },
  { id: '27', name: 'Horror' },
  { id: '878', name: 'Sci-Fi' },
  { id: '53', name: 'Thriller' },
  { id: '16', name: 'Animation' },
];

export const Movies: React.FC = () => {
  useDocumentTitle('Movies');
  const [selectedItem, setSelectedItem] = useState<any>(null);
  const [activeGenre, setActiveGenre] = useState(GENRES[0]);

  const { data: trending } = useTrending('movie');
  const { data: popular } = usePopular('movie');
  const { data: topRated } = useTopRated('movie');
  const { data: genreMovies } = useByGenre('movie', activeGenre.id);

  const featured = trending?.[0];

  const handleItemClick = (item: any) => {
    setSelectedItem(item);
  };

  return (
    <div className="min-h-screen bg-bg-primary pb-20">
      {/* Featured Banner */}
      <div className="relative h-[60vh] w-full overflow-hidden">
        {featured && (
          <div className="absolute inset-0">
            <img
              src={featured.backdrop_url}
              alt={featured.title}
              className="w-full h-full object-cover"
              referrerPolicy="no-referrer"
            />
            <div className="absolute inset-0 hero-gradient" />
          </div>
        )}

        <div className="absolute inset-0 flex flex-col justify-end px-6 md:px-16 pb-12 space-y-4">
          <h1 className="text-4xl md:text-6xl font-black tracking-tighter">{featured?.title}</h1>
          <div className="flex gap-4">
            <button 
              onClick={() => handleItemClick(featured)}
              className="px-8 py-3 bg-white text-black font-bold rounded-full hover:bg-zinc-200 transition-all flex items-center gap-2"
            >
              <Play className="w-5 h-5 fill-black" /> PLAY
            </button>
            <button 
              onClick={() => handleItemClick(featured)}
              className="px-8 py-3 bg-bg-secondary/60 backdrop-blur-md text-white font-bold rounded-full hover:bg-white/20 transition-all border border-white/10 flex items-center gap-2"
            >
              <Info className="w-5 h-5" /> INFO
            </button>
          </div>
        </div>
      </div>

      {/* Genre Tabs */}
      <div className="px-6 md:px-16 py-8 flex items-center gap-4 overflow-x-auto scrollbar-hide sticky top-20 z-50 bg-bg-primary/80 backdrop-blur-md border-b border-white/5">
        {GENRES.map((genre) => (
          <button
            key={genre.id}
            onClick={() => setActiveGenre(genre)}
            className={`px-6 py-2 rounded-full text-sm font-bold transition-all whitespace-nowrap ${
              activeGenre.id === genre.id
                ? 'bg-accent-red text-white'
                : 'bg-bg-secondary text-text-secondary hover:text-white'
            }`}
          >
            {genre.name}
          </button>
        ))}
      </div>

      <div className="space-y-4 pt-8">
        <Carousel
          title={`${activeGenre.name} Movies`}
          items={genreMovies || []}
          type="movie"
          onItemClick={handleItemClick}
          viewAllPath={`/browse/genre?type=movie&genre=${activeGenre.id}&title=${encodeURIComponent(`${activeGenre.name} Movies`)}`}
        />
        <Carousel
          title="Trending Movies"
          items={trending || []}
          type="movie"
          onItemClick={handleItemClick}
          viewAllPath="/browse/trending?type=movie"
        />
        <Carousel
          title="Popular Movies"
          items={popular || []}
          type="movie"
          onItemClick={handleItemClick}
          viewAllPath="/browse/popular?type=movie"
        />
        <Carousel
          title="Top Rated"
          items={topRated || []}
          type="movie"
          onItemClick={handleItemClick}
          viewAllPath="/browse/top-rated?type=movie"
        />
      </div>

      <AnimatePresence>
        {selectedItem && (
          <MovieDetail
            key={selectedItem.id}
            item={selectedItem}
            type="movie"
            onClose={() => setSelectedItem(null)}
            onItemClick={(nextItem) => setSelectedItem(nextItem)}
          />
        )}
      </AnimatePresence>
    </div>
  );
};
