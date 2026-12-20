'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');

test('all site pages expose the shared favicon', () => {
  for (const file of ['index.html', 'admin.html', 'research.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/);
  }
  assert.match(fs.readFileSync(path.join(root, 'favicon.svg'), 'utf8'), /<svg/);
});

test('admin can upload and remove the public site favicon', () => {
  const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
  const admin = fs.readFileSync(path.join(root, 'admin.js'), 'utf8');
  const config = fs.readFileSync(path.join(root, 'firebase-config.js'), 'utf8');
  const firestoreRules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  const storageRules = fs.readFileSync(path.join(root, 'storage.rules'), 'utf8');

  assert.match(adminHtml, /favicon-file-input/);
  assert.match(admin, /uploadSiteFavicon/);
  assert.match(admin, /removeSiteFavicon/);
  assert.match(admin, /site-branding\/favicon-/);
  assert.match(config, /site_branding/);
  assert.match(config, /applySiteFavicon/);
  assert.match(firestoreRules, /docId == 'site_branding'/);
  assert.match(storageRules, /site-branding/);
});
