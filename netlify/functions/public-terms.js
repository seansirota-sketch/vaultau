'use strict';

const admin = require('firebase-admin');

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}

function getAdmin() {
  if (admin.apps.length) return admin;
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST) {
    admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'eaxmbank' });
    return admin;
  }
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!serviceAccount) return null;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(serviceAccount)) });
  return admin;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'Method Not Allowed' });

  const firebaseAdmin = getAdmin();
  if (!firebaseAdmin) return json(500, { error: 'Terms service is not configured' });

  try {
    const snapshot = await firebaseAdmin.firestore()
      .collection('settings').doc('global').get();
    const termsUrl = snapshot.exists ? String(snapshot.data()?.termsUrl || '').trim() : '';
    const parsed = termsUrl ? new URL(termsUrl) : null;
    if (!parsed || parsed.protocol !== 'https:') {
      return json(404, { error: 'Terms document is not available' });
    }

    return {
      statusCode: 302,
      headers: {
        Location: parsed.toString(),
        'Cache-Control': 'public, max-age=300',
      },
      body: '',
    };
  } catch (error) {
    console.error('public-terms lookup failed:', error);
    return json(500, { error: 'Terms document could not be loaded' });
  }
};
