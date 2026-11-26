// Public suffixes that are two labels long, where the registrable domain
// is the last *three* labels (bbc.co.uk, not co.uk). Not the full Public
// Suffix List (no dependency for it), just the common country-code second
// levels plus hosting suffixes whose subdomains belong to unrelated owners.
const TWO_LABEL_SUFFIXES = new Set([
  // UK, Australia, New Zealand, Japan, Brazil, India, South Africa, ...
  ...['co', 'org', 'ac', 'gov', 'me', 'net', 'ltd', 'plc', 'sch'].map((sld) => `${sld}.uk`),
  ...['com', 'net', 'org', 'edu', 'gov', 'asn', 'id'].map((sld) => `${sld}.au`),
  ...['co', 'org', 'net', 'ac', 'govt', 'school', 'geek', 'gen', 'kiwi'].map((sld) => `${sld}.nz`),
  ...['co', 'ne', 'or', 'ac', 'go', 'ed', 'gr', 'lg'].map((sld) => `${sld}.jp`),
  ...['com', 'net', 'org', 'gov', 'edu'].map((sld) => `${sld}.br`),
  ...['co', 'net', 'org', 'gen', 'firm', 'ind', 'ac', 'edu', 'gov'].map((sld) => `${sld}.in`),
  ...['co', 'org', 'net', 'ac', 'gov', 'web'].map((sld) => `${sld}.za`),
  ...['com', 'net', 'org', 'edu', 'gov'].map((sld) => `${sld}.mx`),
  ...['com', 'net', 'org', 'edu', 'gov'].map((sld) => `${sld}.ar`),
  ...['com', 'net', 'org', 'edu', 'gov'].map((sld) => `${sld}.cn`),
  ...['com', 'net', 'org', 'edu', 'gov', 'idv'].map((sld) => `${sld}.tw`),
  ...['com', 'net', 'org', 'edu', 'gov', 'idv'].map((sld) => `${sld}.hk`),
  ...['com', 'net', 'org', 'edu', 'gov'].map((sld) => `${sld}.sg`),
  ...['com', 'net', 'org', 'edu', 'gov'].map((sld) => `${sld}.tr`),
  ...['co', 'or', 'ne', 'ac', 'go', 're'].map((sld) => `${sld}.kr`),
  ...['co', 'or', 'ac', 'go'].map((sld) => `${sld}.id`),
  ...['co', 'org', 'ac', 'gov', 'muni'].map((sld) => `${sld}.il`),
  ...['com', 'net', 'org'].map((sld) => `${sld}.es`),
  ...['com', 'net', 'org', 'edu'].map((sld) => `${sld}.pl`),
  'github.io',
  'gitlab.io',
  'herokuapp.com',
  'netlify.app',
  'vercel.app',
  'pages.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
  'azurewebsites.net',
  'cloudfront.net',
  'blogspot.com',
]);

function rootDomain(hostname) {
  const parts = hostname.split('.');
  if (parts.length <= 2) return hostname;
  const labels = TWO_LABEL_SUFFIXES.has(parts.slice(-2).join('.')) ? 3 : 2;
  return parts.slice(-labels).join('.');
}

// Hostnames that look like a third-party identity provider (accounts.
// google.com, login.microsoftonline.com, ...) even on a root domain
// completely unrelated to the app itself — covers federated/SSO sign-in.
const AUTH_SUBDOMAIN_PATTERN = /^(accounts|login|signin|auth|sso|id)\./i;

// Company-specific SSO tenants (yourcompany.okta.com, yourcompany.
// onelogin.com, a custom Auth0/PingIdentity/Azure AD domain, ...) give no
// hostname hint at all — the "auth" part of the name is on a subdomain
// AUTH_SUBDOMAIN_PATTERN doesn't own. OAuth2/OIDC and SAML requests are
// standardized protocols, though, so the URL *shape* (an /authorize or
// /oauth2/... path, or client_id/response_type/SAMLRequest query params)
// is a reliable tell regardless of which vendor's domain is behind it.
function looksLikeAuthFlow(parsedUrl) {
  if (AUTH_SUBDOMAIN_PATTERN.test(parsedUrl.hostname)) return true;
  if (/\/(oauth2?|saml2?|sso|authorize)(\/|$)/i.test(parsedUrl.pathname)) return true;
  const params = parsedUrl.searchParams;
  if (params.has('client_id') || params.has('response_type') || params.has('SAMLRequest')) return true;
  return false;
}

// The root domain a URL belongs to, or null for anything that isn't a
// regular web page (about:blank, view-source:, a malformed string, ...).
function siteOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return rootDomain(parsed.hostname);
  } catch {
    return null;
  }
}

module.exports = { rootDomain, siteOf, AUTH_SUBDOMAIN_PATTERN, looksLikeAuthFlow };
