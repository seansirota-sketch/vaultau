'use strict';

const admin = require('firebase-admin');

const DEFAULT_COURSE = {
  id: 'linear-algebra-1a',
  title: 'אלגברה לינארית 1א',
  linkedCourseId: 'linear-algebra-1a',
  description: 'גישה דיגיטלית לתרגול, מבחנים, פתרונות וסרטוני הסבר.',
  postPurchaseTier: 'premium',
  active: true,
  order: 0,
  options: [
    {
      id: 'linear-1a-semester',
      title: 'גישה לסמסטר',
      price: 99,
      durationDays: 180,
      planId: 'linear-1a-semester',
      features: ['גישה לכל מבחני הקורס', 'פתרונות וסרטוני הסבר', 'גישה למשך 180 ימים'],
      active: true,
      order: 0,
    },
  ],
};

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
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

function normalizeOption(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const price = Math.round(Number(raw.price) * 100) / 100;
  const durationDays = Math.floor(Number(raw.durationDays || 365));
  if (!Number.isFinite(price) || price <= 0 || durationDays < 1 || durationDays > 3650) return null;
  return {
    id: String(raw.id || `option-${index}`),
    title: String(raw.title || ''),
    price,
    durationDays,
    planId: String(raw.planId || raw.id || `option-${index}`),
    features: Array.isArray(raw.features)
      ? raw.features.map(String).map(value => value.trim()).filter(Boolean).slice(0, 12)
      : String(raw.features || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean).slice(0, 12),
    active: raw.active !== false,
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : index,
  };
}

function publicCourse(doc, index = 0) {
  const data = typeof doc?.data === 'function' ? doc.data() : doc;
  if (!data || data.active === false) return null;
  const options = (Array.isArray(data.options) ? data.options : [])
    .map(normalizeOption)
    .filter(option => option && option.active)
    .sort((a, b) => a.order - b.order);
  if (!options.length) return null;
  return {
    id: String(doc?.id || data.id || `course-${index}`),
    title: String(data.title || data.name || ''),
    linkedCourseId: String(data.linkedCourseId || doc?.id || data.id || ''),
    postPurchaseTier: ['free', 'basic', 'premium'].includes(String(data.postPurchaseTier || 'premium'))
      ? String(data.postPurchaseTier || 'premium')
      : 'premium',
    description: String(data.description || ''),
    order: Number.isFinite(Number(data.order)) ? Number(data.order) : index,
    options,
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'Method Not Allowed' });
  const firebaseAdmin = getAdmin();
  if (!firebaseAdmin) return json(500, { error: 'Store service is not configured' });

  try {
    const snapshot = await firebaseAdmin.firestore().collection('store_courses').orderBy('order').get();
    let courses = snapshot.docs.map(publicCourse).filter(Boolean);
    if (!courses.length) courses = [DEFAULT_COURSE].map(publicCourse).filter(Boolean);
    return json(200, { courses });
  } catch (error) {
    console.error('store-courses failed:', error);
    return json(500, { error: 'לא ניתן לטעון את הקורסים לרכישה' });
  }
};

exports.DEFAULT_COURSE = DEFAULT_COURSE;
exports.normalizeOption = normalizeOption;
exports.publicCourse = publicCourse;
