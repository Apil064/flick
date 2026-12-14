import { useQuery, useInfiniteQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { useAuth } from '@clerk/clerk-react';
import { API } from '../lib/api';

export const useTrending = (type: 'movie' | 'tv' | 'all' = 'movie') => useQuery({
  queryKey: ['trending', type],
  queryFn: async () => {
    try {
      const path = type === 'tv' ? 'tv/trending' : 'movies/trending';
      const response = await API.get(path);
      return response.data;
    } catch (error) {
      console.error(`Error fetching trending ${type}:`, error);
      throw error;
    }
  },
  staleTime: 5 * 60 * 1000,
  gcTime: 10 * 60 * 1000,
});

export const usePopular = (type: 'movie' | 'tv' = 'movie') => useQuery({
  queryKey: ['popular', type],
  queryFn: async () => {
    try {
      const response = await API.get(`${type === 'movie' ? 'movies' : 'tv'}/popular`);
      return response.data;
    } catch (error) {
      console.error(`Error fetching popular ${type}:`, error);
      throw error;
    }
  },
  staleTime: 5 * 60 * 1000,
  gcTime: 10 * 60 * 1000,
});

export const useTopRated = (type: 'movie' | 'tv' = 'movie') => useQuery({
  queryKey: ['top-rated', type],
  queryFn: async () => {
    try {
      const response = await API.get(`${type === 'movie' ? 'movies' : 'tv'}/top-rated`);
      return response.data;
    } catch (error) {
      console.error(`Error fetching top rated ${type}:`, error);
      throw error;
    }
  },
  staleTime: 5 * 60 * 1000,
  gcTime: 10 * 60 * 1000,
});

export const useRecent = () => useQuery({
  queryKey: ['recent'],
  queryFn: () => API.get('movies/recent').then(r => r.data),
});

export const useByGenreName = (genreName: string) => useQuery({
  queryKey: ['genre-name', genreName],
  queryFn: async () => {
    try {
      const response = await API.get(`movies/by-genre?genre=${genreName}`);
      return response.data;
    } catch (error) {
      console.error(`Error fetching movies by genre ${genreName}:`, error);
      throw error;
    }
  },
  enabled: !!genreName,
  staleTime: 5 * 60 * 1000,
  gcTime: 10 * 60 * 1000,
});

export const useNowPlaying = () => useQuery({
  queryKey: ['now-playing'],
  queryFn: () => API.get('movies/now-playing').then(r => r.data),
});

export const useOnAir = () => useQuery({
  queryKey: ['on-air'],
  queryFn: () => API.get('tv/on-air').then(r => r.data),
});

export const useMovieDetails = (type: 'movie' | 'tv', id: string) => useQuery({
  queryKey: ['details', type, id],
  queryFn: () => API.get(`${type === 'movie' ? 'movies' : 'tv'}/${id}`).then(r => r.data),
  // Only fetch when we have a real id (not empty string)
  enabled: !!id && id.length > 0,
  staleTime: 10 * 60 * 1000,
  gcTime: 30 * 60 * 1000,
});

export const useMovieImages = (type: 'movie' | 'tv', id: string) => useQuery({
  queryKey: ['images', type, id],
  queryFn: () => API.get(`${type === 'movie' ? 'movies' : 'tv'}/${id}/images`).then(r => r.data),
  enabled: !!id && id.length > 0,
  staleTime: 10 * 60 * 1000,
  gcTime: 30 * 60 * 1000,
});

export const useMovieCredits = (type: 'movie' | 'tv', id: string) => useQuery({
  queryKey: ['credits', type, id],
  queryFn: () => API.get(`${type === 'movie' ? 'movies' : 'tv'}/${id}/credits`).then(r => r.data),
  enabled: !!id && id.length > 0,
});

export const useSimilar = (type: 'movie' | 'tv', id: string) => useQuery({
  queryKey: ['similar', type, id],
  queryFn: () => API.get(`${type === 'movie' ? 'movies' : 'tv'}/${id}/similar`).then(r => r.data),
  enabled: !!id && id.length > 0,
});

export const useRelated = (type: 'movie' | 'tv', id: string) => useQuery({
  queryKey: ['related', type, id],
  queryFn: () => API.get(`${type === 'movie' ? 'movies' : 'tv'}/${id}/related`).then(r => r.data),
  enabled: !!id && id.length > 0,
});

export const useRecommendations = () => {
  const { userId } = useAuth();
  return useQuery<{ rows: Array<{ title: string; items: any[] }> }>({
    queryKey: ['user-recommendations', userId],
    queryFn: () => API.get('user/recommendations').then(r => r.data),
    enabled: !!userId,
    staleTime: 10 * 60 * 1000,
  });
};

export interface BrowseParams {
  type?: 'movie' | 'tv';
  genre?: string;
  id?: string;
}

export interface BrowseResponse {
  results: any[];
  page: number;
  total_pages: number;
}

export const useBrowseInfinite = (category: string, params: BrowseParams) => {
  const mediaType = params.type === 'tv' ? 'tv' : 'movie';
  return useInfiniteQuery<BrowseResponse>({
    queryKey: ['browse', category, mediaType, params.genre || '', params.id || ''],
    queryFn: async ({ pageParam = 1 }) => {
      const response = await API.get(`browse/${category}`, {
        params: {
          type: mediaType,
          page: pageParam,
          ...(params.genre ? { genre: params.genre } : {}),
          ...(params.id ? { id: params.id } : {}),
        },
      });
      return response.data;
    },
    initialPageParam: 1,
    getNextPageParam: (lastPage) => {
      if (lastPage && lastPage.page < lastPage.total_pages) {
        return lastPage.page + 1;
      }
      return undefined;
    },
    enabled:
      Boolean(category) &&
      (category !== 'related' || Boolean(params.id)) &&
      (category !== 'genre' || Boolean(params.genre)),
  });
};

export const useMovieSearch = (query: string) => {
  const trimmed = query.trim();
  return useQuery({
    queryKey: ['search', trimmed],
    queryFn: () => API.get(`search?q=${encodeURIComponent(trimmed)}`).then(r => r.data),
    enabled: trimmed.length >= 1,
    placeholderData: keepPreviousData,
  });
};

export const useByGenre = (type: 'movie' | 'tv', genreId: string) => useQuery({
  queryKey: ['genre', type, genreId],
  queryFn: () => API.get(`${type === 'movie' ? 'movies' : 'tv'}/genre/${genreId}`).then(r => r.data),
  enabled: !!genreId,
});

export const useTVSeason = (tvId: string, seasonNumber: number) => useQuery({
  queryKey: ['season', tvId, seasonNumber],
  queryFn: () => API.get(`tv/${tvId}/season/${seasonNumber}`).then(r => r.data),
  // Guard: tvId must be a non-empty string and seasonNumber must be a valid positive number
  enabled: !!tvId && tvId.length > 0 && typeof seasonNumber === 'number' && seasonNumber > 0,
});

export const useWatchlist = () => {
  const { userId } = useAuth();
  return useQuery({
    queryKey: ['watchlist'],
    queryFn: async () => {
      const response = await API.get('user/watchlist');
      return response.data.map((item: any) => ({
        ...item,
        id: item.tmdb_id,
        poster_url: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
        backdrop_url: item.backdrop_path ? `https://image.tmdb.org/t/p/original${item.backdrop_path}` : null,
      }));
    },
    enabled: !!userId,
  });
};

export const useAddToWatchlist = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (item: any) => API.post('user/watchlist', item),
    onMutate: async (newItem) => {
      await queryClient.cancelQueries({ queryKey: ['watchlist'] });
      const previousWatchlist = queryClient.getQueryData(['watchlist']);
      queryClient.setQueryData(['watchlist'], (old: any) => [
        ...(old || []),
        {
          ...newItem,
          id: newItem.tmdb_id,
          poster_url: newItem.poster_path ? `https://image.tmdb.org/t/p/w500${newItem.poster_path}` : null,
          backdrop_url: newItem.backdrop_path ? `https://image.tmdb.org/t/p/original${newItem.backdrop_path}` : null,
        }
      ]);
      return { previousWatchlist };
    },
    onError: (_err, _newItem, context) => {
      queryClient.setQueryData(['watchlist'], context?.previousWatchlist);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['watchlist'] });
    },
  });
};

export const useRemoveFromWatchlist = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => API.delete(`user/watchlist/${id}`),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: ['watchlist'] });
      const previousWatchlist = queryClient.getQueryData(['watchlist']);
      queryClient.setQueryData(['watchlist'], (old: any) =>
        (old || []).filter((item: any) => String(item.tmdb_id) !== String(id))
      );
      return { previousWatchlist };
    },
    onError: (_err, _id, context) => {
      queryClient.setQueryData(['watchlist'], context?.previousWatchlist);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['watchlist'] });
    },
  });
};

export const useContinueWatching = () => {
  const { userId } = useAuth();
  return useQuery({
    queryKey: ['continue-watching'],
    queryFn: async () => {
      const response = await API.get('user/continue-watching');
      return response.data.map((item: any) => ({
        ...item,
        id: item.tmdb_id,
        poster_url: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
        backdrop_url: item.backdrop_path ? `https://image.tmdb.org/t/p/original${item.backdrop_path}` : null,
      }));
    },
    enabled: !!userId,
  });
};

export const useWatchHistory = () => {
  const { userId } = useAuth();
  return useQuery({
    queryKey: ['watch-history'],
    queryFn: async () => {
      const response = await API.get('user/history');
      return response.data.map((item: any) => ({
        ...item,
        id: item.tmdb_id,
        poster_url: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
        backdrop_url: item.backdrop_path ? `https://image.tmdb.org/t/p/original${item.backdrop_path}` : null,
      }));
    },
    enabled: !!userId,
  });
};

export const useRemoveFromHistory = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tmdbId: string) => API.delete(`user/history/${tmdbId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['watch-history'] });
      queryClient.invalidateQueries({ queryKey: ['continue-watching'] });
    },
  });
};

export const useClearHistory = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => API.delete('user/history'),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['watch-history'] });
      queryClient.invalidateQueries({ queryKey: ['continue-watching'] });
    },
  });
};

export const useSaveProgress = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: any) => {
      const { invalidate: _invalidate, ...payload } = vars || {};
      return API.post('user/progress', payload);
    },
    onSuccess: (_data, vars: any) => {
      if (vars?.invalidate) {
        queryClient.invalidateQueries({ queryKey: ['continue-watching'] });
        queryClient.invalidateQueries({ queryKey: ['watch-history'] });
      }
    },
  });
};