'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { RequestsStore } = require('../store.js');
const { createRequestsServer } = require('../server.js');
const { MusicRequestsClient } = require('../../music-requests-client.js');
const { CASMusicRequests } = require('../../renderer/music-requests.js');

const ORIGIN = 'https://music.example.test';

async function setup(t) {
  let now = Date.now();
  const store = new RequestsStore(':memory:', () => now);
  const server = createRequestsServer({ store, origin: ORIGIN, trustProxy: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); store.close(); });
  async function send(route, { method = 'POST', headers = {}, body } = {}) {
    const response = await fetch(`${base}/api/v1/${route}`, { method,
      headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
    return { status: response.status, headers: response.headers, ...(await response.json()) };
  }
  function guest(event, ip) {
    let cookie;
    return async (route, body, expectedOrigin = ORIGIN) => {
      const result = await send(`events/${event.id}/${route}`, { body, method: body === undefined ? 'GET' : 'POST',
        headers: { Origin: expectedOrigin, 'X-CAS-Client-IP': ip, ...(cookie ? { Cookie: cookie } : {}) } });
      if (result.headers.has('set-cookie')) cookie = result.headers.get('set-cookie').split(';')[0];
      return result;
    };
  }
  async function event(mode, quota = 1) {
    const pair = await send('cas/pair', { body: { code: store.issuePairingCode() } });
    assert.equal(pair.status, 200);
    const authorization = { Authorization: `Bearer ${pair.credential}` };
    const result = await send('cas/events', { headers: authorization, body: {
      title: 'Rehearsal', mode, quota, maxPending: 50, allowText: true, endsAt: now + 3_600_000
    } });
    assert.equal(result.status, 201);
    const auth = { ...authorization, 'X-CAS-Lease': result.lease };
    const operator = (route, body) => send(`cas/events/${result.event.id}/${route}`, {
      body, headers: auth, method: body === undefined ? 'GET' : 'POST'
    });
    const admission = await operator('control', { action: 'open' });
    assert.equal(admission.event.state, 'open');
    return { event: result.event, operator, auth };
  }
  return { store, send, event, guest, base, advance: ms => { now += ms; } };
}

const song = title => ({ title, artist: 'Rehearsal', key: randomUUID() });

test('one code shares quota across phones, retries are idempotent and a refund is applied once', async t => {
  const qa = await setup(t);
  const { event, operator } = await qa.event('code');
  const alice = qa.guest(event, '192.0.2.1');
  const secondPhone = qa.guest(event, '192.0.2.2');
  const neighbor = qa.guest(event, '192.0.2.1');
  const { codes } = await operator('issue-codes', { count: 2, quota: 1 });
  assert.equal((await alice('requests', song('Track'))).error, 'code_required');
  await Promise.all([alice('redeem', { code: codes[0].code }), secondPhone('redeem', { code: codes[0].code }),
    neighbor('redeem', { code: codes[1].code })]);
  const first = song('Track A');
  const second = song('Track B');
  const replies = await Promise.all([alice('requests', first), secondPhone('requests', second)]);
  assert.deepEqual(replies.map(result => result.status).sort(), [200, 409]);
  const firstCreated = replies.findIndex(result => result.status === 200);
  const request = replies[firstCreated].request;
  assert.equal((await secondPhone('requests', firstCreated === 0 ? first : second)).request.id, request.id);
  assert.equal((await neighbor('view')).remaining, 1);
  assert.equal((await neighbor('view')).requests.length, 0);
  assert.equal((await neighbor('requests', song(request.title))).error, 'duplicate');
  assert.equal((await neighbor('view')).remaining, 1);
  for (let i = 0; i < 2; i++) await operator('decide', { id: request.id, action: 'refund', reason: 'unavailable' });
  assert.equal((await alice('view')).remaining, 1);
  const replaced = await operator('change-code', { id: codes[0].id, action: 'replace' });
  assert.equal((await alice('view')).authenticated, false);
  assert.equal((await alice('redeem', { code: codes[0].code })).status, 403);
  assert.equal((await alice('redeem', { code: replaced.code })).remaining, 1);
  assert.equal((await alice('view')).requests[0].id, request.id);
});

test('browser and IP limits preserve separate private views and verify origin and owner', async t => {
  const qa = await setup(t);
  const { event: e1, operator: o1, auth: a1 } = await qa.event('browser');
  const { event: e2, operator: o2 } = await qa.event('ip');
  const first = qa.guest(e1, '192.0.2.11');
  const second = qa.guest(e1, '192.0.2.11');
  assert.equal((await first('requests', song('Blocked'), 'https://unrelated.example.test')).status, 403);
  assert.equal((await first('requests', song('First'))).status, 200);
  assert.equal((await second('requests', song('Second'))).status, 200);
  assert.equal((await first('view')).requests.length, 1);
  assert.equal((await first('view')).headers.get('cache-control'), 'no-store');
  const shared1 = qa.guest(e2, '192.0.2.12');
  const shared2 = qa.guest(e2, '192.0.2.12');
  const different = qa.guest(e2, '192.0.2.13');
  assert.equal((await shared1('requests', song('First IP'))).status, 200);
  assert.equal((await shared2('requests', song('Second IP'))).error, 'quota_used');
  assert.equal((await shared2('view')).requests.length, 0);
  assert.equal((await different('requests', song('Different IP'))).status, 200);
  assert.equal((await qa.send(`cas/events/${e2.id}/sync`, { headers: a1, body: { revision: 1, playback: [] } })).status, 404);
  assert.equal((await qa.send('cas/events', { method: 'GET' })).status, 401);
  assert.equal((await o2('control', { action: 'pause' })).event.state, 'paused');
  assert.equal((await o1('control', { action: 'close' })).event.state, 'closed');
  assert.equal((await first('view')).requests[0].status, 'unreviewed');
});

test('queue position and playback follow the published deck and confirmed play, including stale delivery', async t => {
  const qa = await setup(t);
  const { event, operator } = await qa.event('browser', 2);
  const guest = qa.guest(event, '192.0.2.15');
  const trackId = randomUUID();
  await operator('catalogue', { tracks: [{ id: trackId, title: 'Дорога', artist: 'Ёлка' }] });
  assert.equal((await guest('catalogue?q=елка')).tracks[0].id, trackId);
  const { request } = await guest('requests', { key: randomUUID(), trackId });
  await operator('decide', { id: request.id, action: 'prepare' });
  await operator('sync', { revision: 1, queue: [{ id: request.id, deck: 'B', position: 2 }], playback: [] });
  assert.equal((await guest('view')).requests[0].position, 2);
  const playId = randomUUID();
  const start = { playId, requestId: request.id, kind: 'start', title: request.title, artist: request.artist };
  await operator('sync', { revision: 2, queue: [], playback: [start] });
  await operator('sync', { revision: 3, playback: [start, { playId, kind: 'pause' }] });
  const playing = await guest('view');
  assert.equal(playing.current.no, 1);
  assert.equal(playing.current.state, 'paused');
  assert.equal(playing.requests[0].status, 'playing');
  await operator('sync', { revision: 2, playback: [{ playId, kind: 'resume' }] });
  assert.equal((await guest('view')).current.state, 'paused');
  await operator('sync', { revision: 4, playback: [{ playId, kind: 'finish', outcome: 'played' }] });
  assert.equal((await guest('view')).requests[0].status, 'played');
  qa.advance(20_001);
  assert.equal((await guest('view')).state, 'offline');
  assert.equal((await guest('requests', song('After disconnect'))).error, 'not_accepting');
  assert.equal((await guest('view')).remaining, 1);
});

test('CAS records playback before delivery, and replay after a lost response does not increment the number', async t => {
  const qa = await setup(t);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cas-requests-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let calls = 0;
  let dropSync = false;
  const fetcher = async (url, options) => {
    calls++;
    const response = await fetch(url, options);
    if (dropSync && url.endsWith('/sync')) {
      dropSync = false;
      await response.text();
      throw new Error('simulated dropped response');
    }
    return response;
  };
  const client = new MusicRequestsClient({ directory, origin: qa.base, fetcher });
  assert.equal((await client.execute('status')).enabled, false);
  assert.equal(calls, 0);
  await client.execute('enable', { enabled: true });
  await client.execute('pair', { code: qa.store.issuePairingCode() });
  const { event } = await client.execute('create', {
    title: 'CAS test', quota: 1, maxPending: 50, mode: 'browser', allowText: true, endsAt: Date.now() + 90_000
  });
  const pathOnCas = path.join(directory, 'audio.wav');
  const catalogue = await client.execute('catalogue', { tracks: [{ title: 'One', path: pathOnCas }] });
  assert.equal(catalogue.count, 1);
  await client.execute('control', { action: 'open' });
  const guest = qa.guest(event, '192.0.2.19');
  const webCatalogue = await guest('catalogue');
  assert.equal(webCatalogue.tracks[0].path, undefined);
  assert.equal(await client.execute('source', { id: webCatalogue.tracks[0].id }), pathOnCas);
  dropSync = true;
  const lost = await client.execute('sync', { eventId: event.id, queue: [], playback: [{
    playId: randomUUID(), deliveryId: randomUUID(), kind: 'start', title: 'One'
  }] });
  assert.equal(lost.warning, 'unreachable');
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'music-requests.json'), 'utf8')).outbox.length, 1);
  await client.execute('sync', { eventId: event.id, queue: [], playback: [] });
  assert.equal((await guest('view')).current.no, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'music-requests.json'), 'utf8')).outbox.length, 0);
});

test('renderer schedules another sync after the first response even with an empty playback buffer', async () => {
  const renderer = Object.create(CASMusicRequests.prototype);
  renderer.state = { event: { id: 'test-event' }, linked: true, connected: true };
  renderer.playback = [];
  renderer.queueSnapshot = () => [];
  renderer.setState = state => { renderer.state = state; };
  const delays = [];
  renderer.schedule = delay => delays.push(delay);
  let calls = 0;
  renderer.call = async (action, input) => {
    assert.equal(action, 'sync');
    assert.equal(input.eventId, renderer.state.event.id);
    calls++;
    return { status: renderer.state, recorded: true };
  };
  await renderer.synchronize();
  await renderer.synchronize();
  assert.equal(calls, 2);
  assert.deepEqual(delays, [2500, 2500]);
});
