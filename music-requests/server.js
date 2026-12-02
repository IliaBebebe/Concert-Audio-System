'use strict';

const http = require('node:http');
const { isIP } = require('node:net');
const path = require('node:path');
const { readFileSync, mkdirSync } = require('node:fs');
const { RequestsStore, RequestError, requireValue, token } = require('./store.js');
const { createTrackSuggestions } = require('./suggestions.js');

const PRODUCTION_ORIGIN = 'https://music.rexcorp.space';
const API = '/api/v1';
const ID = /^[A-Za-z0-9_-]{16,64}$/;
const SECRET = /^[A-Za-z0-9_-]{32}$/;
const INSTALLATION_KEY = /^cas_[A-Za-z0-9_-]{32}$/;
const GUEST_ID = /(?:^|;\s*)__Host-cas_guest=([A-Za-z0-9_-]{32})(?:;|$)/;
const DAY = 86_400_000;
const FRONTEND = path.join(__dirname, 'public');
const ASSETS = new Map([
  ['/guest.css', ['guest.css', 'text/css; charset=utf-8']],
  ['/guest.js', ['guest.js', 'text/javascript; charset=utf-8']]
]);

function send(res, status, value, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    ...headers
  });
  res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
}

function serveAsset(res, asset) {
  send(res, 200, readFileSync(path.join(FRONTEND, asset[0])), {
    'Content-Type': asset[1],
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  });
}

async function readJson(req, limit = 12_288) {
  requireValue(req.headers['content-type']?.split(';')[0] === 'application/json', 415, 'json_required');
  requireValue(!req.headers['content-length'] || Number(req.headers['content-length']) <= limit, 413, 'body_too_large');
  const chunks = [];
  let size = 0;
  // Keep the connection available for the 413 response when a chunked body exceeds its limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new RequestError(413, 'body_too_large');
    }
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError(400, 'invalid_json'); }
  requireValue(value && typeof value === 'object' && !Array.isArray(value), 400, 'invalid_data');
  return value;
}

function string(value, length, optional = false) {
  if (optional && (value === undefined || value === null)) return '';
  requireValue(typeof value === 'string' && value.length <= length, 400, 'invalid_data');
  const text = value.trim();
  requireValue((optional || text.length > 0) && !/[\u0000-\u001F\u007F]/.test(text), 400, 'invalid_data');
  return text;
}

function id(value) {
  requireValue(typeof value === 'string' && ID.test(value), 400, 'invalid_data');
  return value;
}

function choice(value, options) {
  requireValue(options.includes(value), 400, 'invalid_data');
  return value;
}

function integer(value, minimum, maximum) {
  requireValue(Number.isSafeInteger(value) && value >= minimum && value <= maximum, 400, 'invalid_data');
  return value;
}

function items(value, max, validate) {
  requireValue(Array.isArray(value) && value.length <= max, 400, 'invalid_data');
  return value.map(item => {
    requireValue(item && typeof item === 'object' && !Array.isArray(item), 400, 'invalid_data');
    return validate(item);
  });
}

function uniqueIds(value) {
  requireValue(new Set(value.map(item => item.id)).size === value.length, 400, 'invalid_data');
  return value;
}

function eventSettings(body, now) {
  return { title: string(body.title, 100), mode: choice(body.mode, ['code', 'browser', 'ip']),
    quota: integer(body.quota, 1, 2), maxPending: integer(body.maxPending, 1, 200),
    showNowPlaying: body.showNowPlaying === undefined ? true : choice(body.showNowPlaying, [true, false]),
    endsAt: integer(body.endsAt, now + 60_000, now + 2 * DAY) };
}

function syncData(body) {
  const queue = body.queue === undefined ? undefined : uniqueIds(items(body.queue, 2_000, item => ({
    id: id(item.id), deck: choice(item.deck, ['A', 'B']),
    position: item.position === null ? null : integer(item.position, 1, 2_000)
  })));
  const playback = items(body.playback, 250, item => {
    const playId = id(item.playId);
    const kind = choice(item.kind, ['start', 'pause', 'resume', 'finish']);
    if (kind === 'start') return { playId, kind, title: string(item.title, 160), artist: string(item.artist, 120, true),
      requestId: item.requestId ? id(item.requestId) : null };
    if (kind === 'finish') return { playId, kind, outcome: choice(item.outcome, ['played', 'interrupted']) };
    return { playId, kind };
  });
  return { queue, playback, revision: integer(body.revision, 0, Number.MAX_SAFE_INTEGER) };
}

function createRateLimiter(now) {
  const counters = new Map();
  let window = 0;
  return (key, max) => {
    const minute = Math.floor(now() / 60_000);
    if (minute !== window) {
      counters.clear();
      window = minute;
    }
    const count = counters.get(key) || 0;
    requireValue(count < max && (count > 0 || counters.size < 30_000), 429, 'rate_limited');
    counters.set(key, count + 1);
  };
}

function clientIp(req, trustProxy) {
  const remote = req.socket.remoteAddress?.replace(/^::ffff:/, '');
  if (!trustProxy) return isIP(remote || '') ? remote : null;
  const forwarded = req.headers['x-cas-client-ip'];
  return remote === '127.0.0.1' && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : null;
}

function browserSession(req, res, origin) {
  const previous = GUEST_ID.exec(req.headers.cookie || '')?.[1];
  if (previous) return previous;
  const browser = token();
  // Secure cookies also work on the loopback origin used for a local rehearsal.
  const age = origin === PRODUCTION_ORIGIN ? 3 * DAY / 1000 : DAY / 1000;
  res.setHeader('Set-Cookie', `__Host-cas_guest=${browser}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`);
  return browser;
}

function createRequestsServer({ store, origin = PRODUCTION_ORIGIN, trustProxy = false,
  suggestTracks = createTrackSuggestions() }) {
  const rate = createRateLimiter(store.now);

  async function guest(req, res, pathname, searchParams, ip) {
    const match = /^\/api\/v1\/events\/([A-Za-z0-9_-]{16})\/(view|catalogue|suggestions|redeem|requests)$/.exec(pathname);
    requireValue(match, 404, 'not_found');
    const [, eventId, action] = match;
    const isPost = action === 'redeem' || action === 'requests';
    requireValue(req.method === (isPost ? 'POST' : 'GET'), 405, 'method');
    const address = ip || req.socket.remoteAddress;
    if (action === 'catalogue') {
      const event = store.event(eventId);
      rate(`catalogue:${eventId}:${address}`, 1_200);
      const query = string(searchParams.get('q'), 100, true);
      const page = integer(Number(searchParams.get('page') || 0), 0, 100);
      return send(res, 200, store.searchCatalogue(event, query, page));
    }
    if (isPost) requireValue(req.headers.origin === origin, 403, 'origin_required');
    const body = isPost ? await readJson(req) : null;
    const event = store.event(eventId);
    const browser = browserSession(req, res, origin);
    if (action === 'view') {
      rate(`view:${eventId}:${address}`, 6_000);
      return send(res, 200, store.publicView(event, browser, ip));
    }
    const namespace = store.key(eventId, 'rate', browser);
    if (action === 'suggestions') {
      rate(`suggestions:${eventId}:${namespace}`, 45);
      rate(`suggestions:${eventId}:${address}`, 1_200);
      const query = string(searchParams.get('q'), 100, true);
      const available = store.availability(event) === 'open' && store.remaining(eventId, store.identity(event, browser, ip)) > 0;
      return send(res, 200, { tracks: available ? await suggestTracks(query) : [] });
    }
    if (action === 'redeem') {
      rate(`code:${eventId}:${namespace}`, 8);
      rate(`code:${eventId}:${address}`, 450);
      rate(`code:${eventId}`, 1_500);
      requireValue(event.closed_at === null || store.now() - event.closed_at <= DAY, 409, 'closed');
      store.redeem(event, browser, string(body.code, 32));
      return send(res, 200, store.publicView(event, browser, ip));
    }
    rate(`submit:${eventId}:${namespace}`, 12);
    rate(`submit:${eventId}:${address}`, 450);
    const input = { key: id(body.key), trackId: body.trackId == null ? null : id(body.trackId) };
    if (!input.trackId) {
      input.title = string(body.title, 160);
      input.artist = string(body.artist, 120, true);
    }
    return send(res, 200, { request: store.submit(event, browser, ip, input), ...store.publicView(event, browser, ip) });
  }

  async function operator(req, res, pathname, ip) {
    requireValue(req.method === 'GET' || req.method === 'POST', 405, 'method');
    if (pathname === `${API}/cas/pair` && req.method === 'POST') {
      rate(`pair:${ip || req.socket.remoteAddress}`, 16);
      rate('pair', 100);
      const body = await readJson(req);
      return send(res, 200, store.pair(string(body.code, 48)));
    }
    const credential = req.headers.authorization?.replace(/^Bearer /, '');
    const automatic = INSTALLATION_KEY.test(credential);
    requireValue(req.headers.authorization?.startsWith('Bearer ') && (automatic || SECRET.test(credential)), 401, 'operator_auth');
    const allowEnrollment = automatic && pathname === `${API}/cas/events` && req.method === 'POST';
    const owner = store.installationOwner(credential);
    if (owner) rate(`cas:${owner}`, 240);
    else {
      requireValue(allowEnrollment, 401, 'operator_auth');
      rate(`enroll:${ip || req.socket.remoteAddress}`, 12);
      rate('enroll', 120);
    }
    if (pathname === `${API}/cas/events`) {
      if (req.method === 'GET') return send(res, 200, { events: store.listEvents(owner) });
      const settings = eventSettings(await readJson(req), store.now());
      return send(res, 201, store.createEvent(credential, settings, allowEnrollment));
    }

    const match = /^\/api\/v1\/cas\/events\/([A-Za-z0-9_-]{16})\/(attach|control|display|catalogue|sync|issue-codes|codes|change-code|decide)$/.exec(pathname);
    requireValue(match, 404, 'not_found');
    const [, eventId, action] = match;
    requireValue(req.method === (action === 'codes' ? 'GET' : 'POST'), 405, 'method');
    const body = action === 'codes' ? null : await readJson(req, action === 'catalogue' || action === 'sync' ? 2_097_152 : undefined);
    const event = store.event(eventId, owner);
    if (action === 'attach') return send(res, 200, store.attach(event));
    requireValue(req.headers['x-cas-lease'] === event.lease, 409, 'lease_changed');
    if (action === 'sync') return send(res, 200, store.sync(event, syncData(body)));
    if (action === 'control') return send(res, 200, { event: store.control(event, choice(body.action, ['open', 'pause', 'close'])) });
    requireValue(event.state !== 'closed', 409, 'closed');
    switch (action) {
      case 'display':
        return send(res, 200, { event: store.setPlaybackVisibility(event, choice(body.showNowPlaying, [true, false])) });
      case 'catalogue':
        return send(res, 200, store.publishCatalogue(event, uniqueIds(items(body.tracks, 2_000, track => ({
          id: id(track.id), title: string(track.title, 160), artist: string(track.artist, 120, true)
        })))));
      case 'issue-codes':
        return send(res, 200, { codes: store.issueCodes(event, integer(body.count, 1, 250), integer(body.quota, 1, 2)) });
      case 'codes': return send(res, 200, { codes: store.codes(event) });
      case 'change-code': return send(res, 200, store.changeCode(event, id(body.id), choice(body.action, ['revoke', 'replace'])));
      case 'decide': return send(res, 200, { request: store.decide(event, id(body.id),
        choice(body.action, ['prepare', 'attention', 'restore', 'reject', 'refund']), string(body.reason, 30, true)) });
    }
  }

  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8_192 }, (req, res) => {
    async function route() {
      const { pathname, searchParams } = new URL(req.url, origin);
      if (pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) return send(res, 200, { status: 'ok' });
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (pathname === '/' || /^\/e\/[A-Za-z0-9_-]{16}\/?$/.test(pathname))
          return serveAsset(res, ['index.html', 'text/html; charset=utf-8']);
        if (ASSETS.has(pathname)) return serveAsset(res, ASSETS.get(pathname));
      }
      const ip = clientIp(req, trustProxy);
      if (pathname.startsWith(`${API}/events/`)) return guest(req, res, pathname, searchParams, ip);
      if (pathname.startsWith(`${API}/cas/`)) return operator(req, res, pathname, ip);
      throw new RequestError(404, 'not_found');
    }
    route().catch(error => {
      if (res.destroyed || res.headersSent) return;
      if (error instanceof RequestError) {
        return send(res, error.status, { error: error.code }, error.status === 429 ? { 'Retry-After': '60' } : {});
      }
      console.error('Music requests operation failed', error.code || error.name);
      send(res, 503, { error: 'service_unavailable' });
    });
  });
  const maintenance = setInterval(() => {
    try { store.expire(); } catch (error) { console.error('Music requests maintenance failed', error.code || error.name); }
  }, 60_000);
  maintenance.unref();
  server.once('close', () => clearInterval(maintenance));
  return server;
}

if (require.main === module) {
  process.umask(0o077);
  const file = process.env.CAS_REQUESTS_DB;
  if (!file || !path.isAbsolute(file)) throw new Error('Set CAS_REQUESTS_DB to an absolute database path.');
  mkdirSync(path.dirname(file), { recursive: true });
  const store = new RequestsStore(file);
  if (process.argv[2] === 'issue-code') {
    process.stdout.write(`${store.issuePairingCode(process.argv[3])}\n`);
    store.close();
  } else if (process.argv[2] === 'list-operators') {
    console.table(store.all(`SELECT i.id, count(e.id) AS events, max(e.title) AS sample_event
      FROM installations i LEFT JOIN events e ON i.id = e.owner GROUP BY i.id`));
    store.close();
  } else {
    const port = integer(Number(process.env.CAS_REQUESTS_PORT || 4397), 1024, 65_535);
    const origin = new URL(process.env.CAS_REQUESTS_ORIGIN || PRODUCTION_ORIGIN).origin;
    const server = createRequestsServer({ store, origin, trustProxy: process.env.CAS_REQUESTS_TRUST_PROXY === '1' });
    server.listen(port, '127.0.0.1', () => console.log(`Music requests on 127.0.0.1:${port}`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => store.close()));
  }
}

module.exports = { createRequestsServer, PRODUCTION_ORIGIN };
