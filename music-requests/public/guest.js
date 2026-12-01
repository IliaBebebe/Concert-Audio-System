'use strict';

const eventId = /^\/e\/([A-Za-z0-9_-]{16})\/?$/.exec(location.pathname)?.[1];
const element = id => document.getElementById(id);
const errors = {
  event_missing: 'Мероприятие недоступно. Проверьте ссылку или заново откройте QR.',
  invalid_code: 'Такой код не действует. Проверьте карточку или обратитесь к организатору.',
  code_required: 'Введите действующий код, чтобы отправить заявку.',
  not_accepting: 'Сейчас заявки не принимаются. Проверьте состояние приёма ниже.',
  duplicate: 'Этот трек уже заказан. Выберите другой.',
  quota_used: 'Вы использовали все заявки на это мероприятие.',
  requests_full: 'Сейчас много заявок. Попробуйте чуть позже.',
  track_unavailable: 'Запись больше недоступна. Обновите результаты поиска.',
  rate_limited: 'Слишком много попыток. Попробуйте через минуту.',
  ip_unavailable: 'Не удалось определить адрес сети. Обратитесь к оператору.',
  closed: 'Мероприятие завершено.'
};
const states = {
  new: 'На рассмотрении', preparing: 'Готовится', deferred: 'Отложена оператором',
  attention: 'Уточняется оператором', rejected: 'Отклонена', interrupted: 'Воспроизведение прервано',
  unreviewed: 'Не рассмотрена', not_played: 'Не прозвучала до завершения'
};
const reasons = {
  unavailable: 'Запись недоступна', duplicate: 'Трек уже заказан', program: 'Решение оператора',
  removed: 'Оператор изменил очередь', other: 'Решение оператора'
};

let state;
let stateGeneration = 0;
let timer;
let refreshing = false;
let sending = false;
let redeeming = false;
let changingCode = false;
let selected = null;
let searchGeneration = 0;
let page = 0;
let query = '';
let initiallySearched = false;
let lastOwnList;
let pendingSend;

async function api(action, body, search = '') {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 8_000);
  try {
    const response = await fetch(`/api/v1/events/${eventId}/${action}${search}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abort.signal, cache: 'no-store'
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error), { code: result.error });
    return result;
  } finally { clearTimeout(timeout); }
}

function display(id, text) {
  const node = element(id);
  if (node.textContent !== text) node.textContent = text;
  node.hidden = !text;
}

function feedback(message, error = false) {
  const node = element('action-message');
  node.textContent = message;
  node.dataset.error = String(error);
}

function codeError(message) {
  display('code-error', message);
  const input = element('guest-code');
  input.setAttribute('aria-invalid', String(Boolean(message)));
  input.setAttribute('aria-describedby', message ? 'code-hint code-error' : 'code-hint');
}

function requestStatus(request) {
  if (request.status === 'playing') return `Сейчас играет · №${request.airNo}`;
  if (request.status === 'played') return `Прозвучала · №${request.airNo}`;
  if (request.status === 'queued') return `${request.position}-я среди заявок в очереди · дека ${request.deck}`;
  const detail = request.status === 'rejected' ? reasons[request.reason] : null;
  const refunded = request.status === 'rejected' && !request.charged;
  return [states[request.status] || 'Обрабатывается', detail, refunded && 'Право возвращено'].filter(Boolean).join('. ');
}

function renderOwn(requests) {
  const key = JSON.stringify(requests);
  if (lastOwnList === key) return;
  lastOwnList = key;
  element('own-empty').hidden = requests.length > 0;
  const rows = requests.map(request => {
    const row = document.createElement('li');
    row.className = 'own-item';
    const number = document.createElement('p');
    number.className = 'own-no';
    number.textContent = `Заявка №${request.no}`;
    const title = document.createElement('p');
    title.className = 'own-title';
    title.textContent = request.artist ? `${request.artist} — ${request.title}` : request.title;
    const status = document.createElement('p');
    status.className = 'own-status';
    status.textContent = requestStatus(request);
    row.append(number, title, status);
    return row;
  });
  element('own-list').replaceChildren(...rows);
}

function render(view, stale = false) {
  state = view;
  display('event-title', view.title);
  document.title = `${view.title} · Заявки CAS`;
  element('entry-hint').hidden = true;
  element('event-content').hidden = false;
  element('my-link').hidden = false;
  element('broadcast').hidden = false;
  element('broadcast').dataset.stale = String(stale || view.state === 'offline');
  const current = view.current;
  display('broadcast-label', stale || view.state === 'offline' ? 'Последний трек' : current?.state === 'paused' ? 'На паузе' : 'Сейчас играет');
  display('track-title', current?.title || 'Музыка сейчас не играет');
  display('track-artist', current?.artist || '');
  display('air-number', current ? `№${current.no}` : '');
  const time = view.lastSeen ? new Date(view.lastSeen).toLocaleTimeString('ru-RU') : '';
  const notices = { draft: 'Приём заявок ещё не открыт.', paused: 'Приём заявок на паузе.', closed: 'Мероприятие завершено.' };
  const offline = stale ? 'Не удалось обновить страницу.' : 'CAS потерял связь с сайтом. Приём приостановлен.';
  display('connection', stale || view.state === 'offline'
    ? `${offline}${time ? ` Последнее обновление в ${time}.` : ''}` : notices[view.state] || '');
  display('remaining', view.remaining == null ? '' : `Осталось заявок: ${view.remaining}`);
  const accepting = !stale && view.state === 'open' && view.authenticated && view.remaining > 0;
  element('code-form').hidden = view.mode !== 'code' || view.state === 'draft' || (view.authenticated && !changingCode);
  element('change-code').hidden = view.mode !== 'code' || !view.authenticated || changingCode;
  element('request-controls').hidden = !accepting;
  element('text-order').hidden = !view.allowText;
  renderOwn(view.requests);
  if (accepting && !initiallySearched) {
    initiallySearched = true;
    void searchCatalogue('', 0);
  }
}

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(poll, ms);
}

async function poll() {
  if (refreshing) return;
  refreshing = true;
  const generation = stateGeneration;
  let delay = document.hidden ? 20_000 : 4_000;
  try {
    const view = await api('view');
    if (generation === stateGeneration) render(view);
  } catch (error) {
    if (generation === stateGeneration) {
      if (state) render(state, true);
      else display('entry-hint', errors[error.code] || 'Сайт временно недоступен. Пробуем подключиться снова.');
    }
    delay = document.hidden ? 30_000 : 7_000;
  } finally {
    refreshing = false;
    schedule(delay);
  }
}

function renderTracks(tracks, append) {
  if (!append) {
    selected = null;
    element('results').replaceChildren();
    display('selection', '');
    element('catalogue-submit').disabled = true;
  }
  for (const track of tracks) {
    const label = document.createElement('label');
    label.className = 'track-option';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'track';
    radio.value = track.id;
    const text = document.createElement('span');
    const name = document.createElement('span');
    name.textContent = track.title;
    text.append(name);
    if (track.artist) {
      const artist = document.createElement('span');
      artist.className = 'quiet';
      artist.textContent = track.artist;
      text.append(artist);
    }
    radio.addEventListener('change', () => {
      selected = track;
      display('selection', `Выбран трек «${track.title}»`);
      element('catalogue-submit').disabled = sending;
    });
    label.append(radio, text);
    element('results').append(label);
  }
}

async function searchCatalogue(text, targetPage) {
  const generation = ++searchGeneration;
  const button = element('search-form').querySelector('button');
  const more = element('more-tracks');
  button.disabled = true;
  more.disabled = true;
  display('search-state', 'Ищем треки…');
  try {
    const params = new URLSearchParams({ q: text, page: targetPage });
    const result = await api('catalogue', undefined, `?${params}`);
    if (generation !== searchGeneration) return;
    query = text;
    page = targetPage;
    renderTracks(result.tracks, page > 0);
    element('catalogue-form').hidden = element('results').childElementCount === 0;
    more.hidden = !result.more;
    display('search-state', result.tracks.length ? '' : 'Треки не найдены. Попробуйте другое название.');
  } catch (error) {
    if (generation === searchGeneration) display('search-state', errors[error.code] || 'Поиск недоступен. Попробуйте ещё раз.');
  } finally {
    if (generation === searchGeneration) button.disabled = more.disabled = false;
  }
}

function sendKey(input) {
  const fingerprint = JSON.stringify(input);
  const storageKey = `cas-send-${eventId}`;
  try { pendingSend ||= JSON.parse(sessionStorage.getItem(storageKey)); } catch { /* Optional retry storage. */ }
  if (pendingSend?.fingerprint !== fingerprint) {
    pendingSend = { fingerprint, key: crypto.randomUUID() };
    try { sessionStorage.setItem(storageKey, JSON.stringify(pendingSend)); } catch { /* Private browsing can block storage. */ }
  }
  return pendingSend.key;
}

async function submit(input, form) {
  if (sending) return;
  sending = true;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  form.setAttribute('aria-busy', 'true');
  feedback('Отправляем заявку…');
  stateGeneration++;
  try {
    const result = await api('requests', { ...input, key: sendKey(input) });
    stateGeneration++;
    pendingSend = null;
    try { sessionStorage.removeItem(`cas-send-${eventId}`); } catch { /* Optional retry storage. */ }
    form.reset();
    if (form === element('catalogue-form')) {
      selected = null;
      display('selection', '');
    }
    render(result);
    feedback(`Заявка №${result.request.no} отправлена.`);
  } catch (error) {
    feedback(errors[error.code] || 'Нет подтверждения от сервера. Повторите отправку той же заявки.', true);
    void poll();
  } finally {
    sending = false;
    form.removeAttribute('aria-busy');
    button.disabled = form === element('catalogue-form') && selected === null;
  }
}

if (eventId) {
  display('entry-hint', 'Подключаемся к мероприятию…');
  element('code-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (redeeming) return;
    redeeming = true;
    const form = event.currentTarget;
    const button = form.querySelector('button');
    const input = element('guest-code');
    button.disabled = true;
    codeError('');
    stateGeneration++;
    try {
      const view = await api('redeem', { code: input.value.trim() });
      stateGeneration++;
      changingCode = false;
      form.reset();
      render(view);
      feedback('Код принят.');
      if (!element('request-controls').hidden) element('track-query').focus();
    } catch (error) {
      const message = errors[error.code] || 'Не удалось проверить код. Попробуйте ещё раз.';
      if (error.code === 'invalid_code') codeError(message);
      feedback(message, true);
    } finally { redeeming = false; button.disabled = false; }
  });
  element('guest-code').addEventListener('input', () => codeError(''));
  element('change-code').addEventListener('click', () => {
    changingCode = true;
    render(state, element('broadcast').dataset.stale === 'true');
    element('guest-code').focus();
  });
  element('search-form').addEventListener('submit', event => {
    event.preventDefault();
    void searchCatalogue(element('track-query').value.trim(), 0);
  });
  element('more-tracks').addEventListener('click', () => void searchCatalogue(query, page + 1));
  element('catalogue-form').addEventListener('submit', event => {
    event.preventDefault();
    if (selected) void submit({ trackId: selected.id }, event.currentTarget);
  });
  element('text-form').addEventListener('submit', event => {
    event.preventDefault();
    void submit({ title: element('text-track').value.trim(), artist: element('text-artist').value.trim() }, event.currentTarget);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void poll(); });
  window.addEventListener('online', () => void poll());
  void poll();
}
