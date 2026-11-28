'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

test('guest access is behind one temporary switch', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
  const switches = source.match(/REVIEWER_GUEST_ACCESS_ENABLED/g) || [];
  assert.match(source, /const REVIEWER_GUEST_ACCESS_ENABLED = true;/);
  assert.ok(switches.length >= 4, 'guest rendering and authentication should share the switch');
  assert.match(source, /המשך כאורח/);
  assert.doesNotMatch(source, /המשך כאורח לצורכי בדיקה/);
});

test('university email restriction remains unchanged', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
  const verificationSource = fs.readFileSync(
    path.join(__dirname, '..', 'netlify', 'functions', 'send-verification-email.js'),
    'utf8'
  );
  assert.match(source, /ALLOWED_EMAIL_DOMAIN = 'mail\.tau\.ac\.il'/);
  assert.match(verificationSource, /ALLOWED_DOMAIN = 'mail\.tau\.ac\.il'/);
});
