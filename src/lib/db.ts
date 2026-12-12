import pg from 'pg';
const { Pool } = pg;
import dotenv from 'dotenv';

dotenv.config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

export const query = (text: string, params?: any[]) => pool.query(text, params);

export async function ensureDatabaseTables(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.error('❌ Database unreachable: DATABASE_URL is not configured. Watchlist and Continue Watching require PostgreSQL.');
    return;
  }

  try {
    await query(`
      CREATE TABLE IF NOT EXISTS watchlist (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        tmdb_id TEXT NOT NULL,
        media_type TEXT NOT NULL,
        title TEXT NOT NULL,
        poster_path TEXT,
        added_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, tmdb_id)
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS watch_history (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        tmdb_id TEXT NOT NULL,
        media_type TEXT NOT NULL,
        title TEXT NOT NULL,
        poster_path TEXT,
        backdrop_path TEXT,
        season INTEGER DEFAULT 0,
        episode INTEGER DEFAULT 0,
        progress_seconds INTEGER DEFAULT 0,
        duration_seconds INTEGER DEFAULT 0,
        last_watched TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, tmdb_id, season, episode)
      );
    `);

    console.log('✅ Database connection successful and tables ready');
  } catch (error: any) {
    console.error('❌ Database could not be reached during startup table initialization:', error?.message || error);
  }
}

export default pool;
