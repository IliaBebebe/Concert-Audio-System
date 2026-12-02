'use strict';

const { DatabaseSync } = require('node:sqlite');
const { createHash, createHmac, randomBytes, randomUUID } = require('node:crypto');

const DAY = 86_400_000;
const HEARTBEAT_TTL = 20_000;
const MAX_REQUESTS = 2_000;
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ACTIVE_REQUESTS = "('new', 'preparing', 'queued', 'deferred', 'playing', 'attention')";
const REQUEST_COLUMNS = `id, no, track_id AS trackId, title, artist, status, reason, position, deck,
  air_no AS airNo, charged, created_at AS createdAt`;
const REASONS = new Set(['unavailable', 'duplicate', 'program', 'removed', 'other']);

class RequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function requireValue(condition, status, code) {
  if (!condition) throw new RequestError(status, code);
}

const digest = value => createHash('sha256').update(value).digest('hex');
const token = (bytes = 24) => randomBytes(bytes).toString('base64url');
const fold = value => value.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/\s+/gu, ' ').trim();
const normalizeCode = value => value.toUpperCase().replace(/[\s-]/g, '');

function musicCode() {
  const raw = Array.from(randomBytes(12), byte => CODE_ALPHABET[byte & 31]).join('');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

class RequestsStore {
  constructor(file, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 2500; PRAGMA foreign_keys = ON');
    const version = this.get('PRAGMA user_version').user_version;
    if (version > 3) throw new Error('Unsupported request database schema');
    if (!version) this.transaction(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS service_keys (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS installations (id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS pairing_codes (digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL,
        owner TEXT REFERENCES installations(id));
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES installations(id), title TEXT NOT NULL,
        mode TEXT NOT NULL, quota INTEGER NOT NULL, max_pending INTEGER NOT NULL, allow_text INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'draft', lease TEXT NOT NULL, last_seen INTEGER, ends_at INTEGER NOT NULL,
        closed_at INTEGER, request_no INTEGER NOT NULL DEFAULT 0, air_no INTEGER NOT NULL DEFAULT 0,
        current_play TEXT, current_state TEXT, current_revision INTEGER NOT NULL DEFAULT 0,
        show_now_playing INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS events_owner ON events(owner, closed_at);
      CREATE TABLE IF NOT EXISTS codes (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        no INTEGER NOT NULL, digest TEXT NOT NULL, quota INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
        UNIQUE(event_id, no), UNIQUE(event_id, digest)
      );
      CREATE TABLE IF NOT EXISTS code_sessions (
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        browser TEXT NOT NULL, code_id TEXT NOT NULL REFERENCES codes(id) ON DELETE CASCADE,
        PRIMARY KEY(event_id, browser)
      );
      CREATE TABLE IF NOT EXISTS catalogue (
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, id TEXT NOT NULL,
        title TEXT NOT NULL, artist TEXT NOT NULL, search TEXT NOT NULL, PRIMARY KEY(event_id, id)
      );
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        no INTEGER NOT NULL, guest TEXT NOT NULL, quota_key TEXT NOT NULL, send_key TEXT NOT NULL,
        track_id TEXT, title TEXT NOT NULL, artist TEXT NOT NULL, fingerprint TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'new', reason TEXT, charged INTEGER NOT NULL DEFAULT 1,
        position INTEGER, deck TEXT, air_no INTEGER, created_at INTEGER NOT NULL,
        UNIQUE(event_id, no), UNIQUE(event_id, guest, send_key)
      );
      CREATE INDEX IF NOT EXISTS requests_quota ON requests(event_id, quota_key, charged);
      CREATE INDEX IF NOT EXISTS requests_track ON requests(event_id, track_id, status);
      CREATE TABLE IF NOT EXISTS plays (
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        id TEXT NOT NULL, no INTEGER NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, request_id TEXT,
        PRIMARY KEY(event_id, id), UNIQUE(event_id, no)
      );
      PRAGMA user_version = 3;
    `));
    if (version === 1 || version === 2) this.transaction(() => {
      if (version === 1) this.db.exec('ALTER TABLE pairing_codes ADD COLUMN owner TEXT REFERENCES installations(id)');
      this.db.exec('ALTER TABLE events ADD COLUMN show_now_playing INTEGER NOT NULL DEFAULT 1; PRAGMA user_version = 3;');
    });
    this.run('INSERT OR IGNORE INTO service_keys VALUES (?, ?)', 'identity', token(32));
    this.secret = this.get('SELECT value FROM service_keys WHERE name = ?', 'identity').value;
  }

  get(sql, ...params) { return this.db.prepare(sql).get(...params); }
  all(sql, ...params) { return this.db.prepare(sql).all(...params); }
  run(sql, ...params) { return this.db.prepare(sql).run(...params); }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  key(eventId, type, value) {
    return createHmac('sha256', this.secret).update(`${eventId}:${type}:${value}`).digest('hex');
  }

  issuePairingCode(owner = null) {
    if (owner) requireValue(this.get('SELECT 1 FROM installations WHERE id = ?', owner), 404, 'operator_missing');
    const code = token(18);
    this.run('INSERT INTO pairing_codes VALUES (?, ?, ?)', digest(code), this.now() + 30 * 60_000, owner);
    return code;
  }

  pair(code) {
    return this.transaction(() => {
      const key = digest(code);
      const enrollment = this.get('SELECT owner FROM pairing_codes WHERE digest = ? AND expires_at > ?', key, this.now());
      requireValue(enrollment, 403, 'invalid_pairing');
      this.run('DELETE FROM pairing_codes WHERE digest = ?', key);
      const credential = token();
      if (enrollment.owner) {
        this.run('UPDATE installations SET digest = ? WHERE id = ?', digest(credential), enrollment.owner);
        this.run('DELETE FROM pairing_codes WHERE owner = ?', enrollment.owner);
      } else this.run('INSERT INTO installations VALUES (?, ?)', randomUUID(), digest(credential));
      return { credential };
    });
  }

  installationOwner(credential) {
    return this.get('SELECT id FROM installations WHERE digest = ?', digest(credential))?.id ?? null;
  }

  summary(event) {
    return { id: event.id, title: event.title, mode: event.mode, quota: event.quota,
      maxPending: event.max_pending, allowText: true, showNowPlaying: Boolean(event.show_now_playing), state: event.state,
      endsAt: event.ends_at, lastSeen: event.last_seen };
  }

  closeEvent(eventId) {
    this.run(`UPDATE events SET state = 'closed', closed_at = ?, current_play = NULL, current_state = NULL
      WHERE id = ? AND state <> 'closed'`, this.now(), eventId);
    this.run(`UPDATE requests SET status = CASE status WHEN 'new' THEN 'unreviewed' WHEN 'playing' THEN 'played'
      ELSE 'not_played' END, position = NULL WHERE event_id = ? AND status IN ${ACTIVE_REQUESTS}`, eventId);
  }

  event(eventId, owner) {
    let event = this.get('SELECT * FROM events WHERE id = ?', eventId);
    requireValue(event && (!owner || event.owner === owner), 404, 'event_missing');
    if (event.state !== 'closed' && event.ends_at <= this.now()) {
      this.transaction(() => this.closeEvent(eventId));
      event = this.get('SELECT * FROM events WHERE id = ?', eventId);
    }
    return event;
  }

  availability(event) {
    if (event.state === 'closed' || event.state === 'draft') return event.state;
    return event.last_seen !== null && this.now() - event.last_seen <= HEARTBEAT_TTL ? event.state : 'offline';
  }

  listEvents(owner) {
    return this.all('SELECT id FROM events WHERE owner = ? ORDER BY rowid DESC LIMIT 10', owner)
      .map(row => this.summary(this.event(row.id, owner)));
  }

  createEvent(credential, settings, allowEnrollment) {
    this.expire();
    return this.transaction(() => {
      let owner = this.installationOwner(credential);
      if (!owner) {
        requireValue(allowEnrollment, 401, 'operator_auth');
        owner = randomUUID();
        this.run('INSERT INTO installations VALUES (?, ?)', owner, digest(credential));
      }
      requireValue(!this.get('SELECT 1 FROM events WHERE owner = ? AND closed_at IS NULL', owner), 409, 'event_exists');
      const id = token(12);
      const lease = token();
      this.run(`INSERT INTO events (id, owner, title, mode, quota, max_pending, allow_text, lease, ends_at, show_now_playing)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`, id, owner, settings.title, settings.mode, settings.quota,
      settings.maxPending, lease, settings.endsAt, Number(settings.showNowPlaying));
      return { event: this.summary(this.get('SELECT * FROM events WHERE id = ?', id)), lease };
    });
  }

  attach(event) {
    requireValue(event.state !== 'closed', 409, 'closed');
    const lease = token();
    this.transaction(() => {
      this.run(`UPDATE events SET lease = ?, last_seen = NULL, current_play = NULL, current_state = NULL, current_revision = 0,
        state = CASE WHEN state = 'open' THEN 'paused' ELSE state END WHERE id = ?`, lease, event.id);
      this.run("UPDATE requests SET status = 'interrupted' WHERE event_id = ? AND status = 'playing'", event.id);
    });
    return { event: this.summary(this.get('SELECT * FROM events WHERE id = ?', event.id)), lease };
  }

  control(event, action) {
    if (event.state === 'closed' && action === 'close') return this.summary(event);
    requireValue(event.state !== 'closed', 409, 'closed');
    this.transaction(() => {
      if (action === 'close') this.closeEvent(event.id);
      else this.run('UPDATE events SET state = ?, last_seen = ? WHERE id = ?',
        action === 'open' ? 'open' : 'paused', this.now(), event.id);
    });
    return this.summary(this.get('SELECT * FROM events WHERE id = ?', event.id));
  }

  setPlaybackVisibility(event, visible) {
    this.run('UPDATE events SET show_now_playing = ? WHERE id = ?', Number(visible), event.id);
    return this.summary({ ...event, show_now_playing: Number(visible) });
  }

  publishCatalogue(event, tracks) {
    this.transaction(() => {
      this.run('DELETE FROM catalogue WHERE event_id = ?', event.id);
      for (const track of tracks) this.run('INSERT INTO catalogue VALUES (?, ?, ?, ?, ?)',
        event.id, track.id, track.title, track.artist, fold(`${track.artist} ${track.title} ${track.artist}`));
    });
    return { count: tracks.length };
  }

  searchCatalogue(event, query, page) {
    if (event.state === 'closed' || event.state === 'draft') return { tracks: [], more: false };
    const matches = this.all(`SELECT id, title, artist FROM catalogue WHERE event_id = ? AND instr(search, ?) > 0
      ORDER BY search, id LIMIT 31 OFFSET ?`, event.id, fold(query), page * 30);
    return { tracks: matches.slice(0, 30), more: matches.length > 30 };
  }

  codes(event) {
    return this.all(`SELECT c.id, c.no, c.quota, c.revoked, c.quota - (SELECT count(*) FROM requests
      WHERE event_id = c.event_id AND quota_key = c.id AND charged = 1) AS remaining,
      EXISTS (SELECT 1 FROM code_sessions WHERE code_id = c.id) AS active
      FROM codes c WHERE c.event_id = ? ORDER BY c.no`, event.id);
  }

  issueCodes(event, count, quota) {
    requireValue(event.mode === 'code', 409, 'code_mode_required');
    return this.transaction(() => {
      let no = this.get('SELECT coalesce(max(no), 0) AS no FROM codes WHERE event_id = ?', event.id).no;
      requireValue(no + count <= 2_000, 409, 'code_capacity');
      return Array.from({ length: count }, () => {
        const code = musicCode();
        const id = randomUUID();
        this.run('INSERT INTO codes (id, event_id, no, digest, quota) VALUES (?, ?, ?, ?, ?)',
          id, event.id, ++no, this.key(event.id, 'code', normalizeCode(code)), quota);
        return { id, no, code, quota };
      });
    });
  }

  changeCode(event, id, action) {
    requireValue(event.mode === 'code', 409, 'code_mode_required');
    return this.transaction(() => {
      const old = this.get('SELECT * FROM codes WHERE event_id = ? AND id = ?', event.id, id);
      requireValue(old, 404, 'code_missing');
      const code = action === 'replace' ? musicCode() : null;
      if (code) this.run('UPDATE codes SET digest = ?, revoked = 0 WHERE id = ?',
        this.key(event.id, 'code', normalizeCode(code)), id);
      else this.run('UPDATE codes SET revoked = 1 WHERE id = ?', id);
      this.run('DELETE FROM code_sessions WHERE code_id = ?', id);
      return { no: old.no, code, quota: old.quota };
    });
  }

  redeem(event, browser, code) {
    requireValue(event.state !== 'draft' && event.mode === 'code', 409, 'code_mode_required');
    return this.transaction(() => {
      const grant = this.get('SELECT id FROM codes WHERE event_id = ? AND digest = ? AND revoked = 0',
        event.id, this.key(event.id, 'code', normalizeCode(code)));
      requireValue(grant, 403, 'invalid_code');
      this.run(`INSERT INTO code_sessions VALUES (?, ?, ?) ON CONFLICT(event_id, browser)
        DO UPDATE SET code_id = excluded.code_id`, event.id, this.key(event.id, 'browser', browser), grant.id);
    });
  }

  identity(event, browser, ip) {
    const browserKey = this.key(event.id, 'browser', browser);
    if (event.mode === 'code') {
      const code = this.get(`SELECT c.id, c.quota FROM code_sessions s JOIN codes c ON c.id = s.code_id
        WHERE s.event_id = ? AND s.browser = ? AND c.revoked = 0`, event.id, browserKey);
      return code ? { guest: code.id, key: code.id, quota: code.quota } : null;
    }
    const key = event.mode === 'ip' ? (ip && this.key(event.id, 'ip', ip)) : browserKey;
    return { guest: browserKey, key, quota: event.quota };
  }

  remaining(eventId, identity) {
    if (!identity?.key) return null;
    const used = this.get('SELECT count(*) AS used FROM requests WHERE event_id = ? AND quota_key = ? AND charged = 1',
      eventId, identity.key).used;
    return Math.max(0, identity.quota - used);
  }

  publicView(event, browser, ip) {
    const identity = this.identity(event, browser, ip);
    const state = this.availability(event);
    const showNowPlaying = Boolean(event.show_now_playing);
    const current = showNowPlaying && event.current_play && this.get('SELECT no, title, artist FROM plays WHERE event_id = ? AND id = ?',
      event.id, event.current_play);
    const showHistory = event.closed_at === null || this.now() - event.closed_at <= DAY;
    return { id: event.id, title: event.title, mode: event.mode, state, allowText: true, showNowPlaying,
      authenticated: Boolean(identity), remaining: this.remaining(event.id, identity), lastSeen: event.last_seen,
      current: current ? { ...current, state: event.current_state } : null,
      requests: identity && showHistory ? this.all(`SELECT ${REQUEST_COLUMNS} FROM requests
        WHERE event_id = ? AND guest = ? ORDER BY no DESC`, event.id, identity.guest) : [] };
  }

  submit(event, browser, ip, input) {
    return this.transaction(() => {
      const identity = this.identity(event, browser, ip);
      requireValue(identity, 403, 'code_required');
      const existing = this.get(`SELECT ${REQUEST_COLUMNS}, fingerprint FROM requests
        WHERE event_id = ? AND guest = ? AND send_key = ?`, event.id, identity.guest, input.key);
      const fingerprint = input.trackId ? `track:${input.trackId}` : `text:${fold(input.artist)}\n${fold(input.title)}`;
      if (existing) {
        requireValue(existing.fingerprint === fingerprint, 409, 'send_key_conflict');
        delete existing.fingerprint;
        return existing;
      }
      requireValue(this.availability(event) === 'open', 409, 'not_accepting');
      requireValue(identity.key, 503, 'ip_unavailable');
      const track = input.trackId
        ? this.get('SELECT title, artist FROM catalogue WHERE event_id = ? AND id = ?', event.id, input.trackId)
        : input;
      requireValue(track, 409, 'track_unavailable');
      const duplicate = input.trackId
        ? this.get(`SELECT 1 FROM requests WHERE event_id = ? AND track_id = ? AND status IN ${ACTIVE_REQUESTS}`,
          event.id, input.trackId)
        : this.get(`SELECT 1 FROM requests WHERE event_id = ? AND fingerprint = ? AND status IN ${ACTIVE_REQUESTS}`,
          event.id, fingerprint);
      requireValue(!duplicate, 409, 'duplicate');
      requireValue(this.remaining(event.id, identity) > 0, 409, 'quota_used');
      const pending = this.get("SELECT count(*) AS size FROM requests WHERE event_id = ? AND status IN ('new', 'preparing', 'attention')", event.id);
      requireValue(pending.size < event.max_pending && event.request_no < MAX_REQUESTS, 409, 'requests_full');
      const id = randomUUID();
      const no = event.request_no + 1;
      this.run('UPDATE events SET request_no = ? WHERE id = ?', no, event.id);
      this.run(`INSERT INTO requests (id, event_id, no, guest, quota_key, send_key, track_id, title, artist, fingerprint, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, event.id, no, identity.guest, identity.key, input.key,
      input.trackId ?? null, track.title, track.artist, fingerprint, this.now());
      return this.get(`SELECT ${REQUEST_COLUMNS} FROM requests WHERE id = ?`, id);
    });
  }

  decide(event, id, action, reason) {
    return this.transaction(() => {
      const request = this.get(`SELECT ${REQUEST_COLUMNS} FROM requests WHERE id = ? AND event_id = ?`, id, event.id);
      requireValue(request, 404, 'request_missing');
      if (action === 'prepare') {
        requireValue(['new', 'preparing', 'attention'].includes(request.status), 409, 'request_changed');
        this.run("UPDATE requests SET status = 'preparing', reason = NULL WHERE id = ?", id);
      } else if (action === 'attention') {
        requireValue(['preparing', 'attention'].includes(request.status), 409, 'request_changed');
        this.run("UPDATE requests SET status = 'attention', reason = 'unavailable' WHERE id = ?", id);
      } else if (action === 'restore') {
        requireValue(['preparing', 'attention', 'new'].includes(request.status), 409, 'request_changed');
        this.run("UPDATE requests SET status = 'new', reason = NULL WHERE id = ?", id);
      } else {
        requireValue(['new', 'preparing', 'attention', 'deferred', 'rejected'].includes(request.status), 409, 'request_changed');
        const refund = action === 'refund';
        this.run(`UPDATE requests SET status = 'rejected', position = NULL, charged = min(charged, ?),
          reason = CASE WHEN status = 'rejected' THEN reason ELSE ? END WHERE id = ?`,
          Number(!refund), REASONS.has(reason) ? reason : 'other', id);
      }
      return this.get(`SELECT ${REQUEST_COLUMNS} FROM requests WHERE id = ?`, id);
    });
  }

  applyQueue(event, queue) {
    const entries = new Map(queue.map(entry => [entry.id, entry]));
    for (const row of this.all(`SELECT id, status, position, deck FROM requests WHERE event_id = ?
      AND status IN ('preparing', 'attention', 'queued', 'deferred')`, event.id)) {
      const entry = entries.get(row.id);
      if (entry) {
        const status = entry.position === null ? 'deferred' : 'queued';
        if (row.status !== status || row.position !== entry.position || row.deck !== entry.deck) {
          this.run('UPDATE requests SET status = ?, deck = ?, position = ?, reason = NULL WHERE id = ?',
            status, entry.deck, entry.position, row.id);
        }
      } else if (row.status === 'queued' || row.status === 'deferred') {
        this.run("UPDATE requests SET status = 'attention', position = NULL, reason = 'removed' WHERE id = ?", row.id);
      }
    }
  }

  applyPlayback(event, message) {
    const play = this.get('SELECT * FROM plays WHERE event_id = ? AND id = ?', event.id, message.playId);
    if (message.kind === 'start') {
      if (play) return;
      const row = this.get('SELECT air_no, current_play FROM events WHERE id = ?', event.id);
      const no = row.air_no + 1;
      const request = message.requestId && this.get(`SELECT id FROM requests WHERE id = ? AND event_id = ?
        AND status IN ('queued', 'deferred', 'preparing', 'attention')`, message.requestId, event.id);
      if (row.current_play) this.finishPlay(event.id, row.current_play, 'interrupted');
      this.run('INSERT INTO plays VALUES (?, ?, ?, ?, ?, ?)', event.id, message.playId, no,
        message.title, message.artist, request?.id ?? null);
      this.run("UPDATE events SET air_no = ?, current_play = ?, current_state = 'playing' WHERE id = ?", no, message.playId, event.id);
      if (request) this.run("UPDATE requests SET status = 'playing', air_no = ?, position = NULL WHERE id = ?", no, request.id);
    } else if (play && message.kind === 'finish') {
      this.finishPlay(event.id, message.playId, message.outcome);
    } else if (play) {
      this.run('UPDATE events SET current_state = ? WHERE id = ? AND current_play = ?',
        message.kind === 'pause' ? 'paused' : 'playing', event.id, message.playId);
    }
  }

  finishPlay(eventId, playId, outcome) {
    this.run(`UPDATE requests SET status = ? WHERE status = 'playing' AND air_no =
      (SELECT no FROM plays WHERE event_id = ? AND id = ?) AND event_id = ?`, outcome, eventId, playId, eventId);
    this.run('UPDATE events SET current_play = NULL, current_state = NULL WHERE id = ? AND current_play = ?', eventId, playId);
  }

  sync(event, input) {
    if (event.state !== 'closed') this.transaction(() => {
      if (input.revision > event.current_revision) {
        if (input.queue !== undefined) this.applyQueue(event, input.queue);
        for (const message of input.playback) this.applyPlayback(event, message);
        this.run('UPDATE events SET current_revision = ? WHERE id = ?', input.revision, event.id);
      }
      this.run('UPDATE events SET last_seen = ? WHERE id = ?', this.now(), event.id);
    });
    const updated = this.get('SELECT * FROM events WHERE id = ?', event.id);
    return { event: this.summary(updated), revision: updated.current_revision,
      requests: this.all(`SELECT ${REQUEST_COLUMNS} FROM requests WHERE event_id = ? ORDER BY no DESC LIMIT ?`, event.id, MAX_REQUESTS) };
  }

  expire() {
    const now = this.now();
    this.transaction(() => {
      this.run('DELETE FROM pairing_codes WHERE expires_at <= ?', now);
      for (const event of this.all('SELECT id FROM events WHERE closed_at IS NULL AND ends_at <= ?', now)) this.closeEvent(event.id);
      this.run('DELETE FROM events WHERE closed_at < ?', now - 7 * DAY);
    });
  }

  close() { this.db.close(); }
}

module.exports = { RequestsStore, RequestError, requireValue, token };
