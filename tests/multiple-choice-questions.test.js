'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const adminSource = fs.readFileSync(path.join(__dirname, '..', 'admin.js'), 'utf8');
const studentSource = fs.readFileSync(path.join(__dirname, '..', 'course.js'), 'utf8');
const configSource = fs.readFileSync(path.join(__dirname, '..', 'firebase-config.js'), 'utf8');

test('admin supports creating and editing American questions', () => {
  assert.match(adminSource, /function addAmericanQuestion/);
  assert.match(adminSource, /type: 'multiple-choice'/);
  assert.match(adminSource, /renderMultipleChoiceEditor/);
  assert.match(adminSource, /correctOptionIndex/);
});

test('American question answers are persisted with the exam', () => {
  assert.match(adminSource, /type:\s+q\.type === 'multiple-choice'/);
  assert.match(adminSource, /options: q\.type === 'multiple-choice'/);
  assert.match(adminSource, /correctOptionIndex: q\.type === 'multiple-choice'/);
});

test('student can check and clear saved American answers', () => {
  assert.match(studentSource, /function checkMultipleChoiceAnswer/);
  assert.match(studentSource, /function resetMultipleChoiceAnswer/);
  assert.match(studentSource, /function selectMultipleChoiceAnswer/);
  assert.match(studentSource, /בדוק תשובה/);
  assert.match(studentSource, /מחק תשובה/);
});

test('user answer state is allowed by the shared save helper', () => {
  assert.match(configSource, /'multipleChoiceAnswers'/);
});
