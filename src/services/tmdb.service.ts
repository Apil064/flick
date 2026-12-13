import axios from 'axios';
import Redis from 'ioredis';
import dotenv from 'dotenv';
import zlib from 'zlib';
import readline from 'readline';
import MiniSearch, { type SearchResult } from 'minisearch';

dotenv.config();

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';

const MIN_VOTES = 25;
const MIN_POPULARITY = 20;
const LOOSE_MIN_VOTES = 5;
const LOOSE_MIN_POPULARITY = 8;
const FUTURE_DAYS = 30;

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

const memoryTtlCache = new Map<string, { value: string; expiresAt: number }>();

const cache = {
  async get(key: string) {
    if (redis && isRedisAvailable) {
      try {
        const val = await redis.get(key);
        if (val !== null) return val;
      } catch {
        isRedisAvailable = false;
      }
    }
    const mem = memoryTtlCache.get(key);
    if (mem) {
      if (Date.now() < mem.expiresAt) return mem.value;
      memoryTtlCache.delete(key);
    }
    return null;
  },
  async set(key: string, value: any, ttlSeconds: number) {
    const serialized = JSON.stringify(value);
    if (memoryTtlCache.size >= 1000) {
      const oldestKey = memoryTtlCache.keys().next().value;
      if (oldestKey) memoryTtlCache.delete(oldestKey);
    }
    memoryTtlCache.set(key, {
      value: serialized,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    if (!redis || !isRedisAvailable) return;
    try {
      await redis.set(key, serialized, 'EX', ttlSeconds);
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

const mapResult = (m: any) => {
  const genreIds = Array.isArray(m.genre_ids)
    ? m.genre_ids
    : (Array.isArray(m.genres) ? m.genres.map((g: any) => g.id) : undefined);
  const releaseDate = m.release_date || m.first_air_date || '';
  const runtime =
    typeof m.runtime === 'number'
      ? m.runtime
      : Array.isArray(m.episode_run_time) && typeof m.episode_run_time[0] === 'number'
      ? m.episode_run_time[0]
      : undefined;

  return {
    id: m.id,
    title: m.title || m.name,
    description: m.overview,
    poster_url: (m.poster_path || m.profile_path) ? `https://image.tmdb.org/t/p/w500${m.poster_path || m.profile_path}` : null,
    backdrop_url: m.backdrop_path ? `https://image.tmdb.org/t/p/original${m.backdrop_path}` : null,
    genre: genreIds,
    genre_ids: genreIds,
    rating: m.vote_average,
    vote_count: m.vote_count ?? 0,
    release_date: releaseDate,
    release_year: releaseDate.split('-')[0],
    popularity_score: m.popularity,
    adult: Boolean(m.adult),
    ...(runtime !== undefined ? { runtime } : {}),
    created_at: new Date().toISOString(),
    media_type: m.media_type || (m.title ? 'movie' : 'tv')
  };
};

const SEARCH_POOL_CACHE_KEY = 'search_candidate_pool_v2';
const SEARCH_POOL_TTL_SECONDS = 6 * 3600; // 6 hours
const SEARCH_QUERY_TTL_SECONDS = 5 * 60;  // 5 minutes
const SEARCH_INDEX_REFRESH_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_INDEX_TITLES = 60_000;
const DAILY_EXPORT_MIN_POPULARITY = LOOSE_MIN_POPULARITY;

interface PoolEntry {
  item: any;
  normTitle: string;
}

interface SearchIndexDoc {
  key: string;
  id: number;
  media_type: 'movie' | 'tv';
  title: string;
  popularity: number;
}

let cachedPoolEntries: PoolEntry[] | null = null;
let cachedPoolExpiresAt = 0;
let candidatePoolInFlight: Promise<PoolEntry[]> | null = null;
const smartSearchMemoryCache = new Map<string, { expiresAt: number; data: any }>();

let miniSearchIndex: MiniSearch<SearchIndexDoc> | null = null;
let poolItemByKey = new Map<string, any>();
let searchIndexBuildPromise: Promise<void> | null = null;
let searchIndexRefreshTimer: NodeJS.Timeout | null = null;

function normalizeSearchText(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const processSearchTerm = (term: string): string | null => {
  const normalized = term
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  return normalized.length > 0 ? normalized : null;
};

function getYesterdayUtcDateString(): string {
  const yesterday = new Date(Date.now() - 86_400_000);
  const mm = String(yesterday.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(yesterday.getUTCDate()).padStart(2, '0');
  const yyyy = yesterday.getUTCFullYear();
  return `${mm}_${dd}_${yyyy}`;
}

async function streamTmdbDailyExport(
  mediaType: 'movie' | 'tv',
  dateStr: string,
  minPopularity: number
): Promise<SearchIndexDoc[]> {
  const prefix = mediaType === 'movie' ? 'movie_ids' : 'tv_series_ids';
  const url = `https://files.tmdb.org/p/exports/${prefix}_${dateStr}.json.gz`;
  const docs: SearchIndexDoc[] = [];

  const response = await axios.get(url, {
    responseType: 'stream',
    timeout: 30_000,
  });

  const gunzip = zlib.createGunzip();
  const rawStream = response.data;
  rawStream.on('error', (err: Error) => {
    gunzip.destroy(err);
  });

  const input = rawStream.pipe(gunzip);
  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || obj.id == null) continue;
    if (obj.adult === true || obj.video === true) continue;

    const popularity = Number(obj.popularity) || 0;
    if (popularity < minPopularity) continue;

    const rawTitle = mediaType === 'movie' ? obj.original_title : obj.original_name;
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (!title) continue;

    const id = Number(obj.id);
    if (!Number.isFinite(id)) continue;

    docs.push({
      key: `${mediaType}:${id}`,
      id,
      media_type: mediaType,
      title,
      popularity,
    });
  }

  return docs;
}

function toSearchCardItem(details: any, mediaType: 'movie' | 'tv') {
  if (!details || details.id == null || !details.poster_url) return null;
  return {
    id: details.id,
    title: details.title,
    description: details.description,
    poster_url: details.poster_url,
    backdrop_url: details.backdrop_url,
    genre: details.genre ?? details.genre_ids,
    genre_ids: details.genre_ids ?? details.genre,
    rating: details.rating,
    vote_count: details.vote_count ?? 0,
    release_date: details.release_date || '',
    release_year: details.release_year,
    popularity_score: details.popularity_score,
    adult: Boolean(details.adult),
    ...(typeof details.runtime === 'number' ? { runtime: details.runtime } : {}),
    created_at: details.created_at,
    media_type: details.media_type === 'tv' ? 'tv' : details.media_type === 'movie' ? 'movie' : mediaType,
  };
}

function passesSearchQualityFilter(item: any, normQuery: string): boolean {
  if (!item || item.id == null) return false;
  if (item.media_type !== 'movie' && item.media_type !== 'tv') return false;
  if (!item.poster_url) return false;
  if (item.adult === true) return false;

  const overview = String(item.description ?? item.overview ?? '').trim();
  if (!overview) return false;

  const releaseDate = String(item.release_date || '').trim();
  if (!releaseDate) return false;
  const releaseTime = Date.parse(releaseDate);
  if (!Number.isFinite(releaseTime)) return false;
  const maxFutureTime = Date.now() + FUTURE_DAYS * 24 * 60 * 60 * 1000;
  if (releaseTime > maxFutureTime) return false;

  const genreIds: number[] = Array.isArray(item.genre_ids)
    ? item.genre_ids.map(Number)
    : Array.isArray(item.genre)
    ? item.genre.map(Number)
    : [];
  const runtime = typeof item.runtime === 'number' ? item.runtime : null;
  if (genreIds.includes(99) && runtime !== null && runtime > 0 && runtime < 40) {
    return false;
  }

  const normTitle = normalizeSearchText(item.title || '');
  const isExactOrPrefix =
    Boolean(normQuery) &&
    Boolean(normTitle) &&
    (normTitle === normQuery || normTitle.startsWith(normQuery));

  const minVotes = isExactOrPrefix ? LOOSE_MIN_VOTES : MIN_VOTES;
  const minPop = isExactOrPrefix ? LOOSE_MIN_POPULARITY : MIN_POPULARITY;
  const voteCount = Number(item.vote_count) || 0;
  const popularity = Number(item.popularity_score ?? item.popularity) || 0;

  return voteCount >= minVotes || popularity >= minPop;
}

function isTypoMatchForSuggestion(normQuery: string, title: string): boolean {
  if (!normQuery || normQuery.length < 4 || !title) return false;
  const normTitle = normalizeSearchText(title);
  if (!normTitle) return false;
  if (normTitle.includes(normQuery)) return false;

  const queryWords = normQuery.split(' ').filter(Boolean);
  const titleWords = normTitle.split(' ').filter(Boolean);
  const allWordsMatchPrefix = queryWords.every((qw) =>
    titleWords.some((tw) => tw.startsWith(qw))
  );
  return !allWordsMatchPrefix;
}

async function getSearchCandidatePool(): Promise<PoolEntry[]> {
  if (cachedPoolEntries && Date.now() < cachedPoolExpiresAt) {
    return cachedPoolEntries;
  }

  if (candidatePoolInFlight) {
    return candidatePoolInFlight;
  }

  candidatePoolInFlight = (async () => {
    try {
      const cached = await cache.get(SEARCH_POOL_CACHE_KEY);
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const entries: PoolEntry[] = parsed.map((item: any) => ({
              item,
              normTitle: normalizeSearchText(item.title || ''),
            }));
            cachedPoolEntries = entries;
            cachedPoolExpiresAt = Date.now() + SEARCH_POOL_TTL_SECONDS * 1000;
            return entries;
          }
        } catch {
          // ignore malformed cache and rebuild
        }
      }

      const tmdb = getTmdb();
      const requests: Array<{ promise: Promise<any>; fallbackType?: 'movie' | 'tv' }> = [];

      for (let p = 1; p <= 3; p++) {
        requests.push({ promise: tmdb.get('/trending/all/week', { params: { page: p } }) });
      }
      for (let p = 1; p <= 10; p++) {
        requests.push({ promise: tmdb.get('/movie/popular', { params: { page: p } }), fallbackType: 'movie' });
      }
      for (let p = 1; p <= 10; p++) {
        requests.push({ promise: tmdb.get('/tv/popular', { params: { page: p } }), fallbackType: 'tv' });
      }
      for (let p = 1; p <= 10; p++) {
        requests.push({ promise: tmdb.get('/movie/top_rated', { params: { page: p } }), fallbackType: 'movie' });
      }
      for (let p = 1; p <= 10; p++) {
        requests.push({ promise: tmdb.get('/tv/top_rated', { params: { page: p } }), fallbackType: 'tv' });
      }

      const settled = await Promise.allSettled(requests.map((r) => r.promise));
      const dedupeMap = new Map<string, PoolEntry>();

      settled.forEach((res, idx) => {
        if (res.status !== 'fulfilled') return;
        const fallbackType = requests[idx].fallbackType;
        const rows = res.value.data?.results || [];
        for (const raw of rows) {
          if (!raw || raw.id == null) continue;
          const mapped = mapResult(
            fallbackType ? { ...raw, media_type: raw.media_type || fallbackType } : raw
          );
          if (mapped.media_type !== 'movie' && mapped.media_type !== 'tv') continue;
          if (!mapped.poster_url) continue;

          const dedupeKey = `${mapped.media_type}:${mapped.id}`;
          if (!dedupeMap.has(dedupeKey)) {
            dedupeMap.set(dedupeKey, {
              item: mapped,
              normTitle: normalizeSearchText(mapped.title || ''),
            });
          }
        }
      });

      const entries = Array.from(dedupeMap.values());
      const itemsOnly = entries.map((e) => e.item);
      if (itemsOnly.length > 0) {
        cachedPoolEntries = entries;
        cachedPoolExpiresAt = Date.now() + SEARCH_POOL_TTL_SECONDS * 1000;
        await cache.set(SEARCH_POOL_CACHE_KEY, itemsOnly, SEARCH_POOL_TTL_SECONDS);
      }
      return entries;
    } finally {
      candidatePoolInFlight = null;
    }
  })();

  return candidatePoolInFlight;
}

export async function refreshSearchIndex(): Promise<void> {
  if (searchIndexBuildPromise) {
    return searchIndexBuildPromise;
  }

  searchIndexBuildPromise = (async () => {
    try {
      const dateStr = getYesterdayUtcDateString();
      const [movieExportRes, tvExportRes, poolRes] = await Promise.allSettled([
        streamTmdbDailyExport('movie', dateStr, DAILY_EXPORT_MIN_POPULARITY),
        streamTmdbDailyExport('tv', dateStr, DAILY_EXPORT_MIN_POPULARITY),
        getSearchCandidatePool(),
      ]);

      if (movieExportRes.status === 'rejected') {
        console.warn(
          `[SearchIndex] Failed to load TMDB movie export (${dateStr}):`,
          movieExportRes.reason?.message || movieExportRes.reason
        );
      }
      if (tvExportRes.status === 'rejected') {
        console.warn(
          `[SearchIndex] Failed to load TMDB TV export (${dateStr}):`,
          tvExportRes.reason?.message || tvExportRes.reason
        );
      }
      if (poolRes.status === 'rejected') {
        console.warn(
          '[SearchIndex] Failed to load candidate pool:',
          poolRes.reason?.message || poolRes.reason
        );
      }

      const docsByKey = new Map<string, SearchIndexDoc>();
      const newPoolItemByKey = new Map<string, any>();

      const addExportDocs = (rows: SearchIndexDoc[]) => {
        for (const doc of rows) {
          const existing = docsByKey.get(doc.key);
          if (!existing || doc.popularity > existing.popularity) {
            docsByKey.set(doc.key, doc);
          }
        }
      };

      if (movieExportRes.status === 'fulfilled') {
        addExportDocs(movieExportRes.value);
      }
      if (tvExportRes.status === 'fulfilled') {
        addExportDocs(tvExportRes.value);
      }

      if (poolRes.status === 'fulfilled') {
        for (const entry of poolRes.value) {
          const item = entry.item;
          if (!item || item.id == null) continue;
          const mediaType: 'movie' | 'tv' = item.media_type === 'tv' ? 'tv' : 'movie';
          const id = Number(item.id);
          if (!Number.isFinite(id)) continue;
          const key = `${mediaType}:${id}`;
          newPoolItemByKey.set(key, item);

          const title = typeof item.title === 'string' ? item.title.trim() : '';
          if (!title) continue;
          const pop = Number(item.popularity_score) || 0;
          const existing = docsByKey.get(key);
          const mergedPop = existing ? Math.max(existing.popularity, pop) : pop;
          if (mergedPop < LOOSE_MIN_POPULARITY) continue;

          docsByKey.set(key, {
            key,
            id,
            media_type: mediaType,
            title, // prefer localized title from candidate pool
            popularity: mergedPop,
          });
        }
      }

      let docs = Array.from(docsByKey.values());
      if (docs.length > MAX_INDEX_TITLES) {
        docs.sort((a, b) => b.popularity - a.popularity);
        docs = docs.slice(0, MAX_INDEX_TITLES);
      }

      const index = new MiniSearch<SearchIndexDoc>({
        idField: 'key',
        fields: ['title'],
        storeFields: ['id', 'media_type', 'popularity', 'title'],
        processTerm: processSearchTerm,
      });

      if (docs.length > 0) {
        await index.addAllAsync(docs, { chunkSize: 2500 });
      }

      miniSearchIndex = index;
      poolItemByKey = newPoolItemByKey;
      smartSearchMemoryCache.clear();

      console.log(`[SearchIndex] Indexed ${index.documentCount} titles`);
    } catch (error: any) {
      console.error('[SearchIndex] Unexpected error building index:', error?.message || error);
    } finally {
      searchIndexBuildPromise = null;
    }
  })();

  return searchIndexBuildPromise;
}

export function initSearchIndex(): Promise<void> {
  if (!searchIndexRefreshTimer) {
    searchIndexRefreshTimer = setInterval(() => {
      refreshSearchIndex().catch((err) => {
        console.error('[SearchIndex] 24h refresh failed:', err?.message || err);
      });
    }, SEARCH_INDEX_REFRESH_MS);
    searchIndexRefreshTimer.unref();
  }
  return refreshSearchIndex();
}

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
    if (cached) {
      const parsed = JSON.parse(cached);
      if (parsed && parsed.release_date !== undefined) {
        return parsed;
      }
    }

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

  async getSimilar(type: 'movie' | 'tv', id: string, page: number = 1, ttlSeconds: number = 3600) {
    try {
      const data = await fetchPagedTmdb(`similar_${type}_${id}`, ttlSeconds, `/${type}/${id}/similar`, {}, page);
      return data.results;
    } catch (error: any) {
      console.error(`❌ TMDB getSimilar (${type}, ${id}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async getRecommendations(type: 'movie' | 'tv', id: string, page: number = 1, ttlSeconds: number = 3600) {
    try {
      const data = await fetchPagedTmdb(`recommendations_${type}_${id}`, ttlSeconds, `/${type}/${id}/recommendations`, {}, page);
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
      const normQuery = normalizeSearchText(query);
      const mapped = (data.results || []).map(mapResult);
      const filtered = mapped.filter((item: any) => passesSearchQualityFilter(item, normQuery));
      console.debug(
        `[SearchMulti] query="${query}" filtered=${mapped.length - filtered.length} kept=${filtered.length}`
      );
      return {
        ...data,
        results: filtered
      };
    } catch (error: any) {
      console.error(`❌ TMDB searchMulti (${query}) error:`, error.response?.data || error.message);
      throw error;
    }
  },

  async searchSmart(query: string) {
    const normQuery = normalizeSearchText(query);
    if (!normQuery) {
      return {
        page: 1,
        results: [],
        total_pages: 0,
        total_results: 0,
        suggestion: null,
      };
    }

    const memEntry = smartSearchMemoryCache.get(normQuery);
    if (memEntry && Date.now() < memEntry.expiresAt) {
      return memEntry.data;
    }

    const queryCacheKey = `search_smart_v3_${normQuery}`;
    const cached = await cache.get(queryCacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        if (parsed && Array.isArray(parsed.results)) {
          smartSearchMemoryCache.set(normQuery, {
            expiresAt: Date.now() + SEARCH_QUERY_TTL_SECONDS * 1000,
            data: parsed,
          });
          return parsed;
        }
      } catch {
        // ignore malformed cache
      }
    }

    if (!miniSearchIndex) {
      await initSearchIndex();
    }

    const tmdb = getTmdb();
    const queryWords = normQuery.split(' ').filter(Boolean);

    const tmdbMultiPromise =
      normQuery.length >= 3
        ? tmdb.get('/search/multi', { params: { query: normQuery, page: 1 } })
        : Promise.resolve({ data: { results: [] } });

    // Run MiniSearch synchronously
    let rawHits: SearchResult[] = [];
    const andMatchKeys = new Set<string>();

    if (miniSearchIndex) {
      if (queryWords.length >= 2) {
        const andHits = miniSearchIndex.search(query, {
          prefix: true,
          fuzzy: 0.2,
          combineWith: 'AND',
        });
        for (const h of andHits) {
          andMatchKeys.add(`${h.media_type}:${h.id}`);
        }
        rawHits =
          andHits.length >= 5
            ? andHits
            : miniSearchIndex.search(query, {
                prefix: true,
                fuzzy: 0.2,
                combineWith: 'OR',
              });
      } else {
        rawHits = miniSearchIndex.search(query, {
          prefix: true,
          fuzzy: 0.2,
        });
      }
    }

    const top40Hits = rawHits
      .map((hit) => {
        const mediaType: 'movie' | 'tv' = hit.media_type === 'tv' ? 'tv' : 'movie';
        const id = Number(hit.id);
        const pop = Math.max(Number(hit.popularity) || 0, 1);
        const boostedScore = hit.score * (1 + Math.log10(pop) / 4);
        return {
          key: `${mediaType}:${id}`,
          id,
          mediaType,
          rawScore: hit.score,
          boostedScore,
          title: typeof hit.title === 'string' ? hit.title : '',
          isAndMatch: andMatchKeys.has(`${mediaType}:${id}`),
        };
      })
      .filter((h) => Number.isFinite(h.id))
      .sort((a, b) => {
        if (a.isAndMatch !== b.isAndMatch) return a.isAndMatch ? -1 : 1;
        return b.boostedScore - a.boostedScore;
      })
      .slice(0, 40);

    // Load full display data for MiniSearch top 40 in batches of 5 (reusing cached pool or getDetails)
    const resolveMiniHitsPromise = (async () => {
      const resolvedByKey = new Map<string, any>();
      const missingHits: typeof top40Hits = [];

      for (const hit of top40Hits) {
        const poolItem = poolItemByKey.get(hit.key);
        if (poolItem && poolItem.poster_url && poolItem.release_date !== undefined) {
          resolvedByKey.set(hit.key, poolItem);
        } else {
          missingHits.push(hit);
        }
      }

      for (let i = 0; i < missingHits.length; i += 5) {
        const batch = missingHits.slice(i, i + 5);
        const settled = await Promise.allSettled(
          batch.map((h) => this.getDetails(h.mediaType, String(h.id)))
        );
        settled.forEach((res, idx) => {
          if (res.status !== 'fulfilled') return;
          const hit = batch[idx];
          const card = toSearchCardItem(res.value, hit.mediaType);
          if (card) {
            resolvedByKey.set(hit.key, card);
          }
        });
      }

      let filteredMiniCount = 0;
      const keptEntries = top40Hits
        .map((hit) => {
          const item = resolvedByKey.get(hit.key);
          if (!item) {
            filteredMiniCount += 1;
            return null;
          }
          if (!passesSearchQualityFilter(item, normQuery)) {
            filteredMiniCount += 1;
            return null;
          }
          const pop = Math.max(Number(item.popularity_score) || 0, 1);
          const boostedScore = hit.rawScore * (1 + Math.log10(pop) / 4);
          return { ...hit, boostedScore, item };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .sort((a, b) => {
          if (a.isAndMatch !== b.isAndMatch) return a.isAndMatch ? -1 : 1;
          return b.boostedScore - a.boostedScore;
        });

      return { keptEntries, filteredMiniCount };
    })();

    const [miniResolvedRes, tmdbRes] = await Promise.allSettled([
      resolveMiniHitsPromise,
      tmdbMultiPromise,
    ]);

    const miniEntries = miniResolvedRes.status === 'fulfilled' ? miniResolvedRes.value.keptEntries : [];
    const miniFilteredCount = miniResolvedRes.status === 'fulfilled' ? miniResolvedRes.value.filteredMiniCount : 0;

    const tmdbItems: any[] = [];
    let tmdbFilteredCount = 0;
    if (tmdbRes.status === 'fulfilled') {
      for (const raw of tmdbRes.value.data?.results || []) {
        if (!raw || raw.id == null) continue;
        const mapped = mapResult(raw);
        if (!passesSearchQualityFilter(mapped, normQuery)) {
          tmdbFilteredCount += 1;
          continue;
        }
        tmdbItems.push(mapped);
      }
    }

    // Merge, dedupe, and rank MiniSearch hits first when they have a high score
    const highMiniThreshold = queryWords.length >= 2 ? 4.0 : 2.0;
    const isHighMiniHit = (entry: (typeof miniEntries)[number]) =>
      entry.isAndMatch || entry.boostedScore >= highMiniThreshold;

    const mergedResults: any[] = [];
    const seenKeys = new Set<string>();
    let firstIsFromMini = false;

    const pushUnique = (item: any, fromMini: boolean) => {
      const mediaType = item.media_type === 'tv' ? 'tv' : 'movie';
      const key = `${mediaType}:${item.id}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      if (mergedResults.length === 0) {
        firstIsFromMini = fromMini;
      }
      mergedResults.push(item);
    };

    for (const entry of miniEntries) {
      if (isHighMiniHit(entry)) {
        pushUnique(entry.item, true);
      }
    }

    for (const item of tmdbItems) {
      pushUnique(item, false);
    }

    for (const entry of miniEntries) {
      if (!isHighMiniHit(entry)) {
        pushUnique(entry.item, true);
      }
    }

    const finalResults = mergedResults.slice(0, 40);
    console.debug(
      `[SearchSmart] query="${query}" filtered=${miniFilteredCount + tmdbFilteredCount} kept=${finalResults.length}`
    );

    const best = finalResults[0];
    const suggestion =
      firstIsFromMini && best?.title && isTypoMatchForSuggestion(normQuery, String(best.title))
        ? String(best.title)
        : null;

    const response = {
      page: 1,
      results: finalResults,
      total_pages: 1,
      total_results: finalResults.length,
      suggestion,
    };

    await cache.set(queryCacheKey, response, SEARCH_QUERY_TTL_SECONDS);
    if (smartSearchMemoryCache.size >= 200) {
      const oldestKey = smartSearchMemoryCache.keys().next().value;
      if (oldestKey) smartSearchMemoryCache.delete(oldestKey);
    }
    smartSearchMemoryCache.set(normQuery, {
      expiresAt: Date.now() + SEARCH_QUERY_TTL_SECONDS * 1000,
      data: response,
    });

    return response;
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

  async getCachedUserRecommendations(userId: string): Promise<{ rows: Array<{ title: string; items: any[] }> } | null> {
    if (!userId) return null;
    const cacheKey = `user_recommendations_v2_${userId}`;
    const cached = await cache.get(cacheKey);
    if (!cached) return null;
    try {
      const parsed = JSON.parse(cached);
      if (parsed && Array.isArray(parsed.rows)) {
        return parsed;
      }
    } catch {
      // ignore malformed cache
    }
    return null;
  },

  async getUserRecommendations(
    userId: string,
    seeds: Array<{ tmdb_id: number; media_type: 'movie' | 'tv'; title: string; weight: number }>,
    excludedKeys: Set<string>
  ): Promise<{ rows: Array<{ title: string; items: any[] }> }> {
    const cached = await this.getCachedUserRecommendations(userId);
    if (cached) return cached;

    if (!seeds || seeds.length === 0) {
      return { rows: [] };
    }

    const SEED_TTL_SECONDS = 86400; // 24 hours
    const USER_RECS_TTL_SECONDS = 1800; // 30 minutes
    const seedDataList: Array<{
      seed: { tmdb_id: number; media_type: 'movie' | 'tv'; title: string; weight: number };
      recommendations: any[];
      similar: any[];
      genreIds: number[];
      seedTitle: string;
    }> = [];

    // Process seeds in batches of 4 to respect TMDB rate limits
    for (let i = 0; i < seeds.length; i += 4) {
      const batch = seeds.slice(i, i + 4);
      const batchResults = await Promise.allSettled(
        batch.map(async (seed) => {
          const type = seed.media_type;
          const id = String(seed.tmdb_id);
          const [recRes, simRes, detRes] = await Promise.allSettled([
            this.getRecommendations(type, id, 1, SEED_TTL_SECONDS),
            this.getSimilar(type, id, 1, SEED_TTL_SECONDS),
            this.getDetails(type, id),
          ]);

          const recommendations =
            recRes.status === 'fulfilled' && Array.isArray(recRes.value) ? recRes.value : [];
          const similar =
            simRes.status === 'fulfilled' && Array.isArray(simRes.value) ? simRes.value : [];
          const details = detRes.status === 'fulfilled' ? detRes.value : null;

          const rawGenres = details?.genre_ids ?? details?.genres ?? [];
          const genreIds: number[] = Array.isArray(rawGenres)
            ? Array.from(
                new Set(
                  rawGenres
                    .map((g: any) => Number(typeof g === 'object' ? g?.id : g))
                    .filter((n) => Number.isFinite(n) && n > 0)
                )
              )
            : [];

          return {
            seed,
            recommendations,
            similar,
            genreIds,
            seedTitle: seed.title || details?.title || '',
          };
        })
      );

      for (const res of batchResults) {
        if (res.status === 'fulfilled') {
          seedDataList.push(res.value);
        }
      }
    }

    // Build genre profile: genre id -> sum of seed weights
    const genreProfile = new Map<number, number>();
    const seedWeightByKey = new Map<string, number>();
    for (const entry of seedDataList) {
      const seedKey = `${entry.seed.media_type}:${entry.seed.tmdb_id}`;
      seedWeightByKey.set(seedKey, entry.seed.weight);
      for (const gid of entry.genreIds) {
        genreProfile.set(gid, (genreProfile.get(gid) || 0) + entry.seed.weight);
      }
    }

    interface CandidateRecord {
      key: string;
      item: any;
      seedMultipliers: Map<string, number>;
      score: number;
    }

    const candidatesMap = new Map<string, CandidateRecord>();

    const registerCandidates = (
      seedKey: string,
      fallbackType: 'movie' | 'tv',
      items: any[],
      multiplier: number
    ) => {
      for (const raw of items) {
        if (!raw || raw.id == null) continue;
        if (!raw.poster_url) continue;
        if ((Number(raw.vote_count) || 0) < 50) continue;

        const mediaType: 'movie' | 'tv' =
          raw.media_type === 'tv' ? 'tv' : raw.media_type === 'movie' ? 'movie' : fallbackType;
        const candKey = `${mediaType}:${raw.id}`;
        if (excludedKeys.has(candKey)) continue;

        const normalizedItem =
          raw.media_type === mediaType && raw.genre_ids !== undefined
            ? raw
            : {
                ...raw,
                media_type: mediaType,
                genre_ids: raw.genre_ids ?? raw.genre,
              };

        let cand = candidatesMap.get(candKey);
        if (!cand) {
          cand = {
            key: candKey,
            item: normalizedItem,
            seedMultipliers: new Map<string, number>(),
            score: 0,
          };
          candidatesMap.set(candKey, cand);
        }

        const prevSeedMult = cand.seedMultipliers.get(seedKey) || 0;
        if (multiplier > prevSeedMult) {
          cand.seedMultipliers.set(seedKey, multiplier);
        }
      }
    };

    for (const entry of seedDataList) {
      const seedKey = `${entry.seed.media_type}:${entry.seed.tmdb_id}`;
      registerCandidates(seedKey, entry.seed.media_type, entry.recommendations, 1.5);
      registerCandidates(seedKey, entry.seed.media_type, entry.similar, 1.0);
    }

    // Score each candidate
    for (const cand of candidatesMap.values()) {
      let seedScore = 0;
      for (const [seedKey, mult] of cand.seedMultipliers.entries()) {
        seedScore += (seedWeightByKey.get(seedKey) || 0) * mult;
      }

      const rawGenres: any[] = Array.isArray(cand.item.genre_ids)
        ? cand.item.genre_ids
        : Array.isArray(cand.item.genre)
        ? cand.item.genre
        : [];
      const uniqueGenreIds = Array.from(
        new Set(rawGenres.map((g) => Number(g)).filter((n) => Number.isFinite(n) && n > 0))
      );

      let genreOverlap = 0;
      for (const gid of uniqueGenreIds) {
        genreOverlap += genreProfile.get(gid) || 0;
      }

      const voteTerm = (Number(cand.item.rating) || 0) / 10;
      cand.score = seedScore + 0.5 * genreOverlap + voteTerm;
    }

    // Merge all candidates, sort by score, and interleave top 30:
    // - no more than 3 items in a row sharing the same first genre id
    // - at most 12 items that came from any single seed
    const remaining = Array.from(candidatesMap.values()).sort((a, b) => b.score - a.score);
    const picked: CandidateRecord[] = [];
    const seedCounts = new Map<string, number>();

    const getFirstGenreId = (item: any): number | null => {
      const first = Array.isArray(item.genre_ids)
        ? item.genre_ids[0]
        : Array.isArray(item.genre)
        ? item.genre[0]
        : null;
      const num = Number(first);
      return Number.isFinite(num) && num > 0 ? num : null;
    };

    const wouldViolateGenreStreak = (firstGenreId: number | null): boolean => {
      if (firstGenreId === null || picked.length < 3) return false;
      const len = picked.length;
      return (
        getFirstGenreId(picked[len - 1].item) === firstGenreId &&
        getFirstGenreId(picked[len - 2].item) === firstGenreId &&
        getFirstGenreId(picked[len - 3].item) === firstGenreId
      );
    };

    const wouldExceedSeedCap = (cand: CandidateRecord): boolean => {
      for (const seedKey of cand.seedMultipliers.keys()) {
        if ((seedCounts.get(seedKey) || 0) >= 12) {
          return true;
        }
      }
      return false;
    };

    while (picked.length < 30 && remaining.length > 0) {
      let chosenIndex = -1;
      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i];
        if (wouldExceedSeedCap(cand)) continue;
        if (wouldViolateGenreStreak(getFirstGenreId(cand.item))) continue;
        chosenIndex = i;
        break;
      }

      if (chosenIndex === -1) break;

      const [chosen] = remaining.splice(chosenIndex, 1);
      picked.push(chosen);
      for (const seedKey of chosen.seedMultipliers.keys()) {
        seedCounts.set(seedKey, (seedCounts.get(seedKey) || 0) + 1);
      }
    }

    const rows: Array<{ title: string; items: any[] }> =
      picked.length >= 8
        ? [{ title: 'Recommended for you', items: picked.map((c) => c.item) }]
        : [];

    const result = { rows };
    await cache.set(`user_recommendations_v2_${userId}`, result, USER_RECS_TTL_SECONDS);
    return result;
  },
};
