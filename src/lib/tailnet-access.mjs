// Opt-in access over a private Tailscale network (tailnet).
//
// MCK has no sign-in of its own and exposes write actions, so it is meant to
// listen on 127.0.0.1 only. Tailscale Serve on the same machine (tailnet only,
// never Funnel) can proxy https://<machine>.<tailnet>.ts.net:<port> to it and
// adds a `Tailscale-User-Login` header naming the tailnet user (Serve removes
// any copy the client sent). This module decides, for each request, whether
// such a proxied request may reach the app:
//
// - MCK_TAILNET_HOSTS unset or empty: nothing changes, every request passes
//   exactly as before this module existed.
// - MCK_TAILNET_HOSTS set: the listed hostnames are added to Next's
//   allowedDevOrigins (next.config.mjs), and a request whose Host is listed
//   must carry a Tailscale-User-Login listed in MCK_TAILNET_LOGINS and must
//   not be cross-site (CSRF). Loopback requests (Host localhost / 127.0.0.1)
//   are not affected.
// - Any malformed entry in either setting disables tailnet access: requests
//   that look like they came through Tailscale are refused, loopback requests
//   still pass.
//
// Plain JavaScript so next.config.mjs (not compiled) and src/proxy.ts share it.

export const TAILNET_HOSTS_ENV = 'MCK_TAILNET_HOSTS';
export const TAILNET_LOGINS_ENV = 'MCK_TAILNET_LOGINS';

export const TAILSCALE_LOGIN_HEADER = 'tailscale-user-login';
const TAILSCALE_FUNNEL_HEADER = 'tailscale-funnel-request';

// <machine>.<tailnet>.ts.net: DNS labels only, no port, no wildcard, no scheme.
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const TAILNET_HOST_PATTERN = new RegExp(`^${LABEL}(?:\\.${LABEL})+\\.ts\\.net$`);
// A Tailscale login name: user@domain or user@github and the like.
const LOGIN_PATTERN = /^[^\s@,]+@[^\s@,]+$/;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * @typedef {{ state: 'unset' } | { state: 'invalid', error: string } | { state: 'ok', values: string[] }} ListSetting
 */

/**
 * @param {string | undefined} raw
 * @param {string} name
 * @param {(entry: string) => boolean} valid
 * @param {(entry: string) => string} normalize
 * @returns {ListSetting}
 */
function parseList(raw, name, valid, normalize) {
  const text = (raw ?? '').trim();
  if (!text) return { state: 'unset' };
  const values = [];
  for (const piece of text.split(',')) {
    const entry = piece.trim();
    if (!entry) continue;
    if (!valid(entry)) {
      return {
        state: 'invalid',
        error: `${name} entry ${JSON.stringify(entry.slice(0, 80))} is not valid; tailnet access is disabled.`,
      };
    }
    const value = normalize(entry);
    if (!values.includes(value)) values.push(value);
  }
  return values.length ? { state: 'ok', values } : { state: 'unset' };
}

/**
 * MCK_TAILNET_HOSTS: exact `<machine>.<tailnet>.ts.net` hostnames, comma separated.
 * @param {string | undefined} raw
 * @returns {ListSetting}
 */
export function parseTailnetHosts(raw) {
  return parseList(
    raw,
    TAILNET_HOSTS_ENV,
    (entry) => entry.length <= 253 && TAILNET_HOST_PATTERN.test(entry.toLowerCase()),
    (entry) => entry.toLowerCase(),
  );
}

/**
 * MCK_TAILNET_LOGINS: exact Tailscale-User-Login values, comma separated.
 * @param {string | undefined} raw
 * @returns {ListSetting}
 */
export function parseTailnetLogins(raw) {
  return parseList(raw, TAILNET_LOGINS_ENV, (entry) => entry.length <= 320 && LOGIN_PATTERN.test(entry), (entry) => entry);
}

/**
 * The tailnet hostnames to add to Next's allowedDevOrigins: the parsed list,
 * or nothing when the setting is unset or malformed.
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function tailnetDevOrigins(env) {
  const hosts = parseTailnetHosts(env[TAILNET_HOSTS_ENV]);
  return hosts.state === 'ok' ? hosts.values : [];
}

/**
 * @typedef {{ hosts: ListSetting, logins: ListSetting }} TailnetAccessConfig
 */

/**
 * @param {Record<string, string | undefined>} env
 * @returns {TailnetAccessConfig}
 */
export function readTailnetAccessConfig(env) {
  return {
    hosts: parseTailnetHosts(env[TAILNET_HOSTS_ENV]),
    logins: parseTailnetLogins(env[TAILNET_LOGINS_ENV]),
  };
}

/**
 * Hostname of a Host header (port and IPv6 brackets dropped), lower case, or ''.
 * @param {string | null | undefined} value
 */
export function hostnameOf(value) {
  const text = (value ?? '').trim().toLowerCase();
  if (!text) return '';
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    return end > 0 ? text.slice(0, end + 1) : '';
  }
  const colon = text.indexOf(':');
  return colon === -1 ? text : text.slice(0, colon);
}

/**
 * @typedef {{ get(name: string): string | null }} HeaderLookup
 * @typedef {{ method: string, headers: HeaderLookup }} RequestLike
 * @typedef {{ allowed: true } | { allowed: false, status: number, reason: string }} TailnetDecision
 */

/** @param {number} status @param {string} reason @returns {TailnetDecision} */
const refuse = (status, reason) => ({ allowed: false, status, reason });
/** @type {TailnetDecision} */
const ALLOW = { allowed: true };

/**
 * True when the request is not cross-site: an unsafe method needs an Origin
 * naming this Host (or no Origin at all, which only non-browser clients send),
 * and no browser request may be cross-site or same-site except a plain
 * top-level GET navigation (a link or a typed address).
 * @param {RequestLike} request
 * @param {string} host  the Host header as sent, port included
 */
function sameOriginEnough(request, host) {
  const method = request.method.toUpperCase();
  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  const fetchMode = request.headers.get('sec-fetch-mode')?.trim().toLowerCase();
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
    if (!(method === 'GET' && fetchMode === 'navigate')) return false;
  }
  if (SAFE_METHODS.has(method)) return true;

  const origin = request.headers.get('origin');
  if (origin === null) return fetchSite === undefined || fetchSite === 'same-origin';
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.host.toLowerCase() === host.trim().toLowerCase();
  } catch {
    return false; // includes the literal "null" an opaque origin sends
  }
}

/**
 * Whether a request may reach the app.
 * @param {RequestLike} request
 * @param {TailnetAccessConfig} config
 * @returns {TailnetDecision}
 */
export function evaluateTailnetRequest(request, config) {
  if (config.hosts.state === 'unset') return ALLOW;

  const host = request.headers.get('host') ?? '';
  const hostname = hostnameOf(host);
  const login = request.headers.get(TAILSCALE_LOGIN_HEADER);
  const viaTailscale =
    hostname.endsWith('.ts.net') || login !== null || request.headers.get(TAILSCALE_FUNNEL_HEADER) !== null;

  if (config.hosts.state === 'invalid') {
    return viaTailscale ? refuse(403, config.hosts.error) : ALLOW;
  }

  if (!config.hosts.values.includes(hostname)) {
    return viaTailscale
      ? refuse(403, `Host is not listed in ${TAILNET_HOSTS_ENV}.`)
      : ALLOW;
  }

  if (request.headers.get(TAILSCALE_FUNNEL_HEADER) !== null) {
    return refuse(403, 'Requests through Tailscale Funnel are refused; use tailnet-only Serve.');
  }
  if (config.logins.state === 'invalid') return refuse(403, config.logins.error);
  if (config.logins.state === 'unset') {
    return refuse(403, `${TAILNET_LOGINS_ENV} is not set; tailnet requests are refused.`);
  }
  if (!login || !config.logins.values.includes(login.trim())) {
    return refuse(403, `Tailscale user is not listed in ${TAILNET_LOGINS_ENV}.`);
  }
  if (!sameOriginEnough(request, host)) {
    return refuse(403, 'Cross-site request refused.');
  }
  return ALLOW;
}
