'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const admin = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
const edge = fs.readFileSync(path.join(__dirname, '..', 'netlify', 'edge-functions', 'parse-exam.js'), 'utf8');

test('AI output schema supports American questions and provenance', () => {
  assert.match(edge, /multiple-choice/);
  assert.match(edge, /correctOptionIndex/);
  assert.match(edge, /sourcePages/);
  assert.match(edge, /confidence/);
});

test('normalization preserves AI question type and confidence', () => {
  assert.match(admin, /type: q\.type === 'multiple-choice'/);
  assert.match(admin, /options: Array\.isArray\(q\.options\)/);
  assert.match(admin, /parseConfidence/);
  assert.match(admin, /sourcePages/);
});

test('vision parser renders higher-resolution overlapping chunks', () => {
  assert.match(admin, /const scale\s*=\s*2\.75/);
  assert.match(admin, /overlapPages = 1/);
  assert.match(admin, /const step = Math\.max\(1, pagesPerChunk - overlapPages\)/);
});

test('low-confidence AI fields receive admin review markers', () => {
  assert.match(admin, /pq-card.*pq-review/);
  assert.match(admin, /parse-confidence-badge/);
  assert.match(admin, /ביטחון חילוץ נמוך/);
});
