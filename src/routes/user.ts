import { Router } from 'express';
import { query } from '../lib/db';
import { requireAuth } from '../middleware/auth.middleware';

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

export default router;
