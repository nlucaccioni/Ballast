const test = require('node:test');
const assert = require('node:assert/strict');
const { rootDomain, siteOf, looksLikeAuthFlow } = require('../src/main/url-utils');

test('rootDomain keeps the last two labels of an ordinary hostname', () => {
  assert.equal(rootDomain('mail.google.com'), 'google.com');
  assert.equal(rootDomain('app.slack.com'), 'slack.com');
  assert.equal(rootDomain('google.com'), 'google.com');
  assert.equal(rootDomain('localhost'), 'localhost');
});

test('rootDomain keeps three labels under a two-label public suffix', () => {
  assert.equal(rootDomain('www.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(rootDomain('bbc.co.uk'), 'bbc.co.uk');
  assert.equal(rootDomain('shop.example.com.au'), 'example.com.au');
  assert.equal(rootDomain('someone.github.io'), 'someone.github.io');
});

test('rootDomain keeps unrelated sites under the same suffix apart', () => {
  assert.notEqual(rootDomain('www.bbc.co.uk'), rootDomain('www.amazon.co.uk'));
  assert.notEqual(rootDomain('alice.github.io'), rootDomain('bob.github.io'));
});

test('siteOf returns the root domain for web pages and null otherwise', () => {
  assert.equal(siteOf('https://mail.google.com/mail/u/0/#inbox'), 'google.com');
  assert.equal(siteOf('http://www.bbc.co.uk/news'), 'bbc.co.uk');
  assert.equal(siteOf('about:blank'), null);
  assert.equal(siteOf('file:///C:/Users/'), null);
  assert.equal(siteOf('not a url'), null);
});

test('looksLikeAuthFlow spots identity-provider hosts', () => {
  assert.equal(looksLikeAuthFlow(new URL('https://accounts.google.com/v3/signin')), true);
  assert.equal(looksLikeAuthFlow(new URL('https://login.microsoftonline.com/common')), true);
});

test('looksLikeAuthFlow spots OAuth/SAML-shaped URLs on any host', () => {
  assert.equal(looksLikeAuthFlow(new URL('https://acme.okta.com/oauth2/v1/authorize')), true);
  assert.equal(looksLikeAuthFlow(new URL('https://acme.example.com/x?client_id=abc')), true);
  assert.equal(looksLikeAuthFlow(new URL('https://idp.example.com/sso?SAMLRequest=xyz')), true);
});

test('looksLikeAuthFlow leaves ordinary pages alone', () => {
  assert.equal(looksLikeAuthFlow(new URL('https://www.figma.com/files/recent')), false);
  assert.equal(looksLikeAuthFlow(new URL('https://app.slack.com/client/T123')), false);
});
