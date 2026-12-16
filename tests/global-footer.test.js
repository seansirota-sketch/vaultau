'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
const cssSource = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');
const netlifySource = fs.readFileSync(path.join(__dirname, '..', 'netlify.toml'), 'utf8');

test('global footer includes only the direct Terms link and disclaimer', () => {
  assert.match(appSource, /תקנון ותנאי שימוש/);
  assert.match(appSource, /© VaultAU — מיזם עצמאי של סטודנטים, אינו פועל מטעם אוניברסיטת תל אביב\./);
  const footer = appSource.match(/function renderGlobalFooter\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.doesNotMatch(footer, /053-4218878|vaultau\.support@gmail\.com|רמה 2/);
});

test('footer is enforced on dynamic authenticated and guest pages', () => {
  assert.match(appSource, /MutationObserver\(ensureGlobalFooter\)/);
  assert.match(appSource, /href="\/terms" target="_blank" rel="noopener noreferrer"/);
  assert.match(netlifySource, /from = "\/terms"/);
});

test('footer styling is compact, RTL, and responsive', () => {
  assert.match(cssSource, /\.site-footer \{/);
  assert.match(cssSource, /direction: rtl/);
  assert.match(cssSource, /flex-wrap: wrap/);
});
