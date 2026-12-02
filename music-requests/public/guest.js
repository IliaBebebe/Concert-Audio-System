'use strict';

const eventId = /^\/e\/([A-Za-z0-9_-]{16})\/?$/.exec(location.pathname)?.[1];
const element = id => document.getElementById(id);
const trackQuery = element('track-query');
const errors = {
  event_missing: 'Мероприятие недоступно. Проверьте ссылку или заново откройте QR.',
  invalid_code: 'Такой код не действует. Проверьте карточку или обратитесь к организатору.',
  code_required: 'Введите действующий код, чтобы отправить заявку.',
  not_accepting: 'Приём заявок на паузе. Попробуйте чуть позже.',
  duplicate: 'Этот трек уже заказан. Выберите другой.',
  quota_used: 'Вы использовали все заявки на это мероприятие.',
  requests_full: 'Сейчас много заявок. Попробуйте чуть позже.',
  invalid_data: 'Проверьте название трека и повторите отправку.',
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
let suggestionTimer;
let suggestionAbort;
let suggestions = [];
let activeOption = -1;
let lastOwnList;
let pendingSend;

async function api(action, body, search = '', signal) {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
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
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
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
  element('my-requests').hidden = requests.length === 0;
  const rows = requests.map(request => {
    const row = document.createElement('li');
    row.className = 'own-item';
    const number = document.createElement('p');
    number.className = 'own-meta';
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
  element('broadcast').hidden = view.showNowPlaying === false;
  element('broadcast').dataset.stale = String(stale || view.state === 'offline');
  const current = view.showNowPlaying === false ? null : view.current;
  display('broadcast-label', stale || view.state === 'offline' ? 'Последний трек' : current?.state === 'paused' ? 'На паузе' : 'Сейчас играет');
  display('track-title', current?.title || 'Музыка сейчас не играет');
  display('track-artist', current?.artist || '');
  display('air-number', current ? `№${current.no}` : '');
  const time = view.lastSeen ? new Date(view.lastSeen).toLocaleTimeString('ru-RU') : '';
  const notices = { draft: 'Приём заявок ещё не открыт.', paused: 'Приём заявок на паузе.', closed: 'Мероприятие завершено.' };
  const offline = stale ? 'Не удалось обновить страницу.' : 'CAS потерял связь с сайтом. Приём приостановлен.';
  display('connection', stale || view.state === 'offline'
    ? `${offline}${time ? ` Последнее обновление в ${time}.` : ''}` : notices[view.state] || '');
  const remaining = view.remaining === 0 ? 'Лимит заявок исчерпан'
    : view.remaining === 1 ? 'Доступна 1 заявка' : view.remaining > 1 ? `Доступно ${view.remaining} заявки` : '';
  display('remaining', changingCode ? '' : remaining);
  const accepting = !stale && view.state === 'open' && view.authenticated && view.remaining > 0;
  element('code-form').hidden = view.mode !== 'code' || view.state === 'draft' || (view.authenticated && !changingCode);
  element('change-code').hidden = view.mode !== 'code' || !view.authenticated || changingCode;
  element('request-form').hidden = !accepting || changingCode;
  if (element('request-form').hidden) closeSuggestions();
  renderOwn(view.requests);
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

function closeSuggestions() {
  clearTimeout(suggestionTimer);
  suggestionAbort?.abort();
  suggestionAbort = null;
  suggestions = [];
  activeOption = -1;
  const list = element('track-suggestions');
  if (!list.hidden) list.replaceChildren();
  list.hidden = true;
  trackQuery.setAttribute('aria-expanded', 'false');
  trackQuery.removeAttribute('aria-activedescendant');
}

function chooseSuggestion(index) {
  selected = suggestions[index];
  trackQuery.value = selected.artist ? `${selected.artist} — ${selected.title}` : selected.title;
  closeSuggestions();
}

function showSuggestions(tracks) {
  suggestions = tracks;
  const list = element('track-suggestions');
  list.replaceChildren(...suggestions.map((track, index) => {
    const option = document.createElement('li');
    option.id = `track-option-${index}`;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    const title = document.createElement('span');
    title.className = 'suggestion-title';
    title.textContent = track.title;
    option.append(title);
    if (track.artist) {
      const artist = document.createElement('span');
      artist.className = 'quiet';
      artist.textContent = track.artist;
      option.append(artist);
    }
    option.addEventListener('click', () => chooseSuggestion(index));
    return option;
  }));
  list.hidden = suggestions.length === 0;
  trackQuery.setAttribute('aria-expanded', String(!list.hidden));
}

function searchWhileTyping(event) {
  trackQuery.setCustomValidity('');
  selected = null;
  closeSuggestions();
  const query = trackQuery.value.trim().slice(0, 100);
  if (event?.isComposing || query.length < 3 || element('request-form').hidden) return;
  suggestionTimer = setTimeout(async () => {
    const controller = new AbortController();
    suggestionAbort = controller;
    try {
      const params = new URLSearchParams({ q: query });
      const { tracks } = await api('suggestions', undefined, `?${params}`, controller.signal);
      if (suggestionAbort === controller) showSuggestions(tracks);
    } catch { /* The entered title can still be submitted. */ }
    finally { if (suggestionAbort === controller) suggestionAbort = null; }
  }, 420);
}

function suggestionsKeydown(event) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Tab' || event.key === 'Escape') {
    if (event.key === 'Escape' && suggestions.length) event.preventDefault();
    closeSuggestions();
    return;
  }
  if (!suggestions.length) return;
  if (event.key === 'Enter' && activeOption >= 0) {
    event.preventDefault();
    chooseSuggestion(activeOption);
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const previous = activeOption;
    const step = event.key === 'ArrowDown' ? 1 : -1;
    activeOption = previous < 0 && step < 0 ? suggestions.length - 1
      : (previous + step + suggestions.length) % suggestions.length;
    if (previous >= 0) element(`track-option-${previous}`).setAttribute('aria-selected', 'false');
    const option = element(`track-option-${activeOption}`);
    option.setAttribute('aria-selected', 'true');
    trackQuery.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }
}

function enteredTrack() {
  if (selected) return selected;
  const text = trackQuery.value.trim();
  const split = /^(.+?)\s+[-–—]\s+(.+)$/.exec(text);
  return split ? { artist: split[1].slice(0, 120), title: split[2].slice(0, 160) }
    : { title: text, artist: '' };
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
  trackQuery.readOnly = true;
  closeSuggestions();
  form.setAttribute('aria-busy', 'true');
  feedback('Отправляем заявку…');
  stateGeneration++;
  try {
    const result = await api('requests', { ...input, key: sendKey(input) });
    stateGeneration++;
    pendingSend = null;
    try { sessionStorage.removeItem(`cas-send-${eventId}`); } catch { /* Optional retry storage. */ }
    form.reset();
    selected = null;
    render(result);
    feedback(`Заявка №${result.request.no} отправлена.`);
  } catch (error) {
    feedback(errors[error.code] || 'Нет подтверждения от сервера. Повторите отправку той же заявки.', true);
    void poll();
  } finally {
    sending = false;
    form.removeAttribute('aria-busy');
    trackQuery.readOnly = false;
    button.disabled = false;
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
      if (!element('request-form').hidden) trackQuery.focus();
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
  trackQuery.addEventListener('input', searchWhileTyping);
  trackQuery.addEventListener('compositionend', searchWhileTyping);
  trackQuery.addEventListener('keydown', suggestionsKeydown);
  element('track-suggestions').addEventListener('mousedown', event => event.preventDefault());
  document.addEventListener('pointerdown', event => {
    if (!element('track-search').contains(event.target)) closeSuggestions();
  });
  element('request-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!trackQuery.value.trim()) {
      trackQuery.setCustomValidity('Введите название трека.');
      trackQuery.reportValidity();
      return;
    }
    void submit(enteredTrack(), event.currentTarget);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void poll(); });
  window.addEventListener('online', () => void poll());
  void poll();
}
