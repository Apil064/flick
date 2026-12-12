import axios from 'axios';
import Redis from 'ioredis';
import dotenv from 'dotenv';

dotenv.config();

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';

export interface PagedResult<T = any> {
  results: T[];
  page: number;
  total_pages: number;
}

const GENRE_NAME_MAP: Record<string, string> = {
  action: '28',
  adventure: '12',
  animation: '16',
  comedy: '35',
  crime: '80',
  documentary: '99',
  drama: '18',
  family: '10751',
  fantasy: '14',
  history: '36',
  horror: '27',
  music: '10402',
  mystery: '9648',
  romance: '10749',
  science_fiction: '878',
  'sci-fi': '878',
  tv_movie: '10770',
  thriller: '53',
  war: '10752',
  western: '37',
  action_adventure: '10759',
  scifi_fantasy: '10765',
};

// Redis setup (optional fallback to memory)
let redis: Redis | null = null;
let isRedisAvailable = false;

if (process.env.REDIS_URL) {
  redis = new Redis(process.env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5000,
    lazyConnect: true, // Don't connect immediately
    retryStrategy(times) {
      if (times > 3) {
        isRedisAvailable = false;
        return null;
      }
      return Math.min(times * 50, 2000);
    }
  });

  redis.on('connect', () => {
    isRedisAvailable = true;
    console.log('[Redis] Connected');
  });

  redis.on('error', (err) => {
    // Only log once to avoid spamming
    if (isRedisAvailable) {
      console.warn('[Redis] Connection error:', err.message);
    }
    isRedisAvailable = false;
  });
}

const cache = {
  async get(key: string) {
    if (!redis || !isRedisAvailable) return null;
    try {
      return await redis.get(key);
    } catch {
      isRedisAvailable = false;
      return null;
    }
  },
  async set(key: string, value: any, ttlSeconds: number) {
    if (!redis || !isRedisAvailable) return;
    try {
      await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    } catch {
      isRedisAvailable = false;
    }
  }
};

// Helper to get axios instance with current API key
const getTmdb = () => {
  const key = process.env.TMDB_API_KEY;
  if (!key) {
    throw new Error('TMDB_API_KEY is missing');
  }
  return axios.create({
    baseURL: TMDB_BASE_URL,
    params: {
      api_key: key,
    },
  });
};

const mapResult = (m: any) => ({
  id: m.id,
  title: m.title || m.name,
  description: m.overview,
  poster_url: (m.poster_path || m.profile_path) ? `https://image.tmdb.org/t/p/w500${m.poster_path || m.profile_path}` : null,
  backdrop_url: m.backdrop_path ? `https://image.tmdb.org/t/p/original${m.backdrop_path}` : null,
  genre: m.genre_ids ?? (Array.isArray(m.genres) ? m.genres.map((g: any) => g.id) : undefined),
  rating: m.vote_average,
  vote_count: m.vote_count ?? 0,
  release_year: (m.release_date || m.first_air_date || '').split('-')[0],
  popularity_score: m.popularity,
  created_at: new Date().toISOString(),
  media_type: m.media_type || (m.title ? 'movie' : 'tv')
});

async function fetchPagedTmdb(
  cacheKey: string,
  ttlSeconds: number,
  path: string,
  params: Record<string, any>,
  page: number
): Promise<PagedResult> {
  const safePage = Math.max(1, Number(page) || 1);
  const fullKey = `${cacheKey}_p${safePage}`;
  const cached = await cache.get(fullKey);
  if (cached) {
    const parsed = JSON.parse(cached);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return { results: parsed, page: safePage, total_pages: Math.max(safePage, 1) };
    }
    if (parsed && Array.isArray(parsed.results) && parsed.results.length > 0) {
      return parsed;
    }
  }

  const tmdb = getTmdb();
  const { data } = await tmdb.get(path, {
    params: { ...params, page: safePage },
  });
  const results = (data.results || []).map(mapResult);
  const payload: PagedResult = {
    results,
    page: Number(data.page) || safePage,
    total_pages: Number(data.total_pages) || 1,
  };
  if (results.length > 0) {
    await cache.set(fullKey, payload, ttlSeconds);
  }
  return payload;
}

export const tmdbService = {
  async getTrendingPage(type: 'movie' | 'tv' | 'all' = 'all', page: number = 1): Promise<PagedResult> {
    try {
      return await fetchPagedTmdb(`trending_${type}`, 3600, `/trending/${type}/day`, {}, page);
    } catch (error: any) {
      console.error(`❌ TMDB getTrending (${type}, page ${page}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getTrending(type: 'movie' | 'tv' | 'all' = 'all', page: number = 1) {
    const data = await this.getTrendingPage(type, page);
    return data.results;
  },

  async getPopularPage(type: 'movie' | 'tv', page: number = 1): Promise<PagedResult> {
    try {
      return await fetchPagedTmdb(`popular_${type}`, 3600, `/${type}/popular`, {}, page);
    } catch (error: any) {
      console.error(`❌ TMDB getPopular (${type}, page ${page}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getPopular(type: 'movie' | 'tv', page: number = 1) {
    const data = await this.getPopularPage(type, page);
    return data.results;
  },

  async getTopRatedPage(type: 'movie' | 'tv', page: number = 1): Promise<PagedResult> {
    try {
      return await fetchPagedTmdb(`top_rated_${type}`, 3600, `/${type}/top_rated`, {}, page);
    } catch (error: any) {
      console.error(`❌ TMDB getTopRated (${type}, page ${page}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getTopRated(type: 'movie' | 'tv', page: number = 1) {
    const data = await this.getTopRatedPage(type, page);
    return data.results;
  },

  async getNowPlayingPage(page: number = 1): Promise<PagedResult> {
    try {
      return await fetchPagedTmdb('now_playing', 3600, '/movie/now_playing', {}, page);
    } catch (error: any) {
      console.error(`❌ TMDB getNowPlaying (page ${page}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getNowPlaying(page: number = 1) {
    const data = await this.getNowPlayingPage(page);
    return data.results;
  },

  async getOnAirPage(page: number = 1): Promise<PagedResult> {
    try {
      return await fetchPagedTmdb('on_air', 3600, '/tv/on_the_air', {}, page);
    } catch (error: any) {
      console.error(`❌ TMDB getOnAir (page ${page}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getOnAir(page: number = 1) {
    const data = await this.getOnAirPage(page);
    return data.results;
  },

  async getDetails(type: 'movie' | 'tv', id: string) {
    const cacheKey = `${type}_${id}_details`;
    const cached = await cache.get(cacheKey);
    if (cached) return JSON.parse(cached);

    try {
      const tmdb = getTmdb();
      const { data } = await tmdb.get(`/${type}/${id}`, {
        params: { append_to_response: 'credits,videos,similar,recommendations' }
      });

      const mapped = {
        ...mapResult(data),
        credits: data.credits,
        videos: data.videos,
        similar: (data.similar?.results || []).map(mapResult),
        recommendations: (data.recommendations?.results || []).map(mapResult),
        seasons: data.seasons,
        runtime: data.runtime,
        tagline: data.tagline,
        genres: data.genres
      };

      await cache.set(cacheKey, mapped, 86400); // 24 hours
      return mapped;
    } catch (error: any) {
      console.error(`❌ TMDB getDetails (${type}, ${id}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getCredits(type: 'movie' | 'tv', id: string) {
    try {
      const tmdb = getTmdb();
      const { data } = await tmdb.get(`/${type}/${id}/credits`);
      return data;
    } catch (error: any) {
      console.error(`❌ TMDB getCredits (${type}, ${id}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getSimilar(type: 'movie' | 'tv', id: string, page: number = 1) {
    try {
      const data = await fetchPagedTmdb(`similar_${type}_${id}`, 3600, `/${type}/${id}/similar`, {}, page);
      return data.results;
    } catch (error: any) {
      console.error(`❌ TMDB getSimilar (${type}, ${id}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getRecommendations(type: 'movie' | 'tv', id: string, page: number = 1) {
    try {
      const data = await fetchPagedTmdb(`recommendations_${type}_${id}`, 3600, `/${type}/${id}/recommendations`, {}, page);
      return data.results;
    } catch (error: any) {
      console.error(`❌ TMDB getRecommendations (${type}, ${id}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getRelated(type: 'movie' | 'tv', id: string, page: number = 1) {
    const safePage = Math.max(1, Number(page) || 1);
    if (safePage > 1) return [];

    const cacheKey = `related_${type}_${id}_p${safePage}`;
    const cached = await cache.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) return parsed;
    }

    try {
      const tmdb = getTmdb();

      // 1. Fetch the title's genres
      const { data: detailData } = await tmdb.get(`/${type}/${id}`);
      const titleGenres: number[] = Array.isArray(detailData?.genres)
        ? detailData.genres.map((g: any) => Number(g.id)).filter((g: number) => Number.isFinite(g))
        : [];
      const titleGenreSet = new Set<number>(titleGenres);

      // 2. Fetch /recommendations (pages 1 and 2) and /similar (page 1)
      const [rec1Res, rec2Res, sim1Res] = await Promise.allSettled([
        tmdb.get(`/${type}/${id}/recommendations`, { params: { page: 1 } }),
        tmdb.get(`/${type}/${id}/recommendations`, { params: { page: 2 } }),
        tmdb.get(`/${type}/${id}/similar`, { params: { page: 1 } }),
      ]);

      const rawCandidates: any[] = [
        ...(rec1Res.status === 'fulfilled' ? rec1Res.value.data?.results || [] : []),
        ...(rec2Res.status === 'fulfilled' ? rec2Res.value.data?.results || [] : []),
        ...(sim1Res.status === 'fulfilled' ? sim1Res.value.data?.results || [] : []),
      ];

      // 3. Merge and de-duplicate (recommendations first), remove self, missing poster, vote_count < 50
      const seenIds = new Set<string>();
      const deduped: any[] = [];
      for (const raw of rawCandidates) {
        if (!raw || raw.id == null) continue;
        const rawId = String(raw.id);
        if (rawId === String(id) || seenIds.has(rawId)) continue;
        seenIds.add(rawId);

        const mapped = mapResult({ ...raw, media_type: raw.media_type || type });
        if (!mapped.poster_url) continue;
        if ((mapped.vote_count ?? 0) < 50) continue;
        deduped.push(mapped);
      }

      const countSharedGenres = (item: any): number => {
        if (!Array.isArray(item.genre) || titleGenreSet.size === 0) return 0;
        let count = 0;
        for (const gId of item.genre) {
          if (titleGenreSet.has(Number(gId))) count += 1;
        }
        return count;
      };

      // 4. Keep items sharing at least one genre_id, rank by shared genres then popularity
      let ranked = titleGenreSet.size > 0
        ? deduped.filter((item) => countSharedGenres(item) > 0)
        : deduped;

      ranked.sort((a, b) => {
        const genreDiff = countSharedGenres(b) - countSharedGenres(a);
        if (genreDiff !== 0) return genreDiff;
        return (Number(b.popularity_score) || 0) - (Number(a.popularity_score) || 0);
      });

      // 5. If fewer than 12 remain, top up with /discover/{type} using top two genres
      if (ranked.length < 12 && titleGenres.length > 0) {
        const rankedIds = new Set(ranked.map((item) => String(item.id)));
        const topTwo = titleGenres.slice(0, 2);

        const discoverRequests = [
          tmdb.get(`/discover/${type}`, {
            params: {
              with_genres: topTwo.join(','),
              sort_by: 'popularity.desc',
              'vote_count.gte': 50,
              page: 1,
            },
          }),
        ];

        // Fallback OR query on top two genres if strict AND doesn't produce enough
        if (topTwo.length > 1) {
          discoverRequests.push(
            tmdb.get(`/discover/${type}`, {
              params: {
                with_genres: topTwo.join('|'),
                sort_by: 'popularity.desc',
                'vote_count.gte': 50,
                page: 1,
              },
            })
          );
        }

        const discoverSettled = await Promise.allSettled(discoverRequests);
        const topUps: any[] = [];

        for (const res of discoverSettled) {
          if (res.status !== 'fulfilled') continue;
          const items = res.value.data?.results || [];
          for (const raw of items) {
            if (!raw || raw.id == null) continue;
            const rawId = String(raw.id);
            if (rawId === String(id) || rankedIds.has(rawId)) continue;
            rankedIds.add(rawId);

            const mapped = mapResult({ ...raw, media_type: type });
            if (!mapped.poster_url) continue;
            if ((mapped.vote_count ?? 0) < 50) continue;
            topUps.push(mapped);
          }
        }

        topUps.sort((a, b) => {
          const genreDiff = countSharedGenres(b) - countSharedGenres(a);
          if (genreDiff !== 0) return genreDiff;
          return (Number(b.popularity_score) || 0) - (Number(a.popularity_score) || 0);
        });

        ranked = [...ranked, ...topUps];
      }

      // 6. Return up to 20 and cache for 24 hours
      const finalResults = ranked.slice(0, 20);
      await cache.set(cacheKey, finalResults, 86400);
      return finalResults;
    } catch (error: any) {
      console.error(`❌ TMDB getRelated (${type}, ${id}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getRelatedPage(type: 'movie' | 'tv', id: string, page: number = 1): Promise<PagedResult> {
    const safePage = Math.max(1, Number(page) || 1);
    const results = await this.getRelated(type, id, safePage);
    return {
      results,
      page: safePage,
      total_pages: 1,
    };
  },

  async getImages(type: 'movie' | 'tv', id: string) {
    try {
      const tmdb = getTmdb();
      const { data } = await tmdb.get(`/${type}/${id}/images`, {
        params: { include_image_language: 'en,null' }
      });
      return data;
    } catch (error: any) {
      console.error(`❌ TMDB getImages (${type}, ${id}) error:`, error.response?.data || error.message);
      return { logos: [], backdrops: [], posters: [] };
    }
  },

  async getSeasonDetails(tvId: string, seasonNumber: string) {
    try {
      const tmdb = getTmdb();
      const { data } = await tmdb.get(`/tv/${tvId}/season/${seasonNumber}`);
      return data;
    } catch (error: any) {
      console.error(`❌ TMDB getSeasonDetails (${tvId}, ${seasonNumber}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async searchMulti(query: string, page: number = 1) {
    try {
      const tmdb = getTmdb();
      const { data } = await tmdb.get('/search/multi', {
        params: { query, page }
      });
      return {
        ...data,
        results: (data.results || []).map(mapResult)
      };
    } catch (error: any) {
      console.error(`❌ TMDB searchMulti (${query}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getByGenrePage(type: 'movie' | 'tv', genreIdOrName: string, page: number = 1): Promise<PagedResult> {
    const normalized = String(genreIdOrName || '').toLowerCase();
    const resolvedGenreId = GENRE_NAME_MAP[normalized] || genreIdOrName;
    try {
      return await fetchPagedTmdb(
        `genre_${type}_${resolvedGenreId}`,
        3600,
        `/discover/${type}`,
        { with_genres: resolvedGenreId },
        page
      );
    } catch (error: any) {
      console.error(`❌ TMDB getByGenre (${type}, ${resolvedGenreId}, page ${page}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getByGenre(type: 'movie' | 'tv', genreId: string, page: number = 1) {
    const data = await this.getByGenrePage(type, genreId, page);
    return data.results;
  },

  async getRecent() {
    try {
      const tmdb = getTmdb();
      const { data } = await tmdb.get('/discover/movie', {
        params: {
          sort_by: 'release_date.desc',
          'release_date.lte': new Date().toISOString().split('T')[0],
          with_release_type: '2|3'
        }
      });
      return (data.results || []).map(mapResult);
    } catch (error: any) {
      console.error('❌ TMDB getRecent error:', error.response?.data || error.message);
      throw error;
    }
  },

  async browse(
    category: string,
    options: { type?: 'movie' | 'tv'; page?: number; genre?: string; id?: string } = {}
  ): Promise<PagedResult> {
    const mediaType: 'movie' | 'tv' = options.type === 'tv' ? 'tv' : 'movie';
    const page = Math.max(1, Number(options.page) || 1);

    switch (category) {
      case 'trending':
        return this.getTrendingPage(mediaType, page);
      case 'popular':
        return this.getPopularPage(mediaType, page);
      case 'top-rated':
        return this.getTopRatedPage(mediaType, page);
      case 'now-playing':
        return this.getNowPlayingPage(page);
      case 'on-air':
        return this.getOnAirPage(page);
      case 'genre': {
        if (!options.genre) {
          throw new Error('Missing genre parameter');
        }
        return this.getByGenrePage(mediaType, options.genre, page);
      }
      case 'related': {
        if (!options.id) {
          throw new Error('Missing id parameter');
        }
        return this.getRelatedPage(mediaType, options.id, page);
      }
      default:
        throw new Error(`Unsupported browse category: ${category}`);
    }
  },
};
