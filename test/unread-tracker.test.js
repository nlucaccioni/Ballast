const test = require('node:test');
const assert = require('node:assert/strict');
const { titleCount } = require('../src/main/unread-tracker');

test('reads a count right after the first title segment (Gmail)', () => {
  assert.equal(titleCount('Inbox (3) - someone@gmail.com - Gmail'), 3);
  assert.equal(titleCount('Work (12) - someone@gmail.com - Gmail'), 12);
});

test('reads a count leading the title', () => {
  assert.equal(titleCount('(5) WhatsApp'), 5);
  assert.equal(titleCount('(12) Discord | #general'), 12);
});

test('reads counts with thousands separators', () => {
  assert.equal(titleCount('Inbox (1,234) - someone@gmail.com - Gmail'), 1234);
  assert.equal(titleCount('(1.024) WhatsApp'), 1024);
});

test('returns null when the title shows no count', () => {
  assert.equal(titleCount('Inbox - someone@gmail.com - Gmail'), null);
  assert.equal(titleCount('Slack'), null);
  assert.equal(titleCount(''), null);
  assert.equal(titleCount(undefined), null);
});

test('ignores a parenthesized number in the middle of a title', () => {
  assert.equal(titleCount('Q3 (2025) planning'), null);
  assert.equal(titleCount('Re: budget (v2) draft'), null);
});
