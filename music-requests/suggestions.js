'use strict';

const MUSICBRAINZ_URL = 'https://musicbrainz.org/ws/2/recording';
const DEEZER_URL = 'https://api.deezer.com/search/track';
const CACHE_TTL = 15 * 60_000;
const CACHE_SIZE = 500;
const MIN_INTERVAL = 1_100;

const clean = (value, limit) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, limit) : '';

function createTrackSuggestions({ fetcher = fetch, now = Date.now } = {}) {
  const cache = new Map();
  const pending = new Map();
  let nextSearchAt = 0;
  let musicBrainzRetryAt = 0;

  async function fetchJson(url) {
    try {
      const response = await fetcher(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'CASMusicRequests/1.0 (https://music.rexcorp.space/)' },
        signal: AbortSignal.timeout(2_500), redirect: 'error'
      });
      return response.ok ? await response.json() : null;
    } catch { return null; }
  }

  async function lookup(words) {
    if (now() >= musicBrainzRetryAt) {
      const url = new URL(MUSICBRAINZ_URL);
      url.search = new URLSearchParams({
        query: words.map(word => {
          const term = word.length > 1 ? `${word}*` : word;
          return `(recording:${term} OR artist:${term})`;
        }).join(' AND '),
        fmt: 'json', limit: '20'
      });
      const results = await fetchJson(url);
      if (!results) musicBrainzRetryAt = now() + 30_000;
      if (Array.isArray(results?.recordings) && results.recordings.length) {
        return results.recordings.map(recording => ({
          title: recording?.title,
          artist: Array.isArray(recording?.['artist-credit']) ? recording['artist-credit'].map(entry => {
            const name = clean(entry?.name || entry?.artist?.name, 120);
            return name + (typeof entry?.joinphrase === 'string' ? entry.joinphrase : '');
          }).join('') : ''
        }));
      }
    }

    const url = new URL(DEEZER_URL);
    url.search = new URLSearchParams({ q: words.join(' '), limit: '12' });
    const results = await fetchJson(url);
    return Array.isArray(results?.data) ? results.data.map(track => ({ title: track?.title, artist: track?.artist?.name })) : [];
  }

  return async function suggest(input) {
    const words = input.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 8);
    if (!words || words.join('').length < 3) return [];
    const key = words.join(' ');
    const cached = cache.get(key);
    if (cached?.expires > now()) return cached.tracks;
    if (pending.has(key)) return pending.get(key);

    // Keep the shared provider within its request rate without making guests wait in a long queue.
    const delay = Math.max(0, nextSearchAt - now());
    if (delay > 1_500 || pending.size >= 4) return [];
    nextSearchAt = now() + delay + MIN_INTERVAL;

    const search = (async () => {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const tracks = new Map();
      for (const recording of await lookup(words)) {
        const title = clean(recording.title, 160);
        const artist = clean(recording.artist, 120);
        if (!title) continue;
        const fingerprint = `${title}\n${artist}`.normalize('NFKC').toLowerCase();
        if (!tracks.has(fingerprint)) tracks.set(fingerprint, { title, artist });
        if (tracks.size === 6) break;
      }
      const results = [...tracks.values()];
      cache.delete(key);
      cache.set(key, { tracks: results, expires: now() + (results.length ? CACHE_TTL : 15_000) });
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
      return results;
    })().catch(() => []).finally(() => pending.delete(key));
    pending.set(key, search);
    return search;
  };
}

module.exports = { createTrackSuggestions };
