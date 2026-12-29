const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.children = []; this.listeners = {}; this.dataset = {}; this.attributes = {};
    this.value = ''; this.hidden = false; this.textContent = '';
    this.classList = { toggle() {} };
  }
  addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
  async emit(name) {
    const event = { target: this, prevented: false, preventDefault() { this.prevented = true; } };
    for (const callback of this.listeners[name] || []) await callback(event);
    return event;
  }
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  getAttribute(name) { return this.attributes[name]; }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(selector === 'button' && child.tagName === 'BUTTON' ? [child] : []), ...child.querySelectorAll(selector)]); }
  focus() { this.focused = true; }
  showModal() { this.open = true; }
}

test('account setup opens a native dialog and reports errors without duplicate requests', async () => {
  let reply, calls = 0;
  const { panel, elements } = panelFixture({ manageOnlineAccounts: request => { assert.equal(request.source, 'youtube'); calls++; return new Promise(resolve => { reply = resolve; }); } });
  await elements.onlineAccountsButton.emit('click');
  assert.equal(elements.onlineAccountsDialog.open, true);
  const button = elements['account-youtube-connect'];
  const first = button.emit('click');
  await button.emit('click');
  assert.equal(calls, 1);
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  reply({ success: false, error: 'Sign-in cancelled' });
  await first;
  assert.equal(button.getAttribute('aria-disabled'), undefined);
  assert.equal(elements.onlineAccountsStatus.textContent, 'Sign-in cancelled');
  assert.equal(panel.accountsBusy, false);
});

test('saved imports also pass through preparation so an old preview cannot bypass validation', async () => {
  let requested;
  const { panel, inserted } = panelFixture({ prepareOnlineTrack: async id => {
    requested = id;
    return { success: false, error: 'Full recording unavailable' };
  } });
  await panel.prepare({ onlineId: 'soundcloud-123', source: 'soundcloud', title: 'Old preview', duration: 30, path: '/library/soundcloud-123.m4a' }, true);
  assert.equal(requested, 'soundcloud-123');
  assert.equal(inserted.length, 0);
});

function panelFixture(overrides = {}) {
  const elements = Object.fromEntries([...fs.readFileSync(require.resolve('../index.html'), 'utf8').matchAll(/id="([^"]+)"/g)].map(match => [match[1], new Element()]));
  elements.onlineTargetDeck.value = 'A';
  const sources = ['all', 'soundcloud', 'yandex', 'youtube'].map(source => Object.assign(new Element('button'), { dataset: { onlineSource: source } }));
  const api = { onOnlineProgress() {}, cancelOnlineSearch: async () => ({}), cancelOnlineTrack: async () => ({}), getOnlineLibrary: async () => ({ success: true, data: [] }), getOnlineAccountsStatus: async () => ({ success: true, data: {} }), ...overrides };
  const storage = new Map();
  const context = { document: { getElementById: id => elements[id], createElement: tag => new Element(tag), querySelectorAll: () => sources }, window: { electronAPI: api }, localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(require.resolve('../online-ui'), 'utf8'), context);
  const inserted = [], captured = [];
  const mixer = {
    decks: { A: { tracks: [] }, B: { tracks: [] } }, soundEffects: new Map(),
    captureOnlineTarget: (deck, autoplay) => { const target = { deck, autoplay }; captured.push(target); return target; },
    insertOnlineTrack: (...args) => { inserted.push(args); return true; }
  };
  return { panel: new context.window.CASOnlinePanel(mixer), elements, inserted, captured, mixer };
}

test('cancel search still works with a cleared required input and ignores a late response', async () => {
  let reply, cancellations = 0;
  const { panel, elements } = panelFixture({
    searchOnline: () => new Promise(resolve => { reply = resolve; }),
    cancelOnlineSearch: async () => { cancellations++; }
  });
  elements.onlineQuery.value = 'song';
  const pending = panel.search();
  assert.equal(elements.onlineSearchButton.type, 'button');
  elements.onlineQuery.value = '';
  const click = await elements.onlineSearchButton.emit('click');
  assert.equal(click.prevented, true);
  assert.equal(cancellations, 1);
  reply({ success: true, data: { tracks: [{ title: 'Late result' }], warnings: [] } });
  await pending;
  assert.equal(panel.rows.size, 0);
  assert.match(elements.onlineStatus.textContent, /Поиск остановлен/);
  assert.equal(elements.onlineSearchButton.type, 'submit');
});

test('preparation captures its deck and cancellation prevents a late successful reply from inserting audio', async () => {
  let reply, cancelled;
  const { panel, elements, captured, inserted } = panelFixture({
    prepareOnlineTrack: () => new Promise(resolve => { reply = resolve; }),
    cancelOnlineTrack: async id => { cancelled = id; }
  });
  elements.onlineTargetDeck.value = 'B';
  const track = { onlineId: 'soundcloud-123', source: 'soundcloud', title: 'Song', artist: 'Artist' };
  const pending = panel.prepare(track, true);
  elements.onlineTargetDeck.value = 'A';
  assert.equal(captured[0].deck, 'B');
  await elements.onlineJobs.children[0].children[1].emit('click');
  reply({ success: true, data: { ...track, path: '/library/song.m4a' } });
  await pending;
  assert.equal(cancelled, track.onlineId);
  assert.equal(inserted.length, 0);
  assert.equal(elements.onlineJobs.hidden, true);
});

test('prepared audio keeps the captured target and untrusted titles are rendered as plain text', async () => {
  let reply;
  const { panel, elements, inserted } = panelFixture({ prepareOnlineTrack: () => new Promise(resolve => { reply = resolve; }) });
  const title = '<img src=x onerror=alert(1)>';
  const track = { onlineId: 'soundcloud-123', source: 'soundcloud', title, artist: 'Artist' };
  panel.render([track]);
  assert.equal(panel.rows.get(track.onlineId).row.children[1].children[0].textContent, title);
  elements.onlineTargetDeck.value = 'B';
  const pending = panel.prepare(track, false);
  elements.onlineTargetDeck.value = 'A';
  reply({ success: true, data: { ...track, path: '/library/song.m4a' } });
  await pending;
  assert.equal(inserted[0][1].deck, 'B');
  assert.equal(inserted[0][2], false);
  assert.match(panel.rows.get(track.onlineId).origin.textContent, /Сохранён в CAS/);
  assert.equal(panel.rows.get(track.onlineId).actions.children[0].disabled, false);
});

test('download alone leaves both decks and the current play intent untouched', async () => {
  const track = { onlineId: 'soundcloud-100', title: 'Вечер', source: 'soundcloud', artist: 'Маяк' };
  const { panel, elements, captured, inserted } = panelFixture({
    searchOnline: async () => ({ success: true, data: { tracks: [track] } }),
    prepareOnlineTrack: async id => ({ success: true, data: { ...track, path: '/saved/' + id } })
  });
  assert.equal(elements.onlineResults.children.length, 0);
  assert.equal(elements.onlineToolbar.hidden, true);
  elements.onlineQuery.value = 'Вечер';
  await panel.search();
  assert.equal(elements.onlineToolbar.hidden, false);
  const row = panel.rows.get(track.onlineId);
  await row.download.emit('click');
  assert.equal(row.download.hidden, true);
  assert.equal(captured.length, 0);
  assert.equal(inserted.length, 0);
  assert.match(elements.onlineStatus.textContent, /Сохранённых/);
  await row.queue.emit('click');
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0][2], false);
});

test('a protected saved file indicates which deck and pad still use it', async () => {
  const { panel, mixer, elements } = panelFixture();
  const track = { onlineId: 'soundcloud-123', path: '/saved/example.m4a' };
  mixer.decks.B.tracks.push(track);
  mixer.soundEffects.set(2, { path: track.path });
  await panel.remove(track);
  assert.match(elements.onlineStatus.textContent, /деке B/);
  assert.match(elements.onlineStatus.textContent, /пэд 3/);
  assert.equal(panel.removing.size, 0);
});

test('a completed download updates the open library and keeps its current filter', async () => {
  const track = { onlineId: 'yandexmusic-1', title: 'Лёд', artist: 'Свет', source: 'yandex' };
  const saved = [];
  let finish;
  const { panel, elements } = panelFixture({
    getOnlineLibrary: async () => ({ success: true, data: [...saved] }),
    prepareOnlineTrack: () => new Promise(resolve => { finish = resolve; })
  });
  const pending = panel.prepare(track, false, { downloadOnly: true });
  await panel.showLibrary();
  elements.onlineLibraryQuery.value = 'ЛЕД свет';
  await elements.onlineLibraryQuery.emit('input');
  saved.push({ ...track, path: '/saved/track.m4a' });
  finish({ success: true, data: saved[0] });
  await pending;
  assert.equal(panel.rows.size, 1);
  assert.equal(elements.onlineLibraryQuery.value, 'ЛЕД свет');
  elements.onlineLibraryQuery.value = 'другой трек';
  await elements.onlineLibraryQuery.emit('input');
  assert.equal(panel.rows.size, 0);
  await elements.onlineResults.querySelectorAll('button')[0].emit('click');
  assert.equal(panel.rows.size, 1);
  assert.equal(elements.onlineLibraryQuery.value, '');
});

test('a link does not change the default search service and editing a query clears stale results', async () => {
  const { panel, elements } = panelFixture({
    searchOnline: async () => ({ success: true, data: { source: 'youtube', tracks: [] } })
  });
  panel.selectSource('yandex');
  elements.onlineQuery.value = 'https://youtu.be/01234567890';
  await panel.search();
  assert.equal(panel.source, 'yandex');
  assert.equal(elements.onlineResults.children[0].children[0].textContent, 'Ничего не найдено');
  elements.onlineQuery.value = 'новое название';
  await elements.onlineQuery.emit('input');
  assert.equal(elements.onlineResults.children.length, 0);
  assert.equal(elements.onlineToolbar.hidden, true);
});

test('typing over a pending search invalidates late replies without cancelling downloads', async () => {
  let resolveSearch, cancelled = 0;
  const { panel, elements } = panelFixture({
    searchOnline: () => new Promise(resolve => { resolveSearch = resolve; }),
    cancelOnlineSearch: async () => { cancelled++; }
  });
  elements.onlineQuery.value = 'old';
  const pending = panel.search();
  elements.onlineQuery.value = 'new';
  await elements.onlineQuery.emit('input');
  resolveSearch({ success: true, data: { tracks: [{ title: 'Old', onlineId: 'old' }] } });
  await pending;
  assert.equal(cancelled, 1);
  assert.equal(panel.searchBusy, false);
  assert.equal(panel.rows.size, 0);
  assert.equal(elements.onlineSearchButton.type, 'submit');
});
