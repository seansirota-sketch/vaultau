'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');

test('the student site lazy-loads MathJax only for content that contains math', () => {
  assert.doesNotMatch(html, /<script[^>]+mathjax@3/);
  assert.match(app, /function loadMathJax\(\)/);
  assert.match(app, /elementContainsMath/);
  assert.match(app, /loadMathJax\(\)/);
});

test('purchase data is warmed and the purchase popup provides immediate feedback', () => {
  assert.match(app, /showPurchaseLoadingModal\(\)/);
  assert.match(app, /purchase-loading-modal/);
  assert.match(app, /scheduleStoreCoursesWarmup\(\)/);
  assert.match(app, /_storeCoursesPromise/);
});

test('course navigation reuses loaded exam and topic data and defers off-screen card paint', () => {
  assert.match(app, /if \(!STATE\.exams\[STATE\.courseId\]\)/);
  assert.match(app, /courseId === _loadedCourseTopicNamesId/);
  assert.match(css, /content-visibility: auto/);
  assert.match(css, /contain-intrinsic-size: auto 360px/);
});
