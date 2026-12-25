// Client side of the optional MC_API_TOKEN gate (src/lib/api-token-auth.ts)
// for this repo's Node scripts. Keep the rules here in step with that file;
// tests/api-token-auth.test.ts checks that both agree.
const crypto = require('node:crypto');

const SESSION_COOKIE = 'mck_session';
const SESSION_LABEL = 'mck-session-v1';

function readApiToken(env = process.env) {
  const raw = typeof env.MC_API_TOKEN === 'string' ? env.MC_API_TOKEN.trim() : '';
  return raw || null;
}

function isLoopbackHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1') return true;
  return /^127(\.\d{1,3}){3}$/.test(host);
}

// The token goes only over https, or to this machine over plain http.
function mayCarryApiToken(target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

function apiTokenHeaders(target, env = process.env) {
  const token = readApiToken(env);
  if (!token || !mayCarryApiToken(target)) return {};
  return { Authorization: `Bearer ${token}` };
}

function sessionCookieValue(token) {
  return crypto.createHmac('sha256', token).update(SESSION_LABEL).digest('hex');
}

// A Playwright cookie for the app at baseUrl, or null when auth is off or the
// address may not carry the token.
function sessionCookieFor(baseUrl, env = process.env) {
  const token = readApiToken(env);
  if (!token || !mayCarryApiToken(baseUrl)) return null;
  const url = new URL(baseUrl);
  return {
    name: SESSION_COOKIE,
    value: sessionCookieValue(token),
    domain: url.hostname,
    path: '/',
    httpOnly: true,
    secure: url.protocol === 'https:',
    sameSite: 'Strict',
  };
}

module.exports = {
  SESSION_COOKIE,
  apiTokenHeaders,
  mayCarryApiToken,
  readApiToken,
  sessionCookieFor,
  sessionCookieValue,
};
