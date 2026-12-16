'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { DEFAULT_COURSE, normalizeOption, publicCourse } = require('../netlify/functions/store-courses.js');

test('store catalog exposes active courses and active purchase options', () => {
  const course = publicCourse(DEFAULT_COURSE);
  assert.equal(course.title, 'אלגברה לינארית 1א');
  assert.equal(course.options.length, 1);
  assert.equal(course.options[0].price, 99);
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

test('purchase UI contains all five Grow checkout fields and Terms checkbox', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
  ['pc-first-name', 'pc-last-name', 'pc-phone', 'pc-country', 'pc-email', 'pc-terms']
    .forEach(id => assert.match(source, new RegExp(id)));
  assert.match(source, /מעבר לתשלום/);
  assert.match(source, /disabled/);
  assert.match(source, /signInAnonymously/);
});

test('admin purchase management is backed by store_courses', () => {
  const adminSource = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  assert.match(htmlSource, /ניהול רכישות וקורסים/);
  assert.match(adminSource, /collection\('store_courses'\)/);
  assert.match(adminSource, /saveStoreCourse/);
  assert.match(adminSource, /moveStoreCourse/);
  assert.match(adminSource, /toggleStoreCourse/);
});
