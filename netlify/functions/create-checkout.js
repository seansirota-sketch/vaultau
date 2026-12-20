'use strict';

const crypto = require('crypto');
const {
  createMorningCustomMetadata,
  createMorningPaymentForm,
  getFirebaseAdmin,
  getMorningAccessToken,
  getMorningConfig,
  normalizeCoursePayment,
} = require('./_morning.js');
const { DEFAULT_COURSE, publicCourse } = require('./store-courses.js');

const ALLOWED_ORIGINS = (process.env.ADMIN_FUNCTION_ORIGINS ||
  'https://vaultau.co.il,https://www.vaultau.co.il,https://vaultau.netlify.app,http://localhost:8888,http://localhost:5173,http://127.0.0.1:8888'
).split(',').map(value => value.trim()).filter(Boolean);

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
}

function json(statusCode, body, origin) {
  return {
    statusCode,
    headers: { ...corsHeaders(origin), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function getAppUrl(origin) {
  const configured = String(process.env.MORNING_APP_URL || '').trim();
  const candidate = configured || (ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]);
  const url = new URL(candidate);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('MORNING_APP_URL must use HTTPS');
  }
  return url.origin;
}

function returnUrl(appUrl, status, courseId, purchaseId) {
  const url = new URL(appUrl);
  url.searchParams.set('payment', status);
  url.searchParams.set('courseId', courseId);
  url.searchParams.set('purchaseId', purchaseId);
  return url.toString();
}

exports.handler = async (event) => {
  const origin = event.headers.origin || event.headers.Origin || '';
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' }, origin);
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return json(403, { error: 'Origin is not allowed' }, origin);

  const authHeader = event.headers.authorization || event.headers.Authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken) return json(401, { error: 'Missing Authorization bearer token' }, origin);

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return json(400, { error: 'Invalid JSON body' }, origin);
  }

  const courseId = String(body.courseId || '').trim();
  const storeCourseId = String(body.storeCourseId || '').trim();
  const optionId = String(body.optionId || '').trim();
  if (!courseId && !storeCourseId) return json(400, { error: 'courseId or storeCourseId is required' }, origin);
  if (body.termsAccepted !== true) {
    return json(400, { error: 'Terms of Use must be accepted' }, origin);
  }

  const firebaseAdmin = getFirebaseAdmin();
  if (!firebaseAdmin) {
    return json(500, { error: 'Server misconfiguration: Firebase Admin not initialized' }, origin);
  }

  let caller;
  try {
    caller = await firebaseAdmin.auth().verifyIdToken(idToken);
  } catch (error) {
    console.warn('create-checkout token verification failed:', error.message);
    return json(401, { error: 'Invalid ID token' }, origin);
  }

  const db = firebaseAdmin.firestore();
  let user;
  let userExists = false;
  let course = null;
  let storeCourse = null;
  let payment = null;
  try {
    const userSnap = await db.collection('users').doc(caller.uid).get();
    userExists = userSnap.exists;
    user = userSnap.data() || {};
    if (storeCourseId) {
      const storeSnap = await db.collection('store_courses').doc(storeCourseId).get();
      storeCourse = publicCourse(
        storeSnap.exists
          ? storeSnap
          : (storeCourseId === DEFAULT_COURSE.id ? DEFAULT_COURSE : null)
      );
      if (!storeCourse || !storeCourse.options.some(option => option.id === optionId)) {
        return json(404, { error: 'Selected purchase option was not found' }, origin);
      }
      const selected = storeCourse.options.find(option => option.id === optionId);
      if (courseId) {
        const requestedCourseSnap = await db.collection('courses').doc(courseId).get();
        if (!requestedCourseSnap.exists) return json(404, { error: 'Linked course was not found' }, origin);
        const requestedCourse = requestedCourseSnap.data() || {};
        const linkedCourseId = String(storeCourse.linkedCourseId || '');
        const linkedByTitle = String(storeCourse.title || '').trim() === String(requestedCourse.name || '').trim();
        if (linkedCourseId && linkedCourseId !== courseId && !linkedByTitle) {
          return json(409, { error: 'Purchase course does not match the selected site course' }, origin);
        }
        storeCourse = { ...storeCourse, linkedCourseId: courseId };
      }
      payment = {
        amount: selected.price,
        currency: 'ILS',
        durationDays: selected.durationDays,
        title: selected.title,
        planId: selected.planId,
        postPurchaseTier: storeCourse.postPurchaseTier,
      };
    } else {
      const courseSnap = await db.collection('courses').doc(courseId).get();
      if (!courseSnap.exists) return json(404, { error: 'Course not found' }, origin);
      course = courseSnap.data() || {};
      payment = normalizeCoursePayment(course);
      if (course.status !== 'published' || !payment || course.accessSettings?.tier !== 'premium') {
        return json(409, { error: 'This course is not configured for online purchase' }, origin);
      }
    }
  } catch (error) {
    console.error('create-checkout lookup failed:', error);
    return json(500, { error: 'Checkout data lookup failed' }, origin);
  }

  const entitlementCourseId = storeCourse?.linkedCourseId || courseId;
  const activeEntitlement = user.courseAccess && user.courseAccess[entitlementCourseId];
  const expiresAtMs = activeEntitlement && activeEntitlement.expiresAt && activeEntitlement.expiresAt.toMillis
    ? activeEntitlement.expiresAt.toMillis()
    : 0;
  if (activeEntitlement?.hasAccess === true && expiresAtMs > Date.now()) {
    return json(409, { error: 'Course access is already active', code: 'already_purchased' }, origin);
  }

  let morning;
  let appUrl;
  try {
    morning = getMorningConfig();
    appUrl = getAppUrl(origin);
  } catch (error) {
    console.error('create-checkout configuration failed:', error.message);
    return json(500, { error: error.message }, origin);
  }

  const purchaseId = crypto.randomUUID();
  const metadata = createMorningCustomMetadata({
    purchaseId,
    userId: caller.uid,
    courseId: entitlementCourseId,
    optionId,
    planId: payment.planId || '',
  });
  const customer = body.customer || {};
  const firstName = String(customer.firstName || '').trim();
  const lastName = String(customer.lastName || '').trim();
  const phone = String(customer.phone || '').replace(/[^\d]/g, '');
  const country = String(customer.country || '').trim();
  const email = String(customer.email || '').trim().toLowerCase();
  if (!firstName || !lastName || !/^0\d{8,9}$/.test(phone) || !country || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json(400, { error: 'Customer checkout fields are invalid' }, origin);
  }
  const buyerName = `${firstName} ${lastName}`.trim();
  const buyerEmail = email;
  const courseName = storeCourse?.title || String(course.name || courseId).trim();
  const sessionRef = db.collection('payment_sessions').doc(purchaseId);

  try {
    const profile = {
      displayName: buyerName,
      email: caller.email || email,
      acceptedTerms: true,
      acceptedTermsAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      isGuest: caller.firebase?.sign_in_provider === 'anonymous',
    };
    if (!userExists) {
      Object.assign(profile, {
        uid: caller.uid,
        role: 'student',
        canUploadVideos: false,
        isPremium: false,
        subscriptionTier: 'free',
      });
    }
    await db.collection('users').doc(caller.uid).set(profile, { merge: true });
    await sessionRef.set({
      purchaseId,
      provider: 'morning',
      userId: caller.uid,
      courseId: entitlementCourseId,
      storeCourseId: storeCourse?.id || '',
      optionId,
      planId: payment.planId || '',
      courseTitle: storeCourse?.title || course?.name || courseId,
      optionTitle: payment.title || '',
      postPurchaseTier: payment.postPurchaseTier || 'premium',
      status: 'pending',
      amount: payment.amount,
      currency: payment.currency,
      accessDurationDays: payment.durationDays,
      termsAcceptedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      customer: { firstName, lastName, phone, country, email },
      custom: metadata,
      createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error) {
    console.error('create-checkout session write failed:', error);
    return json(500, { error: 'Failed to initialize checkout' }, origin);
  }

  try {
    const accessToken = await getMorningAccessToken(morning);
    const checkoutUrl = await createMorningPaymentForm(morning, accessToken, {
      description: `VaultAU - ${courseName}`,
      type: 400,
      amount: payment.amount,
      currency: payment.currency,
      vatType: 0,
      lang: 'he',
      maxPayments: 1,
      client: {
        name: buyerName || buyerEmail,
        emails: buyerEmail ? [buyerEmail] : [],
        phone,
        mobile: phone,
        country: country === 'ישראל' ? 'IL' : country,
        add: true,
      },
      income: [{
        catalogNum: payment.planId || storeCourseId || courseId,
        description: payment.title ? `${courseName} — ${payment.title}` : courseName,
        quantity: 1,
        price: payment.amount,
        currency: payment.currency,
        vatType: 1,
      }],
      remarks: `VaultAU course purchase ${purchaseId}`,
      successUrl: returnUrl(appUrl, 'success', courseId, purchaseId),
      failureUrl: returnUrl(appUrl, 'failure', courseId, purchaseId),
      custom: metadata,
      ...(morning.pluginId ? { pluginId: morning.pluginId } : {}),
      ...(morning.group !== null ? { group: morning.group } : {}),
    });

    await sessionRef.update({
      checkoutCreatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    });
    return json(200, {
      ok: true,
      checkoutUrl,
      purchaseId,
      amount: payment.amount,
      currency: payment.currency,
    }, origin);
  } catch (error) {
    console.error('create-checkout Morning request failed:', error);
    await sessionRef.update({
      status: 'failed',
      failureReason: error.message.slice(0, 500),
      failedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    }).catch(() => {});
    return json(502, { error: error.message }, origin);
  }
};
