'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');

test('login panel has no guest entry or top auth header', () => {
  const start = source.indexOf('function renderAuth()');
  const end = source.indexOf('function switchTab(', start);
  const authMarkup = source.slice(start, end);
  assert.doesNotMatch(authMarkup, /המשך כאורח/);
  assert.doesNotMatch(authMarkup, /auth-navbar/);
  assert.doesNotMatch(authMarkup, /<a href="\/purchases">רכישות<\/a>/);
});

test('anonymous checkout remains available in purchase flow', () => {
  assert.match(source, /auth\.signInAnonymously\(\)/);
  assert.doesNotMatch(source, /function doGuestLogin/);
});
