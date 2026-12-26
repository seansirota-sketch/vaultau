'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { DEFAULT_COURSE, normalizeOption, publicCourse } = require('../netlify/functions/store-courses.js');
const { parsePurchaseEntry } = require('../netlify/functions/track-purchase-entry.js');
const { resolvePostPurchaseTier } = require('../netlify/functions/morning-webhook.js');
const { effectiveTierFromGrants } = require('../netlify/functions/purchase-tier-cleanup.js');

test('store catalog exposes active courses and active purchase options', () => {
  const course = publicCourse(DEFAULT_COURSE);
  assert.equal(course.title, 'אלגברה לינארית 1א');
  assert.equal(course.options.length, 1);
  assert.equal(course.options[0].price, 99);
  assert.equal(course.postPurchaseTier, 'premium');
  assert.equal(course.options[0].currency, undefined);
});

test('invalid or inactive options are excluded from the public catalog', () => {
  const options = [
    normalizeOption({ id: 'valid', title: 'Valid', price: 49, durationDays: 30, active: true }),
    publicCourse({
      id: 'only-inactive',
      active: true,
      options: [{ id: 'off', title: 'Off', price: 10, active: false }],
    }),
  ];
  assert.equal(options[0].price, 49);
  assert.equal(options[1], null);
});

test('successful payment upgrades tier without downgrading', () => {
  assert.equal(resolvePostPurchaseTier('free', 'premium'), 'premium');
  assert.equal(resolvePostPurchaseTier('free', 'basic'), 'basic');
  assert.equal(resolvePostPurchaseTier('premium', 'basic'), 'premium');
  assert.equal(resolvePostPurchaseTier('unknown', 'unknown'), 'premium');
});

test('temporary tier expires while a permanent base tier remains', () => {
  const now = Date.now();
  const grants = {
    active: { tier: 'premium', active: true, expiresAt: { toMillis: () => now + 1000 } },
    expired: { tier: 'premium', active: true, expiresAt: { toMillis: () => now - 1000 } },
  };
  assert.equal(effectiveTierFromGrants('free', grants, now), 'premium');
  assert.equal(effectiveTierFromGrants('basic', { expired: grants.expired }, now), 'basic');
  assert.equal(effectiveTierFromGrants('free', {
    first: { tier: 'premium', active: true, expiresAt: { toMillis: () => now - 1 } },
    second: { tier: 'basic', active: true, expiresAt: { toMillis: () => now + 1000 } },
  }, now), 'basic');
});

test('purchase UI contains all five Grow checkout fields and Terms checkbox', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
  ['pc-first-name', 'pc-last-name', 'pc-phone', 'pc-country', 'pc-email', 'pc-terms']
    .forEach(id => assert.match(source, new RegExp(id)));
  assert.match(source, /מעבר לתשלום/);
  assert.match(source, /disabled/);
  assert.match(source, /signInAnonymously/);
  assert.match(source, /showPurchaseCheckoutValidation/);
  assert.match(source, /יש למלא שם פרטי/);
  assert.match(source, /יש למלא שם משפחה/);
  assert.match(source, /יש למלא מספר טלפון/);
  assert.match(source, /יש למלא כתובת מייל/);
  assert.match(source, /יש לאשר את תנאי השימוש/);
  assert.doesNotMatch(source, /purchase-checkout-submit" class="btn btn-primary" type="submit" disabled/);
  assert.match(source, /submitPurchaseCheckout\(event, course, option, linkedCourseId\)/);
  assert.match(source, /async function submitPurchaseCheckout\(event, course, option, linkedCourseId = ''\)/);
  assert.match(source, /courseId: linkedCourseId \|\| course\.linkedCourseId \|\| ''/);
});

test('admin purchase management is backed by store_courses', () => {
  const adminSource = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  assert.match(htmlSource, /ניהול רכישות וקורסים/);
  assert.match(adminSource, /collection\('store_courses'\)/);
  assert.match(adminSource, /saveStoreCourse/);
  assert.match(adminSource, /moveStoreCourse/);
  assert.match(adminSource, /toggleStoreCourse/);
  assert.match(adminSource, /store-course-post-tier/);
  assert.match(adminSource, /רמת המשתמש אחרי הרכישה/);
  assert.match(adminSource, /<select id="store-course-linked">/);
  assert.match(adminSource, /track-purchase-entry/);
  assert.match(adminSource, /כניסות למחיר ולרכישה/);
  assert.match(adminSource, /sources\?\.video/);
  assert.doesNotMatch(adminSource, /collection\('purchase_click_stats'\)/);
});

test('purchase entries accept only supported course and source values', () => {
  assert.deepEqual(parsePurchaseEntry({ storeCourseId: 'course-1', source: 'main' }), {
    storeCourseId: 'course-1',
    source: 'main',
  });
  assert.equal(parsePurchaseEntry({ storeCourseId: '', source: 'course' }), null);
  assert.equal(parsePurchaseEntry({ storeCourseId: 'course-1', source: 'checkout' }), null);
});

test('purchase entry tracking covers course, video, and main catalog flows', () => {
  const courseSource = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
  assert.match(courseSource, /openCourseUpgradeModal\(source = 'course'\)/);
  assert.match(courseSource, /recordPurchaseEntry\(storeCourse, source\)/);
  assert.match(courseSource, /openCourseUpgradeModal\('video'\)/);
  assert.match(courseSource, /recordPurchaseEntry\(course, 'main'\)/);
  assert.match(courseSource, /role.*admin/);
  assert.match(courseSource, /track-purchase-entry/);
});

test('purchase entry function exposes admin-only aggregate reads', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'netlify', 'functions', 'track-purchase-entry.js'),
    'utf8'
  );
  assert.match(source, /event\.httpMethod === 'GET'/);
  assert.match(source, /Admin access is required/);
  assert.match(source, /collection\('purchase_click_stats'\)\.get\(\)/);
});

test('checkout session stores the trusted post-purchase tier', () => {
  const checkoutSource = fs.readFileSync(
    path.join(__dirname, '..', 'netlify', 'functions', 'create-checkout.js'),
    'utf8'
  );
  assert.match(checkoutSource, /postPurchaseTier: payment\.postPurchaseTier \|\| 'premium'/);
});

test('checkout carries linked course id through submit handler', () => {
  const courseSource = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
  assert.match(courseSource, /submitPurchaseCheckout\(event, course, option, linkedCourseId\)/);
  assert.match(courseSource, /courseId: linkedCourseId \|\| course\.linkedCourseId \|\| ''/);
});

test('course video locks route to the matching store course instead of legacy price HTML', () => {
  const courseSource = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
  assert.match(courseSource, /course\.linkedCourseId === STATE\.courseId/);
  assert.match(courseSource, /openStoreOptionsModal\(storeCourse\)|openPurchaseCheckout\(storeCourse\.id/);
  assert.match(courseSource, /String\(course\.title \|\| ''\)\.trim\(\) === currentCourseName/);
});

test('legacy course-admin Morning checkout controls are removed', () => {
  const adminSource = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
  const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  assert.doesNotMatch(adminHtml, /c-payment-enabled|c-payment-price|c-payment-duration/);
  assert.doesNotMatch(adminSource, /edit-course-payment-enabled|edit-course-payment-price|edit-course-payment-duration/);
  assert.doesNotMatch(adminSource, /startCourseCheckout/);
});

test('premium course can point directly to a store plan ID', () => {
  const adminSource = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
  const courseSource = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
  assert.match(adminSource, /c-purchase-plan-id/);
  assert.match(adminSource, /edit-course-purchase-plan-id/);
  assert.match(courseSource, /option\.planId === planId/);
  assert.match(courseSource, /openCoursePromotionModal/);
  assert.match(courseSource, /continueCoursePurchase/);
  assert.match(courseSource, /sanitizePromotionHtml/);
});

test('admin purchase management shows and cancels course entitlements', () => {
  const adminSource = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
  assert.match(adminSource, /openUserPurchases/);
  assert.match(adminSource, /cancelUserPurchase/);
  assert.match(adminSource, /hasAccess: false/);
  assert.match(adminSource, /purchaseTierGrants: grants/);
  assert.match(adminSource, /formatPurchaseRemaining/);
  assert.match(adminSource, /ביטול פרימיום/);
});
