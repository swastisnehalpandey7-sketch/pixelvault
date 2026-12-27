/**
 * Buyer reviews and ratings.
 *
 * Only someone who actually paid for a title can review it, and that check is
 * re-run on every read so a refund immediately strips the "verified buyer"
 * claim. One review per user per game: posting again edits the existing review
 * rather than stacking duplicates.
 */

import { Router } from 'express';
import { db, nowIso, randomId } from './db';
import { requireAuth, requireAdmin, optionalAuth } from './auth';
import { badgesFor, hasPurchasedGame, type BadgeTier } from './loyalty';
import { parsePage, pageMeta } from './pagination';
import * as limit from './rate-limit';
import type { GameRow } from './seed-games';

export const reviewsRouter = Router();

export interface ReviewRow {
  id: string;
  game_id: string;
  user_id: string;
  rating: number;
  title: string;
  body: string;
  created_at: string;
  updated_at: string;
}

interface ReviewDto {
  id: string;
  gameId: string;
  rating: number;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  edited: boolean;
  verifiedPurchase: boolean;
  helpfulCount: number;
  viewerVotedHelpful: boolean;
  isOwn: boolean;
  reviewer: {
    id: string;
    name: string;
    avatar: string;
    isPremium: boolean;
    badges: {
      id: string;
      name: string;
      icon: string;
      tier: BadgeTier;
    }[];
  };
}

const selectReview = db.prepare('SELECT * FROM reviews WHERE user_id = ? AND game_id = ?');
const insertReview = db.prepare(`
  INSERT INTO reviews (id, game_id, user_id, rating, title, body, created_at, updated_at)
  VALUES (@id, @game_id, @user_id, @rating, @title, @body, @created_at, @updated_at)
`);
const updateReview = db.prepare(
  'UPDATE reviews SET rating = ?, title = ?, body = ?, updated_at = ? WHERE id = ?'
);

/** Aggregate rating for a game, straight from the reviews table. */
const summaryFor = (gameId: string) => {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(AVG(rating), 0) AS average FROM reviews WHERE game_id = ?`
    )
    .get(gameId) as { count: number; average: number };
  return { count: row.count, average: Math.round(row.average * 10) / 10 };
};

const toDto = (
  row: ReviewRow,
  reviewer: { id: string; name: string; avatar: string; is_premium: number },
  helpfulCount: number,
  viewerId: string | undefined,
  viewerVoted = false
): ReviewDto => ({
  id: row.id,
  gameId: row.game_id,
  rating: row.rating,
  title: row.title,
  body: row.body,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  edited: row.updated_at !== row.created_at,
  // Recomputed live: a refunded order removes the verified-buyer claim.
  verifiedPurchase: hasPurchasedGame(row.user_id, row.game_id),
  helpfulCount,
  viewerVotedHelpful: viewerVoted,
  isOwn: viewerId === row.user_id,
  reviewer: {
    id: reviewer.id,
    name: reviewer.name,
    avatar: reviewer.avatar || '',
    isPremium: !!reviewer.is_premium,
    // Only the earned ones, so a review header does not turn into a wall of
    // locked grey chips.
    badges: badgesFor(row.user_id).map(b => ({
      id: b.id,
      name: b.name,
      icon: b.icon,
      tier: b.tier
    }))
  }
});

/* -------------------------------- moderation ------------------------------- */

/**
 * Admin review moderation.
 *
 * Buyers can be abusive, and unlike a real storefront there is no human
 * pre-screening, so the store owner needs a way to see every review and remove
 * one that is spam, defamatory, or leaks a key. Deleting the row also drops its
 * helpful votes by cascade and recomputes nothing, because ratings are computed
 * from the table.
 */
reviewsRouter.get('/reviews/moderation', requireAdmin, (req, res) => {
  const page = parsePage(req.query as Record<string, unknown>, { defaultLimit: 25, maxLimit: 100 });
  const total = (db.prepare('SELECT COUNT(*) AS c FROM reviews').get() as { c: number }).c;

  const rows = db
    .prepare(
      `SELECT r.*, u.name AS reviewer_name, g.title AS game_title,
              (SELECT COUNT(*) FROM review_votes v WHERE v.review_id = r.id) AS helpful_count
         FROM reviews r
         JOIN users u ON u.id = r.user_id
         LEFT JOIN games g ON g.id = r.game_id
        ORDER BY r.created_at DESC
        LIMIT ? OFFSET ?`
    )
    .all(page.limit, page.offset) as (ReviewRow & {
    reviewer_name: string;
    game_title: string | null;
    helpful_count: number;
  })[];

  res.json({
    reviews: rows.map(r => ({
      id: r.id,
      rating: r.rating,
      title: r.title,
      body: r.body,
      createdAt: r.created_at,
      helpfulCount: r.helpful_count,
      // A refunded buyer is no longer "verified", which is worth flagging.
      verifiedPurchase: hasPurchasedGame(r.user_id, r.game_id),
      reviewer: { id: r.user_id, name: r.reviewer_name },
      game: { id: r.game_id, title: r.game_title || '(removed)' }
    })),
    page: pageMeta(page, total)
  });
});

reviewsRouter.delete('/reviews/:id', requireAdmin, (req, res) => {
  const id = String(req.params.id || '');
  const row = db.prepare('SELECT id, user_id, game_id FROM reviews WHERE id = ?').get(id) as
    | { id: string; user_id: string; game_id: string }
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Review not found.' });
    return;
  }

  // review_votes cascade with the review.
  db.prepare('DELETE FROM reviews WHERE id = ?').run(id);
  console.log(`[reviews] admin removed review ${id} from user ${row.user_id}`);

  res.json({ ok: true, summary: summaryFor(row.game_id) });
});

/* ---------------------------------- routes --------------------------------- */

/** All reviews for a game, newest first, with the live rating summary. */
reviewsRouter.get('/games/:gameId/reviews', optionalAuth, (req, res) => {
  const gameId = String(req.params.gameId || '');
  const game = db.prepare('SELECT id FROM games WHERE id = ? OR slug = ?').get(gameId, gameId) as
    | { id: string }
    | undefined;
  if (!game) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }

  const viewerId = req.authUser?.id;
  const page = parsePage(req.query as Record<string, unknown>, { defaultLimit: 10, maxLimit: 50 });
  const total = (
    db.prepare('SELECT COUNT(*) AS c FROM reviews WHERE game_id = ?').get(game.id) as { c: number }
  ).c;

  // Helpful votes are counted in the same query so the list is one round trip
  // rather than three per review.
  const rows = db
    .prepare(
      `SELECT r.*,
              (SELECT COUNT(*) FROM review_votes v WHERE v.review_id = r.id) AS helpful_count
         FROM reviews r
        WHERE r.game_id = ?
        ORDER BY helpful_count DESC, r.created_at DESC
        LIMIT ? OFFSET ?`
    )
    .all(game.id, page.limit, page.offset) as (ReviewRow & { helpful_count: number })[];

  const viewerVotes = viewerId
    ? new Set(
        (
          db
            .prepare(
              `SELECT v.review_id FROM review_votes v
                 JOIN reviews r ON r.id = v.review_id
                WHERE r.game_id = ? AND v.user_id = ?`
            )
            .all(game.id, viewerId) as { review_id: string }[]
        ).map(r => r.review_id)
      )
    : new Set<string>();

  const reviews = rows.map(row => {
    const reviewer = db
      .prepare('SELECT id, name, avatar, is_premium FROM users WHERE id = ?')
      .get(row.user_id) as { id: string; name: string; avatar: string; is_premium: number };
    const helpful = db
      .prepare('SELECT COUNT(*) AS c FROM review_votes WHERE review_id = ?')
      .get(row.id) as { c: number };
    return toDto(row, reviewer, helpful.c, viewerId, false);
  });

  res.json({ reviews, summary: summaryFor(game.id) });
});

/** Create or update the caller's own review. Requires a paid order. */
reviewsRouter.post('/games/:gameId/reviews', requireAuth, (req, res) => {
  const userId = req.authUser!.id;

  // A buyer can only hold one review per title, but the row is upserted, so
  // without this a script could hammer the endpoint indefinitely.
  const postLimit = limit.guard(req, { key: 'review-post', limit: 10, windowMs: 60 * 60_000, userId });
  if (postLimit.limited) {
    res
      .status(429)
      .set('Retry-After', String(postLimit.retryAfterSeconds))
      .json({ error: 'You have posted a lot of reviews recently. Try again later.' });
    return;
  }
  const game = db.prepare('SELECT id, title FROM games WHERE id = ? OR slug = ?').get(
    req.params.gameId,
    req.params.gameId
  ) as { id: string; title: string } | undefined;

  if (!game) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }
  if (!hasPurchasedGame(userId, game.id)) {
    res.status(403).json({
      error: 'Only verified buyers who purchased this game can leave a review.'
    });
    return;
  }

  const rating = Math.round(Number(req.body?.rating));
  if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
    res.status(400).json({ error: 'Pick a star rating between 1 and 5.' });
    return;
  }

  const title = String(req.body?.title || '').trim().slice(0, 90);
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!title && !body) {
    res.status(400).json({ error: 'Add a short summary or a few words about the game.' });
    return;
  }

  const ts = nowIso();
  const existing = selectReview.get(userId, game.id) as ReviewRow | undefined;

  // Upsert in a transaction so two rapid submissions cannot both insert and
  // trip the unique index.
  const write = db.transaction(() => {
    if (existing) {
      updateReview.run(rating, title, body, ts, existing.id);
      return existing.id;
    }
    const id = randomId('rev');
    insertReview.run({
      id,
      game_id: game.id,
      user_id: userId,
      rating,
      title,
      body,
      created_at: ts,
      updated_at: ts
    });
    return id;
  });

  const id = write();
  const row = db.prepare('SELECT * FROM reviews WHERE id = ?').get(id) as ReviewRow;
  const reviewer = db
    .prepare('SELECT id, name, avatar, is_premium FROM users WHERE id = ?')
    .get(userId) as { id: string; name: string; avatar: string; is_premium: number };

  res.status(201).json({
    review: toDto(row, reviewer, 0, userId),
    summary: summaryFor(game.id)
  });
});

/** Delete the caller's own review. */
reviewsRouter.delete('/games/:gameId/reviews', requireAuth, (req, res) => {
  const userId = req.authUser!.id;
  const game = db.prepare('SELECT id FROM games WHERE id = ? OR slug = ?').get(
    req.params.gameId,
    req.params.gameId
  ) as { id: string } | undefined;
  if (!game) {
    res.status(404).json({ error: 'Game not found.' });
    return;
  }
  const existing = selectReview.get(userId, game.id) as ReviewRow | undefined;
  if (!existing) {
    res.status(404).json({ error: 'You have not reviewed this game.' });
    return;
  }
  // review_votes cascades with the review.
  db.prepare('DELETE FROM reviews WHERE id = ?').run(existing.id);
  res.json({ ok: true, summary: summaryFor(game.id) });
});

/** Toggle a "helpful" vote on someone else's review. */
reviewsRouter.post('/reviews/:id/helpful', requireAuth, (req, res) => {
  const reviewId = String(req.params.id || '');
  const userId = req.authUser!.id;

  // Voting is a pure toggle, so every call counts.
  const voteLimit = limit.guardEveryCall(req, { key: 'review-vote', limit: 60, windowMs: 60 * 60_000, userId });
  if (voteLimit.limited) {
    res
      .status(429)
      .set('Retry-After', String(voteLimit.retryAfterSeconds))
      .json({ error: 'Too many votes from this account. Try again later.' });
    return;
  }
  const review = db.prepare('SELECT id, user_id FROM reviews WHERE id = ?').get(reviewId) as
    | { id: string; user_id: string }
    | undefined;
  if (!review) {
    res.status(404).json({ error: 'Review not found.' });
    return;
  }
  if (review.user_id === userId) {
    res.status(400).json({ error: 'You cannot vote your own review as helpful.' });
    return;
  }

  const already = db
    .prepare('SELECT 1 FROM review_votes WHERE review_id = ? AND user_id = ?')
    .get(reviewId, userId);

  if (already) {
    db.prepare('DELETE FROM review_votes WHERE review_id = ? AND user_id = ?').run(reviewId, userId);
  } else {
    db.prepare('INSERT INTO review_votes (review_id, user_id, created_at) VALUES (?, ?, ?)').run(
      reviewId,
      userId,
      nowIso()
    );
  }

  const count = db
    .prepare('SELECT COUNT(*) AS c FROM review_votes WHERE review_id = ?')
    .get(reviewId) as { c: number };
  res.json({ helpfulCount: count.c, viewerVotedHelpful: !already });
});
