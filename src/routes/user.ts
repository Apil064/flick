import { Router } from 'express';
import { query } from '../lib/db';
import { requireAuth } from '../middleware/auth.middleware';
import { tmdbService } from '../services/tmdb.service';
import { isFinished } from '../utils/watchProgress';

const router = Router();

// All routes here require authentication
router.use(requireAuth);

router.get('/watchlist', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth.userId;
    console.log(`🔍 Fetching watchlist for user: ${userId}`);
    const result = await query('SELECT * FROM watchlist WHERE user_id = $1 ORDER BY added_at DESC', [userId]);
    res.json(result.rows);
  } catch (error: any) {
    console.error('❌ Failed to fetch watchlist:', error.message);
    res.status(500).json({ error: 'Failed to fetch watchlist', details: error.message });
  }
});

router.post('/watchlist', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth.userId;
    const { tmdb_id, media_type, title, poster_path } = req.body;
    console.log(`📝 Adding to watchlist: User=${userId}, Item=${tmdb_id}`);
    
    await query(
      'INSERT INTO watchlist (user_id, tmdb_id, media_type, title, poster_path) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
      [userId, tmdb_id, media_type, title, poster_path]
    );
    res.status(201).json({ success: true });
  } catch (error: any) {
    console.error('❌ Failed to add to watchlist:', error.message);
    res.status(500).json({ error: 'Failed to add to watchlist', details: error.message });
  }
});

router.delete('/watchlist/:id', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth.userId;
    await query('DELETE FROM watchlist WHERE user_id = $1 AND tmdb_id = $2', [userId, req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to remove from watchlist' });
  }
});

router.get('/continue-watching', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth.userId;
    // Pick most recent entry per title first, then filter out finished titles
    const result = await query(
      `SELECT * FROM (
         SELECT DISTINCT ON (tmdb_id) *
         FROM watch_history
         WHERE user_id = $1
         ORDER BY tmdb_id, last_watched DESC
       ) AS latest_per_title
       WHERE NOT (
         duration_seconds > 0
         AND (
           progress_seconds >= duration_seconds * 0.92
           OR (duration_seconds >= 1200 AND duration_seconds - progress_seconds <= 300)
         )
       )
       ORDER BY last_watched DESC
       LIMIT 20`,
      [userId]
    );
    res.json(result.rows);
  } catch (error: any) {
    console.error('❌ Failed to fetch continue watching:', error.message);
    res.status(500).json({ error: 'Failed to fetch continue watching' });
  }
});

router.post('/progress', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth.userId;
    const {
      tmdb_id,
      media_type,
      title,
      poster_path,
      backdrop_path,
      season,
      episode,
      progress_seconds,
      duration_seconds,
      completed,
    } = req.body;
    
    const s = Math.max(0, Math.floor(Number(season) || 0));
    const e = Math.max(0, Math.floor(Number(episode) || 0));
    const d = Math.max(0, Math.floor(Number(duration_seconds) || 0));
    const p = completed === true && d > 0
      ? d
      : Math.max(0, Math.floor(Number(progress_seconds) || 0));

    await query(
      `INSERT INTO watch_history (
        user_id, tmdb_id, media_type, title, poster_path, backdrop_path, season, episode, progress_seconds, duration_seconds, last_watched
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
      ON CONFLICT (user_id, tmdb_id, season, episode) DO UPDATE SET
        progress_seconds = CASE WHEN EXCLUDED.progress_seconds > 0 THEN EXCLUDED.progress_seconds ELSE watch_history.progress_seconds END,
        duration_seconds = CASE WHEN EXCLUDED.duration_seconds > 0 THEN EXCLUDED.duration_seconds ELSE watch_history.duration_seconds END,
        poster_path = COALESCE(NULLIF(EXCLUDED.poster_path, ''), watch_history.poster_path),
        backdrop_path = COALESCE(NULLIF(EXCLUDED.backdrop_path, ''), watch_history.backdrop_path),
        title = EXCLUDED.title,
        last_watched = NOW()`,
      [userId, tmdb_id, media_type, title, poster_path, backdrop_path, s, e, p, d]
    );
    res.status(201).json({ success: true });
  } catch (error: any) {
    console.error('❌ Failed to save progress:', error.message);
    res.status(500).json({ error: 'Failed to save progress' });
  }
});

router.get('/history', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth.userId;
    const result = await query(
      'SELECT * FROM watch_history WHERE user_id = $1 ORDER BY last_watched DESC',
      [userId]
    );
    res.json(result.rows);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch watch history' });
  }
});

router.delete('/history/:tmdbId', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth.userId;
    await query(
      'DELETE FROM watch_history WHERE user_id = $1 AND tmdb_id = $2',
      [userId, req.params.tmdbId]
    );
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to remove from history' });
  }
});

router.delete('/history', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth.userId;
    await query(
      'DELETE FROM watch_history WHERE user_id = $1',
      [userId]
    );
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to clear history' });
  }
});

router.get('/recommendations', async (req, res) => {
  try {
    // @ts-ignore
    const userId = req.auth?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const cached = await tmdbService.getCachedUserRecommendations(userId);
    if (cached) {
      return res.json(cached);
    }

    const [historyResult, watchlistResult, allHistoryKeysResult] = await Promise.all([
      query(
        `SELECT tmdb_id, media_type, title, progress_seconds, duration_seconds, last_watched
         FROM watch_history
         WHERE user_id = $1
         ORDER BY last_watched DESC
         LIMIT 80`,
        [userId]
      ),
      query(
        `SELECT tmdb_id, media_type, title, added_at
         FROM watchlist
         WHERE user_id = $1`,
        [userId]
      ),
      query(
        `SELECT DISTINCT tmdb_id, media_type
         FROM watch_history
         WHERE user_id = $1`,
        [userId]
      ),
    ]);

    if (historyResult.rows.length === 0 && watchlistResult.rows.length === 0) {
      return res.json({ rows: [] });
    }

    const nowMs = Date.now();
    const historyCollapsed = new Map<
      string,
      { tmdb_id: number; media_type: 'movie' | 'tv'; title: string; weight: number; latestMs: number }
    >();

    for (const row of historyResult.rows) {
      const tmdbId = Number(row.tmdb_id);
      if (!Number.isFinite(tmdbId)) continue;
      const mediaType: 'movie' | 'tv' = row.media_type === 'tv' ? 'tv' : 'movie';
      const key = `${mediaType}:${tmdbId}`;

      const progress = Number(row.progress_seconds) || 0;
      const duration = Number(row.duration_seconds) || 0;
      let baseWeight = 1;
      if (isFinished(progress, duration)) {
        baseWeight = 3;
      } else if (duration > 0 && progress > duration * 0.25) {
        baseWeight = 2;
      }

      const lastWatchedMs = row.last_watched ? new Date(row.last_watched).getTime() : nowMs;
      const ageDays = Number.isFinite(lastWatchedMs)
        ? (nowMs - lastWatchedMs) / (1000 * 60 * 60 * 24)
        : 0;
      const recency = ageDays <= 14 ? 1.0 : ageDays <= 60 ? 0.7 : 0.4;
      const weighted = baseWeight * recency;

      const existing = historyCollapsed.get(key);
      if (!existing) {
        historyCollapsed.set(key, {
          tmdb_id: tmdbId,
          media_type: mediaType,
          title: String(row.title || ''),
          weight: weighted,
          latestMs: Number.isFinite(lastWatchedMs) ? lastWatchedMs : 0,
        });
      } else {
        if (weighted > existing.weight) {
          existing.weight = weighted;
        }
        if (!existing.title && row.title) {
          existing.title = String(row.title);
        }
      }
    }

    const combinedSeeds = new Map<
      string,
      { tmdb_id: number; media_type: 'movie' | 'tv'; title: string; weight: number; latestMs: number }
    >();
    for (const [key, entry] of historyCollapsed.entries()) {
      combinedSeeds.set(key, { ...entry });
    }

    const excludedKeys = new Set<string>();
    for (const row of allHistoryKeysResult.rows) {
      const tmdbId = Number(row.tmdb_id);
      if (!Number.isFinite(tmdbId)) continue;
      const mediaType: 'movie' | 'tv' = row.media_type === 'tv' ? 'tv' : 'movie';
      excludedKeys.add(`${mediaType}:${tmdbId}`);
    }

    for (const row of watchlistResult.rows) {
      const tmdbId = Number(row.tmdb_id);
      if (!Number.isFinite(tmdbId)) continue;
      const mediaType: 'movie' | 'tv' = row.media_type === 'tv' ? 'tv' : 'movie';
      const key = `${mediaType}:${tmdbId}`;
      excludedKeys.add(key);

      const addedMs = row.added_at ? new Date(row.added_at).getTime() : 0;
      const existing = combinedSeeds.get(key);
      if (existing) {
        existing.weight += 2.5;
        if (!existing.title && row.title) {
          existing.title = String(row.title);
        }
      } else {
        combinedSeeds.set(key, {
          tmdb_id: tmdbId,
          media_type: mediaType,
          title: String(row.title || ''),
          weight: 2.5,
          latestMs: Number.isFinite(addedMs) ? addedMs : 0,
        });
      }
    }

    const seeds = Array.from(combinedSeeds.values())
      .sort((a, b) => {
        if (b.weight !== a.weight) return b.weight - a.weight;
        return b.latestMs - a.latestMs;
      })
      .slice(0, 8)
      .map(({ tmdb_id, media_type, title, weight }) => ({ tmdb_id, media_type, title, weight }));

    const result = await tmdbService.getUserRecommendations(userId, seeds, excludedKeys);
    res.json(result);
  } catch (error: any) {
    console.error('❌ Failed to generate recommendations:', error.message);
    res.status(500).json({ error: 'Failed to fetch recommendations' });
  }
});

export default router;
