/**
 * Exports the published catalogue to public/catalog.json.
 *
 * The Vercel deployment is frontend-only, so the SPA needs a static copy of the
 * catalogue to render when /api is unreachable. This writes the exact shape the
 * GET /api/games route returns (public fields, review aggregates, same order).
 *
 * Usage: npm run export:catalog   (run from the project root, with the DB present)
 */
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../server/db';
import { publicGame, rowToGame, type GameRow } from '../server/seed-games';

const rows = db
  .prepare('SELECT * FROM games WHERE is_published = 1 ORDER BY is_featured DESC, title ASC')
  .all() as GameRow[];

const aggregates = db
  .prepare('SELECT game_id, COUNT(*) AS count, COALESCE(AVG(rating), 0) AS average FROM reviews GROUP BY game_id')
  .all() as { game_id: string; count: number; average: number }[];

const summaries = new Map(aggregates.map(a => [a.game_id, a]));

const games = rows.map(row => {
  const agg = summaries.get(row.id);
  return {
    ...publicGame(rowToGame(row), false),
    reviewSummary: agg
      ? { count: agg.count, average: Math.round(agg.average * 10) / 10 }
      : { count: 0, average: 0 }
  };
});

const outPath = path.join(process.cwd(), 'public', 'catalog.json');
fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), games }, null, 0));

console.log(`Wrote ${games.length} published games to ${outPath}`);
