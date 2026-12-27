/**
 * Reviews and loyalty badge regression tests.
 *
 * Usage: npx tsx scripts/test-reviews.ts   (server must be running)
 */

const BASE = process.env.API_URL || 'http://localhost:8787/api';
const ADMIN = { email: 'pswasti63@gmail.com', password: 'Vault@Admin2026' };

let passed = 0;
let failed = 0;

const check = (label: string, ok: boolean, detail = '') => {
  if (ok) {
    passed++;
    console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const api = async (path: string, opts: { method?: string; token?: string; body?: unknown } = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {})
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {})
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
};

/** Finds (or creates) a probe game the admin owns, so reviews can be written. */
const main = async () => {
  console.log('\nReviews + loyalty badges\n');

  const adminLogin = await api('/auth/login', { method: 'POST', body: ADMIN });
  if (adminLogin.status !== 200) throw new Error(`Admin login failed: ${adminLogin.body?.error}`);
  const token = adminLogin.body.token;

  // A buyer with wallet credit, so we can make a real paid purchase.
  const buyer = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Review Tester', email: `review-${Date.now()}@test.dev`, password: 'Review@12345' }
  }).catch(() => null);
  let buyerToken: string;
  let buyerId: string;
  if (buyer && (buyer.status === 200 || buyer.status === 201)) {
    buyerToken = buyer.body.token;
    buyerId = buyer.body.user.id;
  } else {
    // Fall back to the shared smoke buyer if the register rate limit tripped.
    const shared = await api('/auth/login', {
      method: 'POST',
      body: { email: 'smoke@buyer.dev', password: 'Buyer@12345' }
    });
    if (shared.status !== 200) throw new Error('Could not obtain a buyer session');
    buyerToken = shared.body.token;
    buyerId = shared.body.user.id;
  }
  await api(`/admin/users/${buyerId}/wallet`, {
    method: 'POST',
    token,
    body: { amountRupees: 5000 }
  });

  // Probe game with a single key.
  const created = await api('/games', {
    method: 'POST',
    token,
    body: {
      title: `Review Probe ${Date.now()}`,
      platform: 'Steam',
      genres: ['Action RPG'],
      originalPrice: 200,
      discountPercent: 0,
      stock: 1,
      keys: ['REVIEW-KEY-0001'],
      editions: [{ id: 'std', name: 'Standard', priceDelta: 0, badge: 'Base', features: [] }],
      description: 'Temporary review test title.',
      features: [],
      releaseYear: 2026,
      rating: 4.5,
      ratingCount: 10
    }
  });
  if (created.status !== 201 && created.status !== 200) {
    throw new Error(`Could not create probe game: ${created.body?.error}`);
  }
  const gameId = created.body.game.id;
  const editionId = created.body.game.editions[0].id;

  // 1. A non-buyer cannot review.
  const noPurchase = await api(`/games/${gameId}/reviews`, {
    method: 'POST',
    token: buyerToken,
    body: { rating: 5, body: 'I have not bought this' }
  });
  check('non-buyer cannot review', noPurchase.status === 403, noPurchase.body?.error);

  // 2. Buyer purchases the game, then can review.
  const purchase = await api('/orders/wallet-checkout', {
    method: 'POST',
    token: buyerToken,
    body: { items: [{ gameId, editionId, quantity: 1 }] }
  });
  check('buyer can purchase the probe game', purchase.status === 200, purchase.body?.error);

  // 3. Rating validation, now that the reviewer actually owns the game.
  const badRating = await api(`/games/${gameId}/reviews`, {
    method: 'POST',
    token: buyerToken,
    body: { rating: 9, body: 'x' }
  });
  check('out-of-range rating is rejected', badRating.status === 400, badRating.body?.error);

  const emptyReview = await api(`/games/${gameId}/reviews`, {
    method: 'POST',
    token: buyerToken,
    body: { rating: 3, title: '', body: '   ' }
  });
  check('empty review is rejected', emptyReview.status === 400, emptyReview.body?.error);

  const review = await api(`/games/${gameId}/reviews`, {
    method: 'POST',
    token: buyerToken,
    body: { rating: 4, title: 'Solid buy', body: 'Key worked first try, install was quick.' }
  });
  check('verified buyer can review', review.status === 201, review.body?.error);
  check('review is marked as a verified purchase', review.body?.review?.verifiedPurchase === true);
  check('rating summary reflects the review', review.body?.summary?.count === 1 && review.body?.summary?.average === 4,
    JSON.stringify(review.body?.summary));

  // 4. Reviewer badge: a first review unlocks "Break Ice".
  const reviewerBadgeIds = (review.body?.review?.reviewer?.badges || []).map((b: any) => b.id);
  check('reviewer earns the first-review badge', reviewerBadgeIds.includes('first_review'),
    reviewerBadgeIds.join(','));

  // 5. Posting again edits rather than duplicating.
  const edited = await api(`/games/${gameId}/reviews`, {
    method: 'POST',
    token: buyerToken,
    body: { rating: 5, title: 'Even better', body: 'Updated after more play.' }
  });
  check('re-posting edits the existing review', edited.body?.summary?.count === 1, JSON.stringify(edited.body?.summary));
  check('edited review is flagged as edited', edited.body?.review?.edited === true);

  // 6. Public list shows the review.
  const list = await api(`/games/${gameId}/reviews`);
  check('review appears in the public list', list.body?.reviews?.length === 1);
  check('list summary averages to the edited rating', list.body?.summary?.average === 5, JSON.stringify(list.body?.summary));

  // 7. Self-vote rejected; another user can vote helpful.
  const reviewId = list.body.reviews[0].id;
  const selfVote = await api(`/reviews/${reviewId}/helpful`, { method: 'POST', token: buyerToken });
  check('cannot vote own review helpful', selfVote.status === 400, selfVote.body?.error);

  const adminVote = await api(`/reviews/${reviewId}/helpful`, { method: 'POST', token });
  check('another user can mark a review helpful', adminVote.body?.helpfulCount === 1 && adminVote.body?.viewerVotedHelpful === true,
    JSON.stringify(adminVote.body));
  const toggleOff = await api(`/reviews/${reviewId}/helpful`, { method: 'POST', token });
  check('helpful vote toggles off', toggleOff.body?.helpfulCount === 0, JSON.stringify(toggleOff.body));

  // 8. Refund removes the verified-buyer claim (recomputed live).
  const buyerOrders = await api('/orders/mine', { token: buyerToken });
  const orderId = buyerOrders.body.orders[0].id;
  const refund = await api(`/orders/${orderId}/refund`, { method: 'POST', token });
  check('admin can refund the order', refund.status === 200, refund.body?.error);
  const afterRefund = await api(`/games/${gameId}/reviews`);
  check('refund strips the verified-buyer flag',
    afterRefund.body?.reviews?.[0]?.verifiedPurchase === false);

  // 9. Loyalty profile reflects purchases + reviews.
  const me = await api('/auth/me', { token: buyerToken });
  const loyalty = me.body?.user?.loyalty;
  check('loyalty profile is present on the user', !!loyalty);
  check('loyalty counts the review', loyalty?.reviews === 1, `reviews=${loyalty?.reviews}`);
  check('loyalty reports an earned badge list', Array.isArray(loyalty?.badges) && loyalty.badges.length > 0,
    `${loyalty?.badges?.length} badges defined`);
  const earned = (loyalty?.badges || []).filter((b: any) => b.earned).map((b: any) => b.id);
  check('first-review badge is earned', earned.includes('first_review'), earned.join(','));

  // 10. Delete the review.
  const del = await api(`/games/${gameId}/reviews`, { method: 'DELETE', token: buyerToken });
  check('buyer can delete own review', del.status === 200, del.body?.error);
  const afterDelete = await api(`/games/${gameId}/reviews`);
  check('deleted review is gone', afterDelete.body?.reviews?.length === 0);

  // Cleanup: remove the probe game.
  await api(`/games/${gameId}`, { method: 'DELETE', token });
  await api(`/admin/users/${buyerId}/wallet`, { method: 'POST', token, body: { amountRupees: 0 } });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(err => {
  console.error('\nFAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
