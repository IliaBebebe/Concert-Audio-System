/* Network access stays in main; the panel receives metadata and managed local files. */
const ONLINE_SOURCE_NAMES = { soundcloud: 'SoundCloud', yandex: 'Яндекс Музыка', youtube: 'YouTube' };

class CASOnlinePanel {
  constructor(mixer) {
    this.mixer = mixer;
    this.api = window.electronAPI;
    this.panel = document.getElementById('onlineMusicPanel');
    this.results = document.getElementById('onlineResults');
    this.status = document.getElementById('onlineStatus');
    this.jobs = new Map();
    this.rows = new Map();
    this.failures = new Map();
    this.searchGeneration = 0;
    this.source = 'all';
    this.view = 'search';
    this.searchTracks = [];
    this.libraryTracks = [];
    this.removing = new Set();
    this.searched = false;
    this.searchWarnings = [];
    this.searchBusy = false;
    try {
      const saved = JSON.parse(localStorage.getItem('casOnlinePanel') || '{}');
      if (saved.source === 'all' || Object.hasOwn(ONLINE_SOURCE_NAMES, saved.source)) this.source = saved.source;
      if (['A', 'B'].includes(saved.deck)) document.getElementById('onlineTargetDeck').value = saved.deck;
      this.panel.open = saved.open === true;
    } catch { /* An unavailable preference store must not disable online music. */ }
    this.selectSource(this.source);
    this.panel.addEventListener('toggle', () => {
      document.getElementById('openOnlineSearch')?.setAttribute('aria-expanded', String(this.panel.open));
      this.savePreferences();
    });
    document.getElementById('onlineTargetDeck').addEventListener('change', () => {
      this.savePreferences();
      for (const id of this.rows.keys()) this.refreshRow(id);
    });
    document.getElementById('onlineQuery').addEventListener('input', () => {
      if (this.searchBusy) this.cancelSearch();
      this.resetSearch();
    });
    document.getElementById('onlineLibraryQuery').addEventListener('input', () => this.filterLibrary());
    document.getElementById('onlineSearchForm').addEventListener('submit', event => {
      event.preventDefault();
      if (this.searchBusy) this.cancelSearch(); else this.search();
    });
    document.getElementById('onlineSearchButton').addEventListener('click', event => {
      if (this.searchBusy) { event.preventDefault(); this.cancelSearch(); }
    });
    document.querySelectorAll('[data-online-source]').forEach(button => button.addEventListener('click', () => {
      this.selectSource(button.dataset.onlineSource);
      if (document.getElementById('onlineQuery').value.trim()) this.search();
    }));
    document.getElementById('onlineBrowseButton').addEventListener('click', () => this.showSearch());
    document.getElementById('onlineSavedButton').addEventListener('click', () => this.showLibrary());
    document.getElementById('onlineAccountsButton')?.addEventListener('click', () => this.openAccounts());
    for (const source of ['yandex', 'youtube', 'soundcloud']) {
      for (const action of ['connect', 'disconnect', 'open']) {
        document.getElementById(`account-${source}-${action}`)?.addEventListener('click', () => this.accountAction(source, action));
      }
    }
    for (const topic of ['chrome', 'firefox']) {
      document.getElementById(`account-help-${topic}`)?.addEventListener('click', async () => {
        try {
          const result = await this.api.openOnlineAccountsHelp(topic);
          if (!result.success) this.accountStatus(result.error, true);
        } catch { this.accountStatus('Не удалось открыть справку. Проверьте браузер.', true); }
      });
    }
    document.getElementById('onlineFolderButton').addEventListener('click', async () => {
      try {
        const result = await this.api.openOnlineLibrary();
        if (!result.success) this.setStatus(result.error, true);
      } catch { this.setStatus('Не удалось открыть папку сохранённых треков.', true); }
    });
    this.api.onOnlineProgress(progress => this.updateProgress(progress));
    this.resetSearch();
  }

  accountStatus(message, error = false) {
    const status = document.getElementById('onlineAccountsStatus');
    status.textContent = message;
    status.classList.toggle('is-error', error);
  }

  async refreshAccounts() {
    const result = await this.api.getOnlineAccountsStatus();
    if (!result.success) throw new Error(result.error);
    for (const source of ['yandex', 'youtube', 'soundcloud']) {
      const saved = result.data[source] === true;
      document.getElementById(`account-${source}-state`).classList.toggle('is-saved', saved);
      document.getElementById(`account-${source}-state`).textContent = saved ? 'Данные входа сохранены' : 'Пока не подключён';
      document.getElementById(`account-${source}-disconnect`).hidden = !saved;
      document.getElementById(`account-${source}-connect`).textContent = source === 'yandex'
        ? saved ? 'Войти заново' : 'Войти в Яндекс'
        : saved ? 'Заменить файл' : 'Выбрать cookies.txt';
      const button = document.getElementById(`account-${source}-connect`);
      button.setAttribute('aria-label', `${button.textContent}: ${ONLINE_SOURCE_NAMES[source]}`);
    }
  }

  async openAccounts() {
    const dialog = document.getElementById('onlineAccountsDialog');
    if (!dialog.open) dialog.showModal();
    if (this.accountsBusy) return;
    this.accountStatus('');
    try { await this.refreshAccounts(); }
    catch (error) { this.accountStatus(error.message, true); }
  }

  async accountAction(source, action) {
    if (this.accountsBusy) return;
    this.accountsBusy = true;
    for (const service of ['yandex', 'youtube', 'soundcloud']) {
      for (const name of ['connect', 'disconnect', 'open']) document.getElementById(`account-${service}-${name}`).setAttribute('aria-disabled', 'true');
    }
    try {
      const result = await this.api.manageOnlineAccounts({ source, action });
      if (!result.success) throw new Error(result.error);
      this.accountStatus(result.data);
      await this.refreshAccounts();
    } catch (error) { this.accountStatus(error.message, true); }
    finally {
      this.accountsBusy = false;
      for (const service of ['yandex', 'youtube', 'soundcloud']) {
        for (const name of ['connect', 'disconnect', 'open']) document.getElementById(`account-${service}-${name}`).removeAttribute('aria-disabled');
      }
    }
  }

  savePreferences() {
    try { localStorage.setItem('casOnlinePanel', JSON.stringify({ source: this.source, deck: document.getElementById('onlineTargetDeck').value, open: this.panel.open })); } catch {}
  }

  selectSource(source) {
    this.source = source;
    document.querySelectorAll('[data-online-source]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.onlineSource === source)));
    this.savePreferences();
  }

  resetSearch() {
    this.searched = false;
    this.searchTracks = [];
    this.searchWarnings = [];
    this.showWarnings();
    this.render([]);
    this.setStatus('');
  }

  setView(view) {
    this.view = view;
    document.getElementById('onlineSearchControls').hidden = view !== 'search';
    document.getElementById('onlineLibraryControls').hidden = view !== 'library';
    this.results.setAttribute('aria-label', view === 'search' ? 'Результаты поиска' : 'Сохранённые треки');
    document.getElementById('onlineBrowseButton').setAttribute('aria-pressed', String(view === 'search'));
    document.getElementById('onlineSavedButton').setAttribute('aria-pressed', String(view === 'library'));
  }

  setStatus(message, error = false) {
    this.status.textContent = message;
    this.status.classList.toggle('is-error', error);
    this.hasError = error;
    this.updateSummary();
  }

  showOutcome(message, label, action) {
    this.setStatus(message);
    const show = this.button('Показать', action, 'online-reveal');
    show.setAttribute('aria-label', label);
    this.status.append(show);
  }

  async revealSaved(id) {
    await this.showLibrary();
    if (this.view !== 'library') return;
    const entry = this.rows.get(id);
    if (!entry) return;
    entry.queue.focus({ preventScroll: true });
    entry.row.scrollIntoView({ block: 'nearest' });
  }

  revealInDeck(deckId, path) {
    const deck = this.mixer.decks[deckId];
    const index = deck.tracks.findIndex(track => track.path === path);
    if (index < 0) {
      this.setStatus(`Трека уже нет в деке ${deckId}.`);
      return;
    }
    // Reveal the queue without selecting a track for playback or replacing a cued player.
    if (this.mixer.viewMode !== 'split' && this.mixer.viewMode !== deckId) this.mixer.setViewMode('split');
    const selector = `#tracksContainer${deckId} .track-btn[data-index="${index}"]`;
    if (deck.filterQuery && !document.querySelector(selector)) {
      document.getElementById('trackSearchInput' + deckId).value = '';
      this.mixer.filterTracksInDeck(deckId, '');
    }
    this.panel.open = false;
    const button = document.querySelector(selector);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest' });
  }

  setBusy(busy) {
    this.searchBusy = busy;
    const button = document.getElementById('onlineSearchButton');
    button.textContent = busy ? 'Отмена' : 'Найти';
    button.type = busy ? 'button' : 'submit';
    if (busy) this.results.setAttribute('aria-busy', 'true'); else this.results.removeAttribute('aria-busy');
    this.updateSummary();
  }

  updateSummary() {
    const summary = document.getElementById('onlineSummaryState');
    summary.textContent = this.jobs.size ? `Загрузки: ${this.jobs.size}` : this.searchBusy ? 'Поиск…' : this.hasError ? 'Ошибка' : this.summaryText || 'Поиск и загрузка';
    summary.classList.toggle('is-working', this.jobs.size > 0 || this.searchBusy);
    summary.classList.toggle('is-error', !!this.hasError && !this.jobs.size && !this.searchBusy);
  }

  showWarnings(warnings = []) {
    const element = document.getElementById('onlineWarnings');
    element.hidden = !warnings.length;
    element.open = false;
    document.getElementById('onlineWarningTitle').textContent = warnings.length
      ? 'Нет результатов из ' + warnings.map(w => ONLINE_SOURCE_NAMES[w.source] || 'сервиса').join(', ') : '';
    document.getElementById('onlineWarningDetails').textContent = warnings.map(w => w.message).join('\n');
  }

  showSearch() {
    if (this.view === 'search') { document.getElementById('onlineQuery').focus(); return; }
    ++this.searchGeneration;
    this.api.cancelOnlineSearch?.();
    this.setBusy(false);
    this.setView('search');
    this.render(this.searchTracks);
    this.showWarnings(this.searchWarnings);
    this.setStatus('');
    document.getElementById('onlineQuery').focus();
  }

  cancelSearch() {
    ++this.searchGeneration;
    this.api.cancelOnlineSearch?.();
    this.setBusy(false);
    this.resetSearch();
    this.setStatus('Поиск остановлен.');
  }

  renderLoading() {
    this.results.replaceChildren(); this.rows.clear();
    this.summaryText = '';
    document.getElementById('onlineToolbar').hidden = true;
    for (let i = 0; i < 3; i++) {
      const row = document.createElement('li');
      row.className = 'online-skeleton'; row.setAttribute('aria-hidden', 'true');
      for (let j = 0; j < 2; j++) row.append(document.createElement('span'));
      this.results.append(row);
    }
  }

  async search() {
    const query = document.getElementById('onlineQuery').value.trim();
    if (!query) { this.setStatus('Введите название трека или ссылку.', true); return; }
    const generation = ++this.searchGeneration;
    this.setView('search'); this.showWarnings(); this.renderLoading();
    this.searchTracks = []; this.searchWarnings = []; this.searched = false;
    this.setStatus('');
    this.setBusy(true);
    try {
      const result = await this.api.searchOnline(query, this.source);
      if (generation !== this.searchGeneration) return;
      if (!result.success) throw new Error(result.error);
      const { tracks, warnings = [] } = Array.isArray(result.data) ? { tracks: result.data } : result.data;
      this.searched = true;
      this.searchTracks = tracks; this.searchWarnings = warnings;
      this.render(tracks); this.showWarnings(warnings);
    } catch (error) {
      if (generation === this.searchGeneration) {
        this.renderEmpty('Не удалось выполнить поиск', error.message, 'Повторить поиск', () => this.search());
        this.setStatus('', true);
      }
    } finally { if (generation === this.searchGeneration) this.setBusy(false); }
  }

  async showLibrary({ refresh = false } = {}) {
    const generation = ++this.searchGeneration;
    this.api.cancelOnlineSearch?.(); this.setBusy(false);
    this.setView('library'); this.showWarnings();
    if (!refresh) {
      this.libraryTracks = [];
      document.getElementById('onlineLibraryQuery').value = '';
      this.renderLoading();
      this.setStatus('Открываем сохранённые треки…');
    }
    this.results.setAttribute('aria-busy', 'true');
    try {
      const result = await this.api.getOnlineLibrary();
      if (generation !== this.searchGeneration) return;
      if (!result.success) throw new Error(result.error);
      this.libraryTracks = result.data;
      const bytes = result.data.reduce((sum, track) => sum + (track.size || 0), 0);
      this.librarySize = bytes < 1024 * 1024
        ? Math.ceil(bytes / 1024) + ' КБ'
        : (bytes / (1024 * 1024)).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' МБ';
      this.filterLibrary();
      if (!refresh) this.setStatus('');
    } catch (error) {
      if (generation === this.searchGeneration) {
        this.renderEmpty('Не удалось открыть библиотеку', error.message, 'Повторить', () => this.showLibrary());
        this.setStatus('', true);
      }
    } finally { if (generation === this.searchGeneration) this.results.removeAttribute('aria-busy'); }
  }

  filterLibrary() {
    const normalize = value => value.toLowerCase().replace(/ё/g, 'е');
    const words = normalize(document.getElementById('onlineLibraryQuery').value.trim()).split(/\s+/);
    this.render(this.libraryTracks.filter(track => {
      const haystack = normalize(`${track.title} ${track.artist} ${ONLINE_SOURCE_NAMES[track.source]}`);
      return words.every(word => haystack.includes(word));
    }));
    this.updateSummary();
  }

  button(label, action, className = '') {
    const button = document.createElement('button');
    button.type = 'button'; button.className = `online-btn ${className}`.trim(); button.textContent = label;
    button.addEventListener('click', action);
    return button;
  }

  renderEmpty(title, text, actionLabel, action) {
    this.results.replaceChildren(); this.rows.clear();
    document.getElementById('onlineToolbar').hidden = true;
    const row = document.createElement('li'); row.className = 'online-empty';
    row.setAttribute('role', 'status');
    const heading = document.createElement('strong'); heading.textContent = title;
    const description = document.createElement('p'); description.textContent = text;
    row.append(heading, description);
    if (action) row.append(this.button(actionLabel, action));
    this.results.append(row);
  }

  render(tracks) {
    const saved = this.view === 'library';
    const toolbar = document.getElementById('onlineToolbar');
    toolbar.hidden = !tracks.length;
    this.summaryText = saved ? `Сохранено: ${this.libraryTracks.length}` : this.searched ? `Найдено: ${tracks.length}` : '';
    const filtered = saved && tracks.length < this.libraryTracks.length;
    document.getElementById('onlineCount').textContent = filtered
      ? `Найдено: ${tracks.length} из ${this.libraryTracks.length}`
      : saved ? `${this.summaryText} · ${this.librarySize}` : this.summaryText;
    this.results.replaceChildren(); this.rows.clear();
    this.results.scrollTop = 0;
    if (!tracks.length) {
      if (saved && !this.libraryTracks.length) {
        this.renderEmpty('Пока нет сохранённых треков', 'В поиске нажмите «Скачать» рядом с треком.', 'Перейти к поиску', () => this.showSearch());
      } else if (saved) {
        this.renderEmpty('Совпадений нет', 'Попробуйте другое название или исполнителя.', 'Сбросить фильтр', () => {
          const input = document.getElementById('onlineLibraryQuery');
          input.value = ''; input.focus(); this.filterLibrary();
        });
      } else if (this.searched) {
        this.renderEmpty('Ничего не найдено', 'Измените запрос, выберите другой сервис или вставьте ссылку на один трек.');
      }
      return;
    }
    for (const track of tracks) {
      const row = document.createElement('li'); row.className = 'online-result';
      const source = track.source || 'youtube';
      const badge = document.createElement('span'); badge.className = `online-provider online-provider-${source}`;
      badge.textContent = source === 'soundcloud' ? 'SC' : source === 'yandex' ? 'Я' : 'YT'; badge.setAttribute('aria-hidden', 'true');
      const info = document.createElement('div'); info.className = 'online-track-info';
      const title = document.createElement('strong'); title.textContent = track.title; title.title = track.title;
      const detail = document.createElement('span');
      const duration = track.duration ? `${Math.floor(track.duration / 60)}:${String(Math.floor(track.duration % 60)).padStart(2, '0')}` : 'Время уточняется';
      detail.textContent = `${track.artist} · ${duration}`;
      const origin = document.createElement('span'); origin.className = 'online-track-origin';
      info.append(title, detail, origin);
      const actions = document.createElement('div'); actions.className = 'online-track-actions';
      const download = this.button('Скачать', () => this.prepare(track, false, { downloadOnly: true }), 'online-download');
      download.setAttribute('aria-label', `Скачать без добавления в деку: ${track.title}`);
      download.title = 'Сохранить в CAS без добавления в деку';
      const queue = this.button('В очередь', () => this.prepare(track, false));
      const play = this.button('Запустить', () => this.prepare(track, true), 'online-play');
      if (!saved) actions.append(download);
      actions.append(queue, play);
      if (this.view === 'library') {
        const remove = this.button('Удалить', () => this.remove(track), 'online-remove');
        remove.setAttribute('aria-label', `Удалить из библиотеки: ${track.title}`);
        actions.append(remove);
      }
      const feedback = document.createElement('div'); feedback.className = 'online-track-feedback'; feedback.hidden = true;
      feedback.setAttribute('role', 'alert');
      row.append(badge, info, actions, feedback);
      this.rows.set(track.onlineId, { track, row, actions, origin, feedback, download, queue, play });
      this.refreshRow(track.onlineId); this.results.append(row);
    }
  }

  refreshRow(id) {
    const entry = this.rows.get(id);
    if (!entry) return;
    const job = this.jobs.get(id);
    const { track, download, queue, play } = entry;
    const deck = document.getElementById('onlineTargetDeck').value;
    const busy = !!job || this.removing.has(id);
    // Keep keyboard focus on the initiating button. The action handlers guard against repeats.
    entry.actions.querySelectorAll('button').forEach(button => {
      button.disabled = busy && button !== document.activeElement;
      if (busy) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    });
    const moveFocus = track.path && document.activeElement === download;
    download.hidden = !!track.path;
    if (moveFocus) queue.focus({ preventScroll: true });
    queue.setAttribute('aria-label', `В очередь деки ${deck}: ${track.title}`);
    play.setAttribute('aria-label', `Запустить на деке ${deck}: ${track.title}`);
    queue.title = `${track.path ? 'Добавить' : 'Скачать и добавить'} в деку ${deck} без запуска`;
    play.title = `${track.path ? 'Запустить' : 'Скачать и сразу запустить'} на деке ${deck}`;
    entry.origin.classList.toggle('is-saved', !!track.path);
    entry.origin.textContent = `${ONLINE_SOURCE_NAMES[track.source || 'youtube']}${track.path && this.view === 'search' ? ' · Сохранён в CAS' : ''}`;
    const failure = this.failures.get(id);
    entry.feedback.hidden = !failure; entry.feedback.replaceChildren();
    if (failure) {
      const message = document.createElement('p'); message.textContent = failure;
      entry.feedback.append(message, this.button('Аккаунты', () => this.openAccounts()), this.button('Другие источники', () => this.findAlternatives(track)));
    }
  }

  findAlternatives(track) {
    document.getElementById('onlineQuery').value = `${track.artist} ${track.title}`.slice(0, 300);
    this.selectSource('all'); this.search();
  }

  async remove(track) {
    if (this.jobs.has(track.onlineId) || this.removing.has(track.onlineId)) return;
    const decks = Object.keys(this.mixer.decks).filter(id => this.mixer.decks[id].tracks.some(item => item.path === track.path));
    const pads = [...this.mixer.soundEffects].filter(([, item]) => item.path === track.path).map(([index]) => index + 1);
    if (decks.length || pads.length) {
      const hints = [];
      if (decks.length) hints.push(`После выступления смените плейлист в ${decks.length === 1 ? 'деке' : 'деках'} ${decks.join(' и ')}.`);
      if (pads.length) hints.push(`Очистите ${pads.length === 1 ? 'пэд' : 'пэды'} ${pads.join(', ')}.`);
      this.setStatus('Трек используется. ' + hints.join(' '), true);
      return;
    }
    if (!window.confirm(`Удалить «${track.title}» из сохранённых? Файл будет удалён с диска.`)) return;
    this.removing.add(track.onlineId);
    this.refreshRow(track.onlineId);
    try {
      const result = await this.api.removeOnlineTrack(track.onlineId);
      if (!result.success) throw new Error(result.error);
      this.setStatus('«' + track.title + '» удалён из библиотеки.');
      this.searchTracks = this.searchTracks.map(item => item.onlineId === track.onlineId ? { onlineId: item.onlineId, source: item.source, title: item.title, artist: item.artist, duration: item.duration, sourceUrl: item.sourceUrl } : item);
      this.failures.delete(track.onlineId);
      if (this.view === 'library') {
        await this.showLibrary({ refresh: true });
        if (this.view === 'library') document.getElementById('onlineLibraryQuery').focus();
      } else {
        const entry = this.rows.get(track.onlineId);
        if (entry) delete entry.track.path;
      }
    } catch (error) { this.setStatus(error.message, true); }
    finally { this.removing.delete(track.onlineId); this.refreshRow(track.onlineId); }
  }

  updateProgress({ id, stage, percent }) {
    const job = this.jobs.get(id);
    if (!job || job.cancelled) return;
    const state = stage === 'queued' ? 'Ожидание' : stage === 'processing' ? 'Обработка' : `Загрузка${Number.isFinite(percent) ? ` ${Math.round(percent)}%` : '…'}`;
    job.stage.textContent = `${state} · ${job.destination}`;
    if (stage === 'downloading' && Number.isFinite(percent)) job.progress.value = percent; else job.progress.removeAttribute('value');
  }

  async prepare(track, autoplay, { downloadOnly = false } = {}) {
    if (this.jobs.has(track.onlineId) || this.removing.has(track.onlineId)) return;
    const deckId = document.getElementById('onlineTargetDeck').value;
    const target = downloadOnly ? null : this.mixer.captureOnlineTarget(deckId, autoplay);
    const destination = downloadOnly ? 'Сохранённые' : autoplay ? `Запуск на деке ${deckId}` : `Очередь деки ${deckId}`;
    this.setStatus('');
    const row = document.createElement('li'); row.className = 'online-job';
    const info = document.createElement('div'); info.className = 'online-job-info';
    const title = document.createElement('strong'); title.textContent = track.title;
    const stage = document.createElement('span'); stage.textContent = `Подготовка · ${destination}`;
    const progress = document.createElement('progress'); progress.max = 100; progress.setAttribute('aria-label', `Подготовка: ${track.title}`);
    info.append(title, stage, progress);
    const job = { stage, progress, destination, cancelled: false };
    const cancel = this.button('Отмена', async () => {
      job.cancelled = true; cancel.disabled = true; stage.textContent = 'Отмена подготовки…';
      try { await this.api.cancelOnlineTrack(track.onlineId); } catch { /* Local intent is cancelled even if IPC has closed. */ }
    });
    cancel.setAttribute('aria-label', `Отмена подготовки: ${track.title}`);
    row.append(info, cancel);
    const jobsElement = document.getElementById('onlineJobs'); jobsElement.hidden = false; jobsElement.append(row);
    this.failures.delete(track.onlineId); this.jobs.set(track.onlineId, job);
    this.refreshRow(track.onlineId); this.updateSummary();
    try {
      const result = await this.api.prepareOnlineTrack(track.onlineId);
      if (job.cancelled) throw new Error('Подготовка отменена');
      if (!result.success || !result.data) throw new Error(result.error || 'Не удалось подготовить трек');
      for (const item of this.searchTracks) {
        if (item.onlineId === track.onlineId) item.path = result.data.path;
      }
      track.path = result.data.path;
      const visibleTrack = this.rows.get(track.onlineId)?.track;
      if (visibleTrack) visibleTrack.path = result.data.path;
      const title = track.title.length > 48 ? track.title.slice(0, 47) + '…' : track.title;
      if (downloadOnly) {
        this.showOutcome(`«${title}» в «Сохранённых»`, 'Показать в сохранённых', () => this.revealSaved(track.onlineId));
      } else {
        const added = this.mixer.insertOnlineTrack(result.data, target, autoplay);
        if (added) {
          this.showOutcome(`${autoplay ? 'Запуск на деке' : 'В очереди деки'} ${deckId} · ${title}`,
            'Показать в деке ' + deckId, () => this.revealInDeck(deckId, result.data.path));
        } else {
          this.showOutcome('Дека или воспроизведение изменились. Трек в «Сохранённых».',
            'Показать в сохранённых', () => this.revealSaved(track.onlineId));
        }
      }
      if (this.view === 'library' && !this.libraryTracks.some(item => item.onlineId === track.onlineId)) {
        await this.showLibrary({ refresh: true });
      }
    } catch (error) {
      if (!job.cancelled) this.failures.set(track.onlineId, error.message);
      this.setStatus(job.cancelled ? 'Загрузка отменена.' : this.rows.has(track.onlineId) ? '' : error.message, !job.cancelled);
    } finally {
      this.jobs.delete(track.onlineId); row.remove(); jobsElement.hidden = this.jobs.size === 0;
      this.refreshRow(track.onlineId); this.updateSummary();
      const actions = this.rows.get(track.onlineId)?.actions;
      if (document.activeElement && actions?.contains(document.activeElement)) {
        document.activeElement.scrollIntoView({ block: 'nearest' });
      }
    }
  }
}
if (typeof window !== 'undefined') window.CASOnlinePanel = CASOnlinePanel;
if (typeof module !== 'undefined') module.exports = { CASOnlinePanel };
