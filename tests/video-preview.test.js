'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const course = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
const admin = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');

test('premium video preview uses Bunny player events and a cutoff', () => {
  assert.match(course, /loadBunnyPlayerJs/);
  assert.match(course, /timeupdate/);
  assert.match(course, /previewSeconds/);
  assert.match(course, /video-preview-paywall/);
  assert.match(course, /shouldShowVideoLock/);
  assert.match(course, /previewSeconds <= 0/);
  assert.doesNotMatch(course, /accessTier === 'premium' && previewSeconds === 0 && !isPremiumUnlockedForCourse/);
  assert.ok(course.indexOf('function isVideoPreviewLimited') < course.indexOf('function formatMathText'));
});

test('admin can configure free preview minutes', () => {
  assert.match(admin, /vaa-preview-minutes/);
  assert.match(course, /va-preview-minutes/);
  assert.match(admin, /previewSeconds: Math\.round\(previewMinutes \* 60\)/);
  assert.match(course, /previewSeconds: Math\.round\(previewMinutes \* 60\)/);
  assert.match(admin, /existing\.previewSeconds \?\? 0/);
  assert.match(course, /existing\.previewSeconds \?\? 0/);
});

test('premium preview paywall has visible purchase CTA', () => {
  assert.match(css, /\.video-preview-paywall/);
  assert.match(course, /רכישת פרימיום/);
});

test('videos tab filters free access and multiple lecturers', () => {
  assert.match(course, /function isVideoFreeToWatch/);
  assert.match(course, /input\[name="vt-lecturer"\]:checked/);
  assert.match(course, /selectedLecturers\.size/);
  assert.match(course, /meta\.hasFreeVideo/);
  assert.match(course, /getExamLecturerNames/);
  assert.match(css, /\.vt-lecturer-options/);
});
