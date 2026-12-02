'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { QRCode } = require('./qr-generator.js');

const ORIGIN = 'https://music.rexcorp.space';
const EVENT_ID = /^[A-Za-z0-9_-]{16}$/;
const ID = /^[A-Za-z0-9_-]{16,64}$/;
const CREDENTIAL = /^(?:cas_)?[A-Za-z0-9_-]{32}$/;
const MAX_CATALOGUE = 2_000;
const PLAYBACK_BATCH_SIZE = 250;

function clientError(code) {
  return Object.assign(new Error(code), { code });
}

function clean(value, maxLength) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, maxLength) : '';
}

async function writeAtomic(file, data) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

class MusicRequestsClient {
  constructor({ directory, safeStorage, origin = ORIGIN, fetcher = fetch }) {
    this.directory = directory;
    this.safeStorage = safeStorage;
    this.origin = origin;
    this.fetcher = fetcher;
    this.file = path.join(directory, 'music-requests.json');
    this.credentialFile = path.join(directory, 'music-requests.bin');
    this.state = { enabled: false, targetDeck: 'B', event: null, references: [], outbox: [] };
    this.queue = null;
    this.lastQueueSent = null;
    this.credential = null;
    this.credentialSaved = false;
    this.lease = null;
    this.requests = [];
    this.revision = 0;
    this.connected = false;
    this.operations = Promise.resolve();
    this.initialized = this.load();
  }

  async load() {
    try {
      const state = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.state = {
        enabled: state.enabled === true,
        targetDeck: state.targetDeck === 'A' ? 'A' : 'B',
        event: EVENT_ID.test(state.event?.id || '') ? state.event : null,
        references: Array.isArray(state.references) ? state.references : [],
        outbox: Array.isArray(state.outbox) ? state.outbox : []
      };
    } catch (error) {
      if (error.code !== 'ENOENT') this.loadError = 'profile_read';
    }
    try {
      const encrypted = await fs.readFile(this.credentialFile);
      if (await this.canEncrypt()) {
        const { result } = await this.safeStorage.decryptStringAsync(encrypted);
        if (CREDENTIAL.test(result)) {
          this.credential = result;
          this.credentialSaved = true;
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.loadError ||= 'credential_read';
    }
  }

  async canEncrypt() {
    return this.safeStorage?.getSelectedStorageBackend?.() !== 'basic_text' &&
      Boolean(await this.safeStorage?.isAsyncEncryptionAvailable?.());
  }

  async setState(state) {
    await writeAtomic(this.file, JSON.stringify(state));
    this.state = state;
  }

  status() {
    const event = this.state.event;
    return {
      enabled: this.state.enabled, hasCredential: Boolean(this.credential), credentialSaved: this.credentialSaved,
      targetDeck: this.state.targetDeck, linked: Boolean(this.lease), connected: this.connected,
      event, requests: this.requests, origin: this.origin,
      catalogueCount: this.state.references.filter(ref => ref.published).length,
      url: event ? `${this.origin}/e/${event.id}` : null,
      loadError: this.loadError || null
    };
  }

  detach() {
    this.lease = null;
    this.connected = false;
  }

  execute(action, input) {
    const result = this.operations.then(async () => {
      await this.initialized;
      return this.command(action, input || {});
    });
    this.operations = result.catch(() => {});
    return result;
  }

  async request(route, { method = 'POST', payload, lease = false } = {}) {
    if (!this.credential) throw clientError('operator_auth');
    const headers = { Accept: 'application/json', Authorization: `Bearer ${this.credential}` };
    if (lease) headers['X-CAS-Lease'] = this.lease;
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await this.fetcher(`${this.origin}/api/v1/cas/${route}`, {
        method, headers, body: method === 'POST' ? JSON.stringify(payload || {}) : undefined,
        signal: AbortSignal.timeout(6_000), redirect: 'error'
      });
    } catch {
      this.connected = false;
      throw clientError('unreachable');
    }
    let data;
    try { data = await response.json(); } catch {
      this.connected = false;
      throw clientError('service_unavailable');
    }
    this.connected = response.status < 500;
    if (!response.ok) {
      if (data.error === 'lease_changed') this.lease = null;
      if (response.status === 401) {
        this.lease = null;
        this.credential = null;
        this.credentialSaved = false;
        await fs.unlink(this.credentialFile).catch(() => {});
      }
      throw clientError(clean(data.error, 60) || 'service_unavailable');
    }
    return data;
  }

  eventRequest(route, payload, method = 'POST') {
    const eventId = this.state.event?.id;
    if (!this.lease || !EVENT_ID.test(eventId || '')) throw clientError('resume_required');
    return this.request(`events/${eventId}/${route}`, { method, payload, lease: true });
  }

  async prepareCredential() {
    if (this.credential) return;
    const credential = `cas_${randomBytes(24).toString('base64url')}`;
    // Keep the same key if the event was created but the response is lost.
    try {
      if (await this.canEncrypt()) {
        await writeAtomic(this.credentialFile, await this.safeStorage.encryptStringAsync(credential));
        this.credentialSaved = true;
      }
    } catch { throw clientError('credential_write'); }
    this.credential = credential;
  }

  async connectEvent(result) {
    const sameEvent = result.event.id === this.state.event?.id;
    await this.setState({ ...this.state, event: result.event,
      references: sameEvent ? this.state.references : [], outbox: sameEvent ? this.state.outbox : [] });
    this.lease = result.lease;
    this.revision = 0;
    this.queue = null;
    this.lastQueueSent = null;
    this.requests = [];
    return this.status();
  }

  async control(action) {
    if (!['open', 'pause', 'close'].includes(action)) throw clientError('invalid_data');
    const { event } = await this.eventRequest('control', { action });
    await this.setState({ ...this.state, event, outbox: action === 'close' ? [] : this.state.outbox });
    if (action === 'close') this.lease = null;
    return this.status();
  }

  async publishCatalogue(tracks) {
    if (!this.lease) throw clientError('resume_required');
    if (!Array.isArray(tracks) || tracks.length > MAX_CATALOGUE) throw clientError('catalogue_size');
    const references = new Map(this.state.references.map(ref => [ref.path, ref]));
    const catalogue = [];
    const published = new Set();
    for (const track of tracks) {
      const title = clean(track?.title, 160);
      if (!title || typeof track?.path !== 'string' || !path.isAbsolute(track.path) || published.has(track.path)) continue;
      published.add(track.path);
      const current = references.get(track.path);
      const ref = { id: current?.id || randomUUID(), path: track.path, published: current?.published === true };
      references.set(track.path, ref);
      catalogue.push({ id: ref.id, title, artist: clean(track.artist, 120) });
    }
    // Persist the lookup before the website can accept a request for a new ID.
    await this.setState({ ...this.state, references: [...references.values()] });
    const result = await this.eventRequest('catalogue', { tracks: catalogue });
    await this.setState({ ...this.state, references: this.state.references.map(ref => ({ ...ref, published: published.has(ref.path) })) });
    return { ...result, status: this.status() };
  }

  async sync(input) {
    if (!this.lease) throw clientError('resume_required');
    if (input.eventId !== this.state.event?.id) throw clientError('event_changed');
    if (Array.isArray(input.queue) && input.queue.length <= 2_000) {
      this.queue = input.queue.filter(row => ID.test(row?.id || '') && ['A', 'B'].includes(row.deck) &&
        (row.position === null || (Number.isInteger(row.position) && row.position > 0 && row.position <= 2_000)))
        .map(row => ({ id: row.id, deck: row.deck, position: row.position }));
    }
    const playback = Array.isArray(input.playback) ? input.playback.slice(0, PLAYBACK_BATCH_SIZE).map(event => {
      if (!ID.test(event?.playId || '') || !ID.test(event?.deliveryId || '')) return null;
      const base = { deliveryId: event.deliveryId, playId: event.playId, kind: event.kind };
      switch (event.kind) {
        case 'start': return { ...base, title: clean(event.title, 160) || 'Без названия', artist: clean(event.artist, 120),
          requestId: ID.test(event.requestId || '') ? event.requestId : null };
        case 'finish': return { ...base, outcome: event.outcome === 'played' ? 'played' : 'interrupted' };
        case 'pause':
        case 'resume': return base;
        default: return null;
      }
    }).filter(Boolean) : [];
    if (playback.length) {
      const outbox = new Map(this.state.outbox.map(message => [message.deliveryId, message]));
      for (const message of playback) outbox.set(message.deliveryId, message);
      await this.setState({ ...this.state, outbox: [...outbox.values()] });
    }
    const batch = this.state.outbox.slice(0, PLAYBACK_BATCH_SIZE);
    const queueSignature = this.queue === null ? null : JSON.stringify(this.queue);
    const queued = queueSignature !== this.lastQueueSent ? this.queue : undefined;
    let result;
    try {
      result = await this.eventRequest('sync', { revision: ++this.revision,
        queue: queued === null ? undefined : queued, playback: batch });
    } catch (error) {
      return { status: this.status(), recorded: true, warning: error.code || 'unreachable' };
    }
    this.lastQueueSent = queueSignature;
    this.requests = result.requests;
    if (batch.length || this.state.event.state !== result.event.state) {
      await this.setState({ ...this.state, event: result.event, outbox: this.state.outbox.slice(batch.length) });
    } else this.state.event = result.event;
    if (result.event.state === 'closed') this.lease = null;
    return { status: this.status(), recorded: true };
  }

  async command(action, input) {
    if (action === 'status') return this.status();
    if (action === 'enable') {
      let pausePending = false;
      if (input.enabled !== true && this.lease) {
        try { await this.control('pause'); } catch { pausePending = true; }
        this.lease = null;
        this.connected = false;
      }
      await this.setState({ ...this.state, enabled: input.enabled === true });
      return { ...this.status(), pausePending };
    }
    if (!this.state.enabled) throw clientError('feature_disabled');
    switch (action) {
      case 'list': {
        const result = await this.request('events', { method: 'GET' });
        if (!this.lease && this.state.event) {
          const current = result.events.find(event => event.id === this.state.event.id);
          if (!current || current.state === 'closed') {
            await this.setState({ ...this.state, event: current ?? null, references: [], outbox: [] });
          }
        }
        return { ...result, status: this.status() };
      }
      case 'target': {
        if (!['A', 'B'].includes(input.deck)) throw clientError('invalid_data');
        await this.setState({ ...this.state, targetDeck: input.deck });
        return this.status();
      }
      case 'create': {
        await this.prepareCredential();
        return this.connectEvent(await this.request('events', { payload: {
          title: clean(input.title, 100), mode: input.mode, quota: input.quota, endsAt: input.endsAt,
          allowText: true, showNowPlaying: input.showNowPlaying, maxPending: input.maxPending
        } }));
      }
      case 'attach': {
        if (!EVENT_ID.test(input.id || '')) throw clientError('invalid_data');
        try { return await this.connectEvent(await this.request(`events/${input.id}/attach`)); }
        catch (error) {
          if (this.state.event?.id === input.id && ['closed', 'event_missing'].includes(error.code)) {
            await this.setState({ ...this.state, event: null, references: [], outbox: [] });
          }
          throw error;
        }
      }
      case 'control': return this.control(input.action);
      case 'display': {
        const { event } = await this.eventRequest('display', { showNowPlaying: input.showNowPlaying });
        await this.setState({ ...this.state, event });
        return this.status();
      }
      case 'catalogue': return this.publishCatalogue(input.tracks);
      case 'codes': return this.eventRequest('codes', undefined, 'GET');
      case 'issue-codes': return this.eventRequest('issue-codes', { count: input.count, quota: input.quota });
      case 'change-code': return this.eventRequest('change-code', { id: input.id, action: input.action });
      case 'decide': return this.eventRequest('decide', { id: input.id, action: input.action, reason: input.reason });
      case 'source': return this.state.references.find(ref => ref.id === input.id)?.path || null;
      case 'sync': return this.sync(input);
      case 'qr': {
        const url = this.status().url;
        if (!url) throw clientError('event_missing');
        const svg = QRCode.generateSVG(url, { size: 320, margin: 4 });
        return { url, image: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` };
      }
      default: throw clientError('invalid_action');
    }
  }
}

module.exports = { MusicRequestsClient };
