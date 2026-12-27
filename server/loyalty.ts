/**
 * Loyalty badge engine.
 *
 * Badges are *derived* from purchase history and review activity rather than
 * stored, so they can never drift out of sync with reality: refund an order or
 * delete a review and the badges recompute on the next read. Each badge also
 * reports progress toward its threshold so the UI can show what is still locked.
 */

import { db } from './db';

export type BadgeTier = 'bronze' | 'silver' | 'gold' | 'platinum' | 'pixel';

export interface BadgeDefinition {
  id: string;
  name: string;
  description: string;
  icon: string;
  tier: BadgeTier;
  /** Grouping used to lay the badge wall out in sections. */
  group: 'collector' | 'critic' | 'spender' | 'streak';
  /** How far along this account is toward earning it. */
  progress: number;
  target: number;
  earned: boolean;
  earnedAt: string | null;
}

export interface LoyaltyProfile {
  tier: BadgeTier;
  tierName: string;
  /** Progress through the current tier, 0..1, toward the next one. */
  tierProgress: number;
  nextTierName: string | null;
  purchases: number;
  reviews: number;
  helpfulVotes: number;
  totalSpentPaise: number;
  distinctGames: number;
  badges: BadgeDefinition[];
}

export interface LoyaltyStats {
  purchases: number;
  reviews: number;
  helpfulVotes: number;
  totalSpentPaise: number;
  distinctGames: number;
}

/* ------------------------------ the badge ladder --------------------------- */

interface BadgeRule {
  id: string;
  name: string;
  description: string;
  icon: string;
  tier: BadgeTier;
  group: BadgeDefinition['group'];
  /** Progress in the 0..1 range for the given stats. */
  progress: (stats: LoyaltyStats) => { value: number; target: number };
}

/** Ordered from easiest to hardest so the wall reads as a progression. */
const BADGE_RULES: BadgeRule[] = [
  {
    id: 'first_key',
    name: 'First Key',
    description: 'Unlocked your very first PixelVault license key.',
    icon: 'KeyRound',
    tier: 'bronze',
    group: 'collector',
    progress: s => ({ value: Math.min(s.purchases, 1), target: 1 })
  },
  {
    id: 'collector_3',
    name: 'Triple Threat',
    description: 'Collected 3 or more different games.',
    icon: 'Library',
    tier: 'bronze',
    group: 'collector',
    progress: s => ({ value: Math.min(s.distinctGames, 3), target: 3 })
  },
  {
    id: 'collector_5',
    name: 'Vault Builder',
    description: 'Owns keys for 5 or more different games.',
    icon: 'Boxes',
    tier: 'silver',
    group: 'collector',
    progress: s => ({ value: Math.min(s.distinctGames, 5), target: 5 })
  },
  {
    id: 'collector_10',
    name: 'Pixel Collector',
    description: 'Owns keys for 10 or more different games.',
    icon: 'Crown',
    tier: 'gold',
    group: 'collector',
    progress: s => ({ value: Math.min(s.distinctGames, 10), target: 10 })
  },
  {
    id: 'collector_25',
    name: 'Legendary Archive',
    description: 'A 25 game library. The ultimate collector status.',
    icon: 'Trophy',
    tier: 'pixel',
    group: 'collector',
    progress: s => ({ value: Math.min(s.distinctGames, 25), target: 25 })
  },
  {
    id: 'first_review',
    name: 'Break Ice',
    description: 'Wrote your first verified-buyer review.',
    icon: 'MessageSquareQuote',
    tier: 'bronze',
    group: 'critic',
    progress: s => ({ value: Math.min(s.reviews, 1), target: 1 })
  },
  {
    id: 'critic_5',
    name: 'Voice of the Vault',
    description: 'Reviewed 5 or more games you own.',
    icon: 'Star',
    tier: 'silver',
    group: 'critic',
    progress: s => ({ value: Math.min(s.reviews, 5), target: 5 })
  },
  {
    id: 'critic_15',
    name: 'Respected Reviewer',
    description: 'Reviewed 15 or more games. The crowd listens.',
    icon: 'BadgeCheck',
    tier: 'gold',
    group: 'critic',
    progress: s => ({ value: Math.min(s.reviews, 15), target: 15 })
  },
  {
    id: 'helpful_25',
    name: 'Community Anchor',
    description: '25 of your reviews were marked helpful by other buyers.',
    icon: 'ThumbsUp',
    tier: 'gold',
    group: 'critic',
    progress: s => ({ value: Math.min(s.helpfulVotes, 25), target: 25 })
  },
  {
    id: 'spender_1k',
    name: 'Four Figure Club',
    description: 'Spent ₹1,000 or more across the store.',
    icon: 'Wallet',
    tier: 'silver',
    group: 'spender',
    progress: s => ({ value: Math.min(Math.floor(s.totalSpentPaise / 100), 1000), target: 1000 })
  },
  {
    id: 'spender_5k',
    name: 'High Roller',
    description: 'Spent ₹5,000 or more across the store.',
    icon: 'Gem',
    tier: 'gold',
    group: 'spender',
    progress: s => ({ value: Math.min(Math.floor(s.totalSpentPaise / 100), 5000), target: 5000 })
  },
  {
    id: 'loyal_streak',
    name: 'Repeat Customer',
    description: 'Placed 5 or more separate orders.',
    icon: 'Repeat',
    tier: 'silver',
    group: 'streak',
    progress: s => ({ value: Math.min(s.purchases, 5), target: 5 })
  }
];

export const BADGE_TIER_META: Record<BadgeTier, { label: string; ring: string; text: string; bg: string }> = {
  bronze: {
    label: 'Bronze',
    ring: 'border-amber-700/60',
    text: 'text-amber-500',
    bg: 'bg-amber-500/10'
  },
  silver: {
    label: 'Silver',
    ring: 'border-neutral-400/50',
    text: 'text-neutral-300',
    bg: 'bg-neutral-400/10'
  },
  gold: {
    label: 'Gold',
    ring: 'border-amber-400/60',
    text: 'text-amber-300',
    bg: 'bg-amber-400/10'
  },
  platinum: {
    label: 'Platinum',
    ring: 'border-cyan-300/50',
    text: 'text-cyan-200',
    bg: 'bg-cyan-300/10'
  },
  pixel: {
    label: 'Pixel',
    ring: 'border-violet-400/60',
    text: 'text-violet-300',
    bg: 'bg-violet-400/10'
  }
};

/** Tier progression, driven by the number of earned badges. */
const TIER_LADDER: { tier: BadgeTier; name: string; needed: number }[] = [
  { tier: 'bronze', name: 'Bronze Member', needed: 0 },
  { tier: 'silver', name: 'Silver Member', needed: 2 },
  { tier: 'gold', name: 'Gold Member', needed: 4 },
  { tier: 'platinum', name: 'Platinum Member', needed: 7 },
  { tier: 'pixel', name: 'Pixel Elite', needed: 10 }
];

/* --------------------------------- queries --------------------------------- */

const statsFor = db.prepare(`
  SELECT
    (SELECT COUNT(*) FROM orders WHERE user_id = ? AND status = 'paid') AS purchases,
    (SELECT COALESCE(SUM(amount_paise), 0) FROM orders WHERE user_id = ? AND status = 'paid') AS total_spent,
    (SELECT COUNT(DISTINCT oi.game_id)
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
      WHERE o.user_id = ? AND o.status = 'paid') AS distinct_games,
    (SELECT COUNT(*) FROM reviews WHERE user_id = ?) AS reviews
`);

const helpfulVotesFor = db.prepare('SELECT COUNT(*) AS c FROM review_votes WHERE user_id = ?');

export const loyaltyStatsFor = (userId: string): LoyaltyStats => {
  const row = statsFor.get(userId, userId, userId, userId) as {
    purchases: number;
    total_spent: number;
    distinct_games: number;
    reviews: number;
  };
  const helpful = helpfulVotesFor.get(userId) as { c: number };
  return {
    purchases: row.purchases || 0,
    reviews: row.reviews || 0,
    helpfulVotes: helpful.c || 0,
    totalSpentPaise: row.total_spent || 0,
    distinctGames: row.distinct_games || 0
  };
};

/** True when the user has a paid (not refunded, not pending) order for the game. */
export const hasPurchasedGame = (userId: string, gameId: string): boolean => {
  const row = db
    .prepare(
      `SELECT 1 FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
        WHERE o.user_id = ? AND oi.game_id = ? AND o.status = 'paid'
        LIMIT 1`
    )
    .get(userId, gameId);
  return !!row;
};

/** Badges the account has actually earned, newest rule wins for the same id. */
export const earnedBadgeIdsFor = (userId: string): Set<string> => {
  const stats = loyaltyStatsFor(userId);
  return new Set(
    BADGE_RULES.filter(rule => {
      const { value, target } = rule.progress(stats);
      return value >= target;
    }).map(rule => rule.id)
  );
};

/**
 * Badge list for a public profile. Unearned badges are included with their
 * progress so the UI can tease what is still locked in.
 */
export const badgesFor = (userId: string, opts: { includeLocked?: boolean } = {}): BadgeDefinition[] => {
  const stats = loyaltyStatsFor(userId);
  const earned = new Set<string>();

  return BADGE_RULES.map(rule => {
    const { value, target } = rule.progress(stats);
    if (value >= target) earned.add(rule.id);
    return {
      id: rule.id,
      name: rule.name,
      description: rule.description,
      icon: rule.icon,
      tier: rule.tier,
      group: rule.group,
      progress: Math.min(1, value / target),
      target,
      earned: earned.has(rule.id),
      earnedAt: null
    };
  }).filter(b => opts.includeLocked || b.earned);
};

export const loyaltyProfileFor = (userId: string): LoyaltyProfile => {
  const badges = badgesFor(userId, { includeLocked: true });
  const earnedCount = badges.filter(b => b.earned).length;

  let current = TIER_LADDER[0];
  for (const rung of TIER_LADDER) if (earnedCount >= rung.needed) current = rung;
  const next = TIER_LADDER.find(r => r.needed > current.needed) || null;
  const span = next ? next.needed - current.needed : 1;
  const into = next ? earnedCount - current.needed : 0;

  return {
    tier: current.tier,
    tierName: current.name,
    tierProgress: next ? Math.max(0, Math.min(1, into / span)) : 1,
    nextTierName: next ? next.name : null,
    ...loyaltyStatsFor(userId),
    badges
  };
};
