import { Router } from 'express';
import { db, nowIso, randomId, safeJson, rupeesToPaise, syncGameStock } from './db';
import { optionalAuth, requireAdmin } from './auth';
import { publicGame, rowToGame, GameRow, SEED_GAMES, seedDefaults, SeedGame } from './seed-games';
import { parsePage, pageMeta } from './pagination';
import type { Game, SystemRequirements, GameEdition, Genre } from '../src/types/game';

export const gamesRouter = Router();

const isAdmin = (req: { authUser?: { role?: string } }) => req.authUser?.role === 'admin';

const selectAll = () => db.prepare('SELECT * FROM games ORDER BY is_featured DESC, title ASC').all() as GameRow[];

/** Unpaginated read, for internal callers that genuinely need every row. */
export const listGames = (): Game[] => selectAll().map(rowToGame);

export const countGames = (): number =>
  (db.prepare('SELECT COUNT(*) AS c FROM games').get() as { c: number }).c;

/**
 * Real buyer-review aggregates for a set of games, in one query.
 *
 * Cards need a rating but must not fire a request per card, so the list route
 * resolves these in a single grouped scan.
 */
const reviewAggregates = db.prepare(
  `SELECT game_id, COUNT(*) AS count, COALESCE(AVG(rating), 0) AS average
     FROM reviews GROUP BY game_id`
);

export const reviewSummariesFor = (
  gameIds: string[]
): Record<string, { count: number; average: number }> => {
  const out: Record<string, { count: number; average: number }> = {};
  if (gameIds.length === 0) return out;
  for (const id of gameIds) out[id] = { count: 0, average: 0 };
  for (const row of reviewAggregates.all() as { game_id: string; count: number; average: number }[]) {
    if (out[row.game_id]) {
      out[row.game_id] = { count: row.count, average: Math.round(row.average * 10) / 10 };
    }
  }
  return out;
};

const insertGame = db.prepare(`
  INSERT INTO games (
    id, slug, title, publisher, developer, release_year, platform, genres_json,
    cover_image, banner_image, description, features_json, price_paise, discount_percent,
    is_premium, is_featured, is_flash_deal, flash_ends_hours, rating, rating_count, metacritic,
    stock, seller_json, editions_json, keys_json, download_url, download_size, download_note,
    min_specs_json, rec_specs_json, created_at, updated_at
  ) VALUES (
    @id, @slug, @title, @publisher, @developer, @release_year, @platform, @genres_json,
    @cover_image, @banner_image, @description, @features_json, @price_paise, @discount_percent,
    @is_premium, @is_featured, @is_flash_deal, @flash_ends_hours, @rating, @rating_count, @metacritic,
    @stock, @seller_json, @editions_json, @keys_json, @download_url, @download_size, @download_note,
    @min_specs_json, @rec_specs_json, @created_at, @updated_at
  )
`);

export const slugify = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export const createGame = (input: Partial<Game> & { id?: string }): Game => {
  const id = input.id || randomId('game');
  const ts = nowIso();
  const platform = String(input.platform || 'Steam');
  insertGame.run({
    id,
    slug: input.slug || slugify(input.title || id),
    title: input.title || 'Untitled Game',
    publisher: input.publisher || 'PixelVault Store',
    developer: input.developer || input.publisher || 'PixelVault Store',
    release_year: Number(input.releaseYear) || 2026,
    platform,
    genres_json: JSON.stringify(input.genres || ['Action RPG']),
    cover_image: input.coverImage || '',
    banner_image: input.bannerImage || input.coverImage || '',
    description: input.description || '',
    features_json: JSON.stringify(input.features || []),
    price_paise: rupeesToPaise(input.originalPrice || 0),
    discount_percent: Math.max(0, Math.min(95, Number(input.discountPercent) || 0)),
    is_premium: input.isPremiumTier ? 1 : 0,
    is_featured: input.isFeatured ? 1 : 0,
    is_flash_deal: input.isFlashDeal ? 1 : 0,
    flash_ends_hours: Number(input.flashEndsHours) || 24,
    // Scores come from the reviews table, never from the listing form.
    rating: 0,
    rating_count: 0,
    metacritic: 0,
    stock: Math.max(0, Math.min(1000, Math.floor(Number(input.stock) || 0))),
    seller_json: JSON.stringify(
      input.seller || { id: 'pixelvault', name: 'PixelVault Store', verified: true, rating: 'Not rated', salesCount: 0 }
    ),
    editions_json: JSON.stringify(input.editions || []),
    keys_json: JSON.stringify(input.availableKeys || []),
    download_url: input.downloadUrl || '',
    download_size: input.downloadSize || '',
    download_note: input.downloadNote || '',
    min_specs_json: JSON.stringify(input.systemSpecs?.minimum || seedDefaults.minSpecs),
    rec_specs_json: JSON.stringify(input.systemSpecs?.recommended || seedDefaults.recSpecs),
    created_at: ts,
    updated_at: ts
  });
  db.prepare('UPDATE games SET is_published = ?, price_pending = ?, store_url = ? WHERE id = ?').run(input.isPublished === true ? 1 : 0, input.pricePending ? 1 : 0, input.storeUrl || '', id);
  syncGameStock(id);
  return rowToGame(db.prepare('SELECT * FROM games WHERE id = ?').get(id) as GameRow);
};

/**
 * Applies a partial update in a single transaction.
 *
 * The previous version did `DELETE FROM games WHERE id = ?` and then re-INSERTed
 * the same primary key, because it reused `createGame` for the merge. That is
 * two statements with a gap, and a purchase landing inside that gap would delete
 * the row out from under itself. It also temporarily dropped the key pool.
 */
export const updateGame = (id: string, input: Partial<Game>): Game | null => {
  const existing = db.prepare('SELECT * FROM games WHERE id = ?').get(id) as GameRow | undefined;
  if (!existing) return null;

  const merged = { ...rowToGame(existing), ...input, id };

  /**
   * The key pool is only rewritten when the caller actually sent one.
   *
   * This distinction matters: the admin edit form sends the whole game, but
   * narrower callers (the Drive-link editor, for one) send a couple of fields.
   * Treating a missing `availableKeys` as "empty" silently wiped the pool on
   * every partial update, which is why restocking appeared to do nothing.
   */
  const keysProvided = Array.isArray(input.availableKeys);
  const nextKeys = keysProvided
    ? input.availableKeys!.map(k => String(k).trim()).filter(Boolean)
    : safeJson<string[]>(existing.keys_json, []);

  const apply = db.transaction(() => {
    db.prepare(
      `UPDATE games SET
         title = @title,
         publisher = @publisher,
         developer = @developer,
         release_year = @release_year,
         platform = @platform,
         genres_json = @genres_json,
         cover_image = @cover_image,
         banner_image = @banner_image,
         description = @description,
         features_json = @features_json,
         price_paise = @price_paise,
         discount_percent = @discount_percent,
         is_premium = @is_premium,
         is_featured = @is_featured,
         is_flash_deal = @is_flash_deal,
         is_published = @is_published,
         price_pending = @price_pending,
         store_url = @store_url,
         flash_ends_hours = @flash_ends_hours,
         metacritic = @metacritic,
         rating = @rating,
         rating_count = @rating_count,
         keys_json = @keys_json,
         stock = @stock,
         seller_json = @seller_json,
         editions_json = @editions_json,
         download_url = @download_url,
         download_size = @download_size,
         download_note = @download_note,
         min_specs_json = @min_specs_json,
         rec_specs_json = @rec_specs_json,
         updated_at = @updated_at
       WHERE id = @id`
    ).run({
      id,
      title: merged.title,
      publisher: merged.publisher,
      developer: merged.developer,
      release_year: Number(merged.releaseYear) || 2026,
      platform: String(merged.platform),
      genres_json: JSON.stringify(merged.genres || []),
      cover_image: merged.coverImage || '',
      banner_image: merged.bannerImage || merged.coverImage || '',
      description: merged.description || '',
      features_json: JSON.stringify(merged.features || []),
      price_paise: rupeesToPaise(merged.originalPrice),
      discount_percent: Math.max(0, Math.min(95, Number(merged.discountPercent) || 0)),
      is_premium: merged.isPremiumTier ? 1 : 0,
      is_featured: merged.isFeatured ? 1 : 0,
      is_flash_deal: merged.isFlashDeal ? 1 : 0,
      is_published: merged.isPublished === false ? 0 : 1,
      price_pending: merged.pricePending ? 1 : 0,
      store_url: merged.storeUrl || '',
      flash_ends_hours: Number(merged.flashEndsHours) || 24,
      metacritic: 0,
      // Buyer ratings are aggregated from the reviews table and are never
      // written from the listing form.
      rating: 0,
      rating_count: 0,
      keys_json: JSON.stringify(nextKeys),
      // Key stock is clamped to its actual pool; link-only listings use a
      // finite virtual quantity capped at 1,000 units.
      stock: Math.max(0, Math.min(1000, Math.floor(Number(merged.stock) || 0))),
      seller_json: JSON.stringify(merged.seller || { id: 'pixelvault', name: 'PixelVault Store' }),
      editions_json: JSON.stringify(merged.editions || []),
      download_url: merged.downloadUrl || '',
      download_size: merged.downloadSize || '',
      download_note: merged.downloadNote || '',
      min_specs_json: JSON.stringify(merged.systemSpecs?.minimum || seedDefaults.minSpecs),
      rec_specs_json: JSON.stringify(merged.systemSpecs?.recommended || seedDefaults.recSpecs),
      updated_at: nowIso()
    });

    // An edit can hand the admin new keys, so re-sync the pool inside the tx.
    syncGameStock(id);
  });
  apply();

  return rowToGame(db.prepare('SELECT * FROM games WHERE id = ?').get(id) as GameRow);
};

export const seedCatalogIfEmpty = () => {
  const count = db.prepare('SELECT COUNT(*) AS c FROM games').get() as { c: number };
  if (count.c > 0) return;

  const tx = db.transaction(() => {
    for (const g of SEED_GAMES) {
      createGameFromSeed(g);
    }
  });
  tx();
  console.log(`[catalog] Seeded ${SEED_GAMES.length} demo games`);
};

/**
 * Adds any seed titles that are missing, matched on slug.
 *
 * `seedCatalogIfEmpty` only ever runs against an empty database, so simply
 * extending SEED_GAMES does nothing for an existing store. This tops the
 * catalogue up instead, and is safe to call on every boot: a title the admin has
 * renamed, re-priced or deleted is left alone, because the slug is derived from
 * the original seed title.
 */
export const seedMissingGames = (): number => {
  const existingRows = db.prepare('SELECT * FROM games').all() as GameRow[];
  const existing = new Map(existingRows.map(row => [row.slug, row]));

  const missing = SEED_GAMES.filter(g => !existing.has(slugify(g.title)));
  const safeToRefresh = SEED_GAMES.filter(g => {
    const row = existing.get(slugify(g.title));
    if (!row) return false;
    const keys = safeJson<string[]>(row.keys_json, []);
    const hasOrders = !!db.prepare('SELECT 1 FROM order_items WHERE game_id = ? LIMIT 1').get(row.id);
    return !hasOrders && keys.length === 0 && (!!row.price_pending || row.price_paise === 0);
  });
  const unverifiedNoStock = existingRows.filter(row => {
    if (!row.is_published || !row.price_pending || row.stock > 0) return false;
    return safeJson<string[]>(row.keys_json, []).length === 0;
  });
  if (missing.length === 0 && safeToRefresh.length === 0 && unverifiedNoStock.length === 0) return 0;

  const tx = db.transaction(() => {
    for (const g of missing) createGameFromSeed(g);
    for (const g of safeToRefresh) {
      const row = existing.get(slugify(g.title))!;
      updateGame(row.id, {
        title: g.title,
        publisher: g.publisher,
        developer: g.developer,
        releaseYear: g.releaseYear || 'Details pending',
        platform: g.platform as Game['platform'],
        genres: g.genres,
        originalPrice: g.price,
        discountPercent: g.discountPercent,
        isPremiumTier: false,
        isFeatured: false,
        isFlashDeal: false,
        stock: 0,
        description: g.description,
        features: g.features,
        editions: [{ id: 'std', name: 'Standard Edition (Steam)', badge: 'Standard', priceDelta: 0, features: ['Base game license'] }],
        systemSpecs: g.systemSpecs!,
        availableKeys: [],
        seller: { id: 'pixelvault', name: 'PixelVault Store', verified: false, rating: 'Not rated', salesCount: 0 },
        isPublished: true,
        pricePending: false,
        storeUrl: g.storeUrl,
        downloadUrl: '',
        downloadSize: '',
        downloadNote: ''
      });
    }
    for (const row of unverifiedNoStock) {
      db.prepare('UPDATE games SET is_published = 0, updated_at = ? WHERE id = ?').run(nowIso(), row.id);
    }
  });
  tx();

  console.log(`[catalog] Added ${missing.length}, refreshed ${safeToRefresh.length}, and hid ${unverifiedNoStock.length} unverified title(s)`);
  return missing.length + safeToRefresh.length + unverifiedNoStock.length;
};

const createGameFromSeed = (g: SeedGame) => {
  const id = randomId('game');
  const ts = nowIso();
  insertGame.run({
    id,
    slug: slugify(g.title),
    title: g.title,
    publisher: g.publisher,
    developer: g.developer,
    release_year: g.releaseYear || null,
    platform: g.platform,
    genres_json: JSON.stringify(g.genres),
    cover_image: g.cover,
    banner_image: g.banner || g.cover,
    description: g.description,
    features_json: JSON.stringify(g.features),
    price_paise: rupeesToPaise(g.price),
    discount_percent: g.discountPercent,
    is_premium: g.isPremium ? 1 : 0,
    is_featured: g.isFeatured ? 1 : 0,
    is_flash_deal: g.isFlashDeal ? 1 : 0,
    flash_ends_hours: g.flashEndsHours || 24,
    // No fabricated rating. Seed titles start with zero reviews so the
    // storefront only ever advertises scores that real buyers produced.
    rating: 0,
    rating_count: 0,
    metacritic: 0,
    stock: g.stock,
    seller_json: JSON.stringify({ id: 'pixelvault', name: 'PixelVault Store', verified: false, rating: 'Not rated', salesCount: 0 }),
    editions_json: JSON.stringify(g.pricePending
      ? [{ id: 'std', name: 'Product details pending', badge: 'Coming soon', priceDelta: 0, features: [] }]
      : [{ id: 'std', name: 'Standard Edition (Steam)', badge: 'Standard', priceDelta: 0, features: ['Base game license'] }]),
    keys_json: JSON.stringify(g.keys),
    download_url: g.downloadUrl,
    download_size: g.downloadSize,
    download_note: g.downloadUrl ? 'Download details will be confirmed with the listing.' : '',
    min_specs_json: JSON.stringify(g.systemSpecs?.minimum || (g.pricePending ? {} : seedDefaults.minSpecs)),
    rec_specs_json: JSON.stringify(g.systemSpecs?.recommended || (g.pricePending ? {} : seedDefaults.recSpecs)),
    created_at: ts,
    updated_at: ts
  });
  // Seed content is demo material until a store operator verifies the listing.
  db.prepare('UPDATE games SET is_published = ?, price_pending = ?, store_url = ? WHERE id = ?').run(g.isPublished ? 1 : 0, g.pricePending ? 1 : 0, g.storeUrl || '', id);
  syncGameStock(id);
};

/* ---------------------------------- routes --------------------------------- */

gamesRouter.get('/', optionalAuth, (req, res) => {
  const admin = isAdmin(req);
  const page = parsePage(req.query as Record<string, unknown>, { defaultLimit: 24 });
  const total = admin ? countGames() : (db.prepare('SELECT COUNT(*) AS c FROM games WHERE is_published = 1').get() as { c: number }).c;

  // A slice of the table, not the whole table: the catalogue previously sent
  // every game on every request.
  const rows = db
    .prepare(`SELECT * FROM games ${admin ? '' : 'WHERE is_published = 1'} ORDER BY is_featured DESC, title ASC LIMIT ? OFFSET ?`)
    .all(page.limit, page.offset) as GameRow[];

  const summaries = reviewSummariesFor(rows.map(r => r.id));

  res.json({
    games: rows.map(r => ({
      ...publicGame(rowToGame(r), admin),
      reviewSummary: summaries[r.id] || { count: 0, average: 0 }
    })),
    page: pageMeta(page, total)
  });
});

gamesRouter.get('/:id', optionalAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM games WHERE id = ? OR slug = ?').get(req.params.id, req.params.id) as
    | GameRow
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }
  if (!isAdmin(req) && !row.is_published) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }
  res.json({
    game: {
      ...publicGame(rowToGame(row), isAdmin(req)),
      reviewSummary: reviewSummariesFor([row.id])[row.id] || { count: 0, average: 0 }
    }
  });
});

gamesRouter.post('/', requireAdmin, (req, res) => {
  const body = req.body || {};
  if (!body.title) {
    res.status(400).json({ error: 'A game title is required.' });
    return;
  }
  const game = createGame({
    ...body,
    genres: body.genres as Genre[],
    editions: body.editions as GameEdition[],
    systemSpecs: body.systemSpecs as { minimum: SystemRequirements; recommended: SystemRequirements },
    availableKeys: Array.isArray(body.keys)
      ? body.keys
      : typeof body.keys === 'string'
        ? body.keys.split(/[\n,]+/).map((k: string) => k.trim()).filter(Boolean)
        : []
  });
  res.status(201).json({ game });
});

gamesRouter.put('/:id', requireAdmin, (req, res) => {
  const body = req.body || {};
  if (typeof body.keys === 'string') {
    body.availableKeys = body.keys.split(/[\n,]+/).map((k: string) => k.trim()).filter(Boolean);
    delete body.keys;
  }
  const game = updateGame(req.params.id, body as Partial<Game>);
  if (!game) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }
  res.json({ game });
});

gamesRouter.delete('/:id', requireAdmin, (req, res) => {
  const info = db.prepare('DELETE FROM games WHERE id = ?').run(req.params.id);
  if (info.changes === 0) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }
  res.json({ ok: true });
});

/** Add / remove license keys without rewriting the whole game. */
/**
 * Restock a game.
 *
 * `syncGameStock` is a ceiling, not a floor: it clamps stock *down* to the key
 * pool so the storefront can never promise a key that does not exist. On its own
 * that meant adding keys changed nothing, because stock could only ever fall,
 * which is why restocking appeared broken. Adding keys therefore raises stock
 * explicitly, and the clamp still guards the result.
 */
gamesRouter.post('/:id/keys', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id) as GameRow | undefined;
  if (!row) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }

  // Accept an array, or a pasted blob of keys separated by newlines/commas.
  const raw: unknown[] = Array.isArray(req.body?.keys)
    ? req.body.keys
    : typeof req.body?.keys === 'string'
      ? String(req.body.keys).split(/[\n,]+/)
      : [];
  const incoming = raw.map(k => String(k).trim()).filter(Boolean);

  if (incoming.length === 0) {
    res.status(400).json({ error: 'Paste at least one license key.' });
    return;
  }

  const replace = req.body?.mode === 'replace';
  const current = safeJson<string[]>(row.keys_json, []);

  // Silently duplicating a key would let one licence be sold twice, so reject.
  if (!replace) {
    const duplicates = incoming.filter(k => current.includes(k));
    if (duplicates.length > 0) {
      res.status(409).json({
        error: `Already in the pool: ${duplicates.slice(0, 3).join(', ')}${
          duplicates.length > 3 ? ` (+${duplicates.length - 3} more)` : ''
        }`
      });
      return;
    }
  }

  const merged = replace ? incoming : [...incoming, ...current];
  const added = merged.length - current.length;

  db.prepare('UPDATE games SET keys_json = ?, stock = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(merged),
    // Without a shared download link, each key is one sellable unit.
    row.download_url ? Math.max(row.stock, merged.length) : merged.length,
    nowIso(),
    row.id
  );
  const stock = syncGameStock(row.id);

  res.json({
    ok: true,
    added,
    total: merged.length,
    keys: merged,
    stock,
    game: rowToGame(db.prepare('SELECT * FROM games WHERE id = ?').get(row.id) as GameRow)
  });
});

/**
 * Withdraw keys from the pool.
 *
 * Needed when the store discovers a key is already sold or revoked. The removed
 * keys come back in the response so they can be re-added if it was a mistake.
 */
gamesRouter.delete('/:id/keys', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id) as GameRow | undefined;
  if (!row) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }
  const remove = (Array.isArray(req.body?.keys) ? req.body.keys : []).map((k: unknown) =>
    String(k).trim()
  );
  if (remove.length === 0) {
    res.status(400).json({ error: 'No keys specified.' });
    return;
  }

  const current = safeJson<string[]>(row.keys_json, []);
  const removed = current.filter(k => remove.includes(k));
  if (removed.length === 0) {
    res.status(404).json({ error: 'None of those keys are in the pool.' });
    return;
  }

  const remaining = current.filter(k => !remove.includes(k));
  db.prepare('UPDATE games SET keys_json = ?, stock = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(remaining),
    row.download_url ? row.stock : remaining.length,
    nowIso(),
    row.id
  );
  const stock = syncGameStock(row.id);

  res.json({
    ok: true,
    removed,
    total: remaining.length,
    stock,
    game: rowToGame(db.prepare('SELECT * FROM games WHERE id = ?').get(row.id) as GameRow)
  });
});
