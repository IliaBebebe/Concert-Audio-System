'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { RequestsStore } = require('../store.js');
const { createRequestsServer } = require('../server.js');
const { createTrackSuggestions } = require('../suggestions.js');
const { MusicRequestsClient } = require('../../music-requests-client.js');
const { CASMusicRequests } = require('../../renderer/music-requests.js');

const ORIGIN = 'https://music.example.test';

async function setup(t, suggestTracks) {
  let now = Date.now();
  const store = new RequestsStore(':memory:', () => now);
  const server = createRequestsServer({ store, origin: ORIGIN, trustProxy: true, suggestTracks });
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
  function guest(event, ip, session = {}) {
    return async (route, body, expectedOrigin = ORIGIN) => {
      const result = await send(`events/${event.id}/${route}`, { body, method: body === undefined ? 'GET' : 'POST',
        headers: { Origin: expectedOrigin, 'X-CAS-Client-IP': ip, ...(session.cookie ? { Cookie: session.cookie } : {}) } });
      if (result.headers.has('set-cookie')) session.cookie = result.headers.get('set-cookie').split(';')[0];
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

const eventSettings = () => ({
  title: 'Rehearsal', mode: 'code', quota: 1, maxPending: 50, allowText: false, endsAt: Date.now() + 180_000
});

async function profile(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cas-requests-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('two new CAS profiles on one network keep simultaneous events isolated', async t => {
  const qa = await setup(t);
  const directories = await Promise.all([profile(t), profile(t)]);
  const clients = directories.map(directory => new MusicRequestsClient({ directory, origin: qa.base }));
  await Promise.all(clients.map(client => client.execute('enable', { enabled: true })));
  const settings = eventSettings();
  const [first, second] = await Promise.all(clients.map(client => client.execute('create', settings)));
  assert.notEqual(first.event.id, second.event.id);
  const [firstQr, secondQr] = await Promise.all(clients.map(client => client.execute('qr')));
  assert.equal(firstQr.url, `${qa.base}/e/${first.event.id}`);
  assert.equal(secondQr.url, `${qa.base}/e/${second.event.id}`);
  await assert.rejects(clients[0].execute('attach', { id: second.event.id }), { code: 'event_missing' });
  await assert.rejects(clients[1].execute('attach', { id: first.event.id }), { code: 'event_missing' });
  assert.deepEqual((await clients[0].execute('list')).events.map(event => event.id), [first.event.id]);
  assert.deepEqual((await clients[1].execute('list')).events.map(event => event.id), [second.event.id]);
  const unknown = { Authorization: `Bearer cas_${randomBytes(24).toString('base64url')}` };
  assert.equal((await qa.send('cas/events', { method: 'GET', headers: unknown })).status, 401);
  assert.equal((await qa.send(`cas/events/${first.event.id}/attach`, { headers: unknown })).status, 401);
  assert.equal(qa.store.get('SELECT count(*) AS total FROM installations').total, 2);

  await Promise.all(clients.map((client, index) => client.execute('catalogue', {
    tracks: [{ title: `Track ${index + 1}`, path: path.join(directories[index], 'track.wav') }]
  })));
  await Promise.all(clients.map(client => client.execute('control', { action: 'open' })));
  const browser = {};
  const guestA = qa.guest(first.event, '192.0.2.20', browser);
  const guestB = qa.guest(second.event, '192.0.2.20', browser);
  const { codes: [codeA] } = await clients[0].execute('issue-codes', { count: 1, quota: 1 });
  const { codes: [codeB] } = await clients[1].execute('issue-codes', { count: 1, quota: 2 });
  assert.equal((await guestA('redeem', { code: codeA.code })).remaining, 1);
  assert.equal((await guestB('view')).authenticated, false);
  assert.equal((await guestB('redeem', { code: codeA.code })).error, 'invalid_code');
  assert.equal((await guestB('redeem', { code: codeB.code })).remaining, 2);
  const { tracks: [trackA] } = await guestA('catalogue');
  const { tracks: [trackB] } = await guestB('catalogue');
  assert.equal(trackA.title, 'Track 1');
  assert.equal(trackB.title, 'Track 2');
  const key = randomUUID();
  assert.equal((await guestA('requests', { key, trackId: trackB.id })).error, 'track_unavailable');
  const { request: requestA, remaining: remainingA } = await guestA('requests', { key, trackId: trackA.id });
  const { request: requestB, remaining: remainingB } = await guestB('requests', { key, trackId: trackB.id });
  assert.deepEqual([requestA.no, requestB.no, remainingA, remainingB], [1, 1, 0, 1]);
  await assert.rejects(clients[0].execute('decide', { id: requestB.id, action: 'prepare' }), { code: 'request_missing' });
  const requests = [requestA, requestB];
  const events = [first.event, second.event];
  const syncs = await Promise.all(clients.map(async (client, index) => {
    const request = requests[index];
    await client.execute('decide', { id: request.id, action: 'prepare' });
    return client.execute('sync', { eventId: events[index].id, playback: [],
      queue: [{ id: request.id, deck: 'B', position: index + 2 }] });
  }));
  assert.deepEqual(syncs.map(result => result.status.requests.map(row => row.id)), [[requestA.id], [requestB.id]]);
  assert.equal((await guestA('view')).requests[0].position, 2);
  assert.equal((await guestB('view')).requests[0].position, 3);

  const playId = randomUUID();
  await Promise.all(clients.map((client, index) => client.execute('sync', {
    eventId: events[index].id, queue: [], playback: [{
      playId, deliveryId: randomUUID(), kind: 'start', requestId: requests[index].id, title: requests[index].title
    }]
  })));
  const [viewA, viewB] = await Promise.all([guestA('view'), guestB('view')]);
  assert.deepEqual([viewA.current.title, viewA.current.no, viewB.current.title, viewB.current.no], ['Track 1', 1, 'Track 2', 1]);
  await clients[0].execute('control', { action: 'close' });
  assert.equal((await guestA('view')).state, 'closed');
  assert.equal((await guestB('view')).state, 'open');
});

test('automatic access is saved before creation and recovers after a lost response and restart', async t => {
  const qa = await setup(t);
  const directory = await profile(t);
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async value => ({ result: value.toString() })
  };
  const original = new MusicRequestsClient({ directory, safeStorage, origin: qa.base, fetcher: async (url, options) => {
    const response = await fetch(url, options);
    await response.text();
    throw new Error('simulated dropped response');
  } });
  await original.execute('enable', { enabled: true });
  assert.equal((await original.execute('status')).hasCredential, false);
  const settings = eventSettings();
  await assert.rejects(original.execute('create', settings), { code: 'unreachable' });
  assert.equal((await original.execute('status')).credentialSaved, true);

  const restarted = new MusicRequestsClient({ directory, safeStorage, origin: qa.base });
  assert.equal((await restarted.execute('status')).credentialSaved, true);
  await assert.rejects(restarted.execute('create', settings), { code: 'event_exists' });
  const { events: [existing] } = await restarted.execute('list');
  assert.equal(existing.title, settings.title);
  assert.equal((await restarted.execute('attach', { id: existing.id })).event.id, existing.id);
  assert.equal(qa.store.get('SELECT count(*) AS total FROM installations').total, 1);
  assert.equal(qa.store.get('SELECT count(*) AS total FROM events').total, 1);
});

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

test('guests can suggest arbitrary tracks and the operator can hide current playback without hiding requests', async t => {
  const qa = await setup(t, async query => query === 'Кино' ? [{ title: 'Группа крови', artist: 'Кино' }] : []);
  const { event, operator } = await qa.event('browser', 2);
  const guest = qa.guest(event, '192.0.2.21');
  assert.deepEqual((await guest('catalogue')).tracks, []);
  assert.deepEqual((await guest('suggestions?q=%D0%9A%D0%B8%D0%BD%D0%BE')).tracks, [{ title: 'Группа крови', artist: 'Кино' }]);
  const { request } = await guest('requests', { key: randomUUID(), title: 'A song outside either catalogue' });
  assert.equal(request.no, 1);
  assert.equal((await guest('view')).showNowPlaying, true);

  await operator('sync', { revision: 1, playback: [{ playId: randomUUID(), kind: 'start', title: 'Opening track' }] });
  assert.equal((await guest('view')).current.title, 'Opening track');
  assert.equal((await operator('display', { showNowPlaying: false })).event.showNowPlaying, false);
  await operator('sync', { revision: 2, playback: [{ playId: randomUUID(), kind: 'start', title: 'Hidden track', artist: 'Hidden artist' }] });
  const view = await guest('view');
  assert.equal(view.showNowPlaying, false);
  assert.equal(view.current, null);
  assert.equal(view.requests[0].id, request.id);
  assert.equal(JSON.stringify(view).includes('Hidden track'), false);
  assert.equal((await operator('display', { showNowPlaying: true })).status, 200);
  assert.deepEqual((await guest('view')).current, { no: 2, title: 'Hidden track', artist: 'Hidden artist', state: 'playing' });
});

test('suggestions share cached metadata and use the backup source when MusicBrainz is throttled', async () => {
  const hosts = [];
  const suggest = createTrackSuggestions({ fetcher: async url => {
    hosts.push(url.hostname);
    if (url.hostname === 'musicbrainz.org') return new Response(null, { status: 503 });
    const data = [
      { title: 'Группа крови', artist: { name: 'Кино' }, preview: 'ignored' },
      { title: 'группа крови', artist: { name: 'КИНО' } }
    ];
    assert.equal(url.searchParams.get('q'), 'кино группа');
    return Response.json({ data });
  } });
  const actual = await Promise.all([suggest('Кино Группа'), suggest('кино  группа')]);
  const expected = [{ title: 'Группа крови', artist: 'Кино' }];
  assert.deepEqual(actual, [expected, expected]);
  assert.deepEqual(await suggest('КИНО ГРУППА'), expected);
  assert.deepEqual(hosts, ['musicbrainz.org', 'api.deezer.com']);
});

test('upgrading a version 2 database keeps its operator, playlist-free event and visible playback default', async t => {
  const file = path.join(await profile(t), 'requests.sqlite');
  const original = new RequestsStore(file);
  const { credential } = original.pair(original.issuePairingCode());
  const { event } = original.createEvent(credential, { ...eventSettings(), showNowPlaying: true }, false);
  original.db.exec('ALTER TABLE events DROP COLUMN show_now_playing; PRAGMA user_version = 2;');
  original.close();

  const upgraded = new RequestsStore(file);
  try {
    const owner = upgraded.installationOwner(credential);
    const upgradedEvent = upgraded.event(event.id, owner);
    assert.equal(upgraded.summary(upgradedEvent).showNowPlaying, true);
    assert.equal(upgraded.control(upgradedEvent, 'open').state, 'open');
    assert.equal(upgraded.get('PRAGMA user_version').user_version, 3);
  } finally { upgraded.close(); }
});

test('accepting a text request can resolve a recording in an unloaded playlist before searching online', async () => {
  const renderer = Object.create(CASMusicRequests.prototype);
  renderer.app = { decks: { A: { tracks: [] }, B: { tracks: [] } }, config: {} };
  const track = { title: 'Группа крови', artist: 'Кино', path: 'music.wav' };
  renderer.api = {
    getOnlineLibrary: async () => ({ success: true, data: [] }),
    readDirectory: async () => ({ success: true, data: [{ path: 'playlist' }] }),
    getPlaylistTracks: async () => ({ success: true, data: [track] }),
    getAudioTracks: async paths => ({ success: true, data: [{ path: paths[0] }] }),
    searchOnline: async () => assert.fail('A local recording is already available')
  };
  assert.deepEqual(await renderer.resolveTrack({ title: 'группа крови', artist: 'КИНО' }), track);
});

test('one-click online lookup prepares the matching performer and leaves manual search independent', async () => {
  const renderer = Object.create(CASMusicRequests.prototype);
  renderer.app = { decks: { A: { tracks: [] }, B: { tracks: [] } }, config: {} };
  renderer.onlineLookup = Promise.resolve();
  const found = { title: 'Under Pressure', artist: 'Queen', path: 'music.m4a' };
  renderer.api = {
    getOnlineLibrary: async () => ({ success: true, data: [] }),
    readDirectory: async () => ({ success: true, data: [] }),
    searchOnline: async (query, source, independent) => {
      assert.deepEqual([query, source, independent], ['Queen Under Pressure', 'all', true]);
      return { success: true, data: { tracks: [
        { title: 'Under Pressure', artist: 'A different artist', onlineId: 'other' },
        { title: 'Under Pressure (Official Video)', artist: 'Queen', onlineId: 'wanted' }
      ] } };
    },
    prepareOnlineTrack: async id => {
      assert.equal(id, 'wanted');
      return { success: true, data: found };
    }
  };
  assert.deepEqual(await renderer.resolveTrack({ title: 'Under Pressure', artist: 'Queen' }), found);
});

test('one-click lookup matches an exact remix credited to multiple artists', async () => {
  const renderer = Object.create(CASMusicRequests.prototype);
  renderer.app = { decks: { A: { tracks: [] }, B: { tracks: [] } }, config: {} };
  renderer.onlineLookup = Promise.resolve();
  const found = { title: 'Warrior (Amice Remix)', artist: 'THK, Pacha Man, Amice', path: 'music.m4a' };
  const attempted = [];
  renderer.api = {
    getOnlineLibrary: async () => ({ success: true, data: [] }),
    readDirectory: async () => ({ success: true, data: [] }),
    searchOnline: async () => ({ success: true, data: { tracks: [
      { title: 'THK & Pacha Man - Warrior', artist: 'Bang Record', onlineId: 'original' },
      { title: 'THK & Pacha Man - Warrior (Amice Extended Mix)', artist: 'Bang Record', onlineId: 'extended' },
      { title: found.title, artist: 'THK Orchestra, Pacha Man', onlineId: 'different-artist' },
      { title: 'THK & Pacha Man - Warrior (Amice Remix)', artist: 'Bang Record', onlineId: 'video' },
      { title: found.title, artist: found.artist, onlineId: 'recording' }
    ] } }),
    prepareOnlineTrack: async id => {
      attempted.push(id);
      return id === 'recording' ? { success: true, data: found } : { success: false };
    }
  };
  const request = { title: found.title, artist: 'THK' };
  assert.deepEqual(await renderer.resolveTrack(request), found);
  assert.deepEqual(attempted, ['video', 'recording']);
  renderer.api.prepareOnlineTrack = async () => ({ success: false });
  await assert.rejects(renderer.resolveTrack(request), { code: 'track_download_failed' });
});

test('CAS records playback before delivery, and replay after a lost response does not increment the number', async t => {
  const qa = await setup(t);
  const directory = await profile(t);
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
  assert.equal(calls, 0);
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
