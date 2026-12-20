'use strict';

const { getFirebaseAdmin } = require('./_morning.js');

const TIER_RANK = { free: 0, basic: 1, premium: 2 };

function normalizeTier(value, fallback = 'free') {
  return Object.hasOwn(TIER_RANK, value) ? value : fallback;
}

function effectiveTierFromGrants(baseTier, grants, now = Date.now()) {
  let effective = normalizeTier(baseTier);
  Object.values(grants || {}).forEach(grant => {
    if (!grant || grant.active === false) return;
    const expiresAt = typeof grant.expiresAt?.toMillis === 'function' ? grant.expiresAt.toMillis() : 0;
    const tier = normalizeTier(grant.tier, 'free');
    if (expiresAt > now && TIER_RANK[tier] > TIER_RANK[effective]) effective = tier;
  });
  return effective;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, body: '' };
  }
  const firebaseAdmin = getFirebaseAdmin();
  if (!firebaseAdmin) return { statusCode: 500, body: 'Firebase Admin is not configured' };
  const db = firebaseAdmin.firestore();
  const now = Date.now();
  let users = 0;

  try {
    const snapshot = await db.collection('users').where('subscriptionTierBase', '!=', 'free').get();
    const candidates = [...snapshot.docs];
    const freeBaseSnapshot = await db.collection('users').where('subscriptionTierBase', '==', 'free').get();
    candidates.push(...freeBaseSnapshot.docs);
    const seen = new Set();

    for (const doc of candidates) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      const data = doc.data() || {};
      const grants = { ...(data.purchaseTierGrants || {}) };
      let changed = false;
      Object.entries(grants).forEach(([id, grant]) => {
        const expiresAt = typeof grant?.expiresAt?.toMillis === 'function' ? grant.expiresAt.toMillis() : 0;
        if (grant?.active !== false && expiresAt > 0 && expiresAt <= now) {
          grants[id] = { ...grant, active: false, expiredAt: firebaseAdmin.firestore.Timestamp.fromMillis(now) };
          changed = true;
        }
      });
      if (!changed) continue;

      const nextTier = effectiveTierFromGrants(data.subscriptionTierBase || 'free', grants, now);
      await doc.ref.update({
        purchaseTierGrants: grants,
        subscriptionTier: nextTier,
        isPremium: nextTier === 'premium',
      });
      users++;
    }
    return { statusCode: 200, body: JSON.stringify({ ok: true, usersUpdated: users }) };
  } catch (error) {
    console.error('purchase-tier-cleanup failed:', error);
    return { statusCode: 500, body: JSON.stringify({ error: error.message }) };
  }
};

exports.effectiveTierFromGrants = effectiveTierFromGrants;
