'use strict';

const { getFirebaseAdmin } = require('./_morning.js');

const ALLOWED_SOURCES = new Set(['course', 'video', 'main']);
const ALLOWED_ORIGINS = (process.env.ADMIN_FUNCTION_ORIGINS ||
  'https://vaultau.co.il,https://www.vaultau.co.il,https://vaultau.netlify.app,http://localhost:8888,http://localhost:5173,http://127.0.0.1:8888'
).split(',').map(value => value.trim()).filter(Boolean);

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
}

function json(statusCode, body, origin) {
  return {
    statusCode,
    headers: { ...corsHeaders(origin), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}

function parsePurchaseEntry(body) {
  const storeCourseId = String(body?.storeCourseId || '').trim();
  const source = String(body?.source || '').trim();
  if (!storeCourseId || !ALLOWED_SOURCES.has(source)) return null;
  return { storeCourseId, source };
}

exports.handler = async (event) => {
  const origin = event.headers.origin || event.headers.Origin || '';
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  if (!['GET', 'POST'].includes(event.httpMethod)) return json(405, { error: 'Method Not Allowed' }, origin);
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return json(403, { error: 'Origin is not allowed' }, origin);

  const firebaseAdmin = getFirebaseAdmin();
  if (!firebaseAdmin) return json(500, { error: 'Server misconfiguration: Firebase Admin not initialized' }, origin);
  const db = firebaseAdmin.firestore();
  const authHeader = event.headers.authorization || event.headers.Authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (event.httpMethod === 'GET') {
    if (!idToken) return json(401, { error: 'Missing Authorization bearer token' }, origin);
    let caller;
    try {
      caller = await firebaseAdmin.auth().verifyIdToken(idToken);
    } catch (error) {
      console.warn('track-purchase-entry admin token verification failed:', error.message);
      return json(401, { error: 'Invalid ID token' }, origin);
    }
    const userSnap = await db.collection('users').doc(caller.uid).get();
    if (!userSnap.exists || userSnap.data()?.role !== 'admin') {
      return json(403, { error: 'Admin access is required' }, origin);
    }
    try {
      const statsSnap = await db.collection('purchase_click_stats').get();
      const stats = {};
      statsSnap.docs.forEach(doc => {
        const value = doc.data();
        stats[doc.id] = {
          totalClicks: Number(value.totalClicks || 0),
          sources: {
            main: Number(value.sources?.main || 0),
            course: Number(value.sources?.course || 0),
            video: Number(value.sources?.video || 0),
          },
        };
      });
      return json(200, { stats }, origin);
    } catch (error) {
      console.error('track-purchase-entry stats read failed:', error);
      return json(500, { error: 'Could not load purchase entry stats' }, origin);
    }
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return json(400, { error: 'Invalid JSON body' }, origin);
  }
  const entry = parsePurchaseEntry(body);
  if (!entry) return json(400, { error: 'Invalid purchase entry' }, origin);

  if (idToken) {
    try {
      const caller = await firebaseAdmin.auth().verifyIdToken(idToken);
      const userSnap = await db.collection('users').doc(caller.uid).get();
      if (userSnap.exists && userSnap.data()?.role === 'admin') {
        return json(200, { ok: true, counted: false }, origin);
      }
    } catch (error) {
      console.warn('track-purchase-entry token verification failed:', error.message);
      return json(401, { error: 'Invalid ID token' }, origin);
    }
  }

  try {
    const courseSnap = await db.collection('store_courses').doc(entry.storeCourseId).get();
    if (!courseSnap.exists || courseSnap.data()?.active === false) {
      return json(404, { error: 'Purchase course was not found' }, origin);
    }
    const course = courseSnap.data();
    await db.collection('purchase_click_stats').doc(entry.storeCourseId).set({
      storeCourseId: entry.storeCourseId,
      linkedCourseId: String(course.linkedCourseId || ''),
      totalClicks: firebaseAdmin.firestore.FieldValue.increment(1),
      sources: {
        [entry.source]: firebaseAdmin.firestore.FieldValue.increment(1),
      },
      updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  } catch (error) {
    console.error('track-purchase-entry write failed:', error);
    return json(500, { error: 'Could not record purchase entry' }, origin);
  }

  return json(200, { ok: true, counted: true }, origin);
};

exports.parsePurchaseEntry = parsePurchaseEntry;
