(function (root) {
    'use strict';

    const SYNC_INTERVAL_MS = 2500;
    const ID = /^[A-Za-z0-9_-]{16,64}$/;
    const REVIEW = new Set(['new', 'preparing', 'attention', 'deferred']);
    const LIVE = new Set(['new', 'preparing', 'attention', 'deferred', 'queued', 'playing']);
    const STATES = { new: 'Новая', preparing: 'Подготовка', attention: 'Требует внимания', deferred: 'Отложена' };
    const ERRORS = {
        invalid_pairing: 'Код подключения недействителен или уже использован.',
        operator_auth: 'Подключите CAS разовым кодом оператора.',
        unreachable: 'Сайт недоступен. Проверьте подключение к интернету.',
        service_unavailable: 'Сервис заявок временно недоступен.',
        resume_required: 'Подключите мероприятие в настройках CAS.',
        lease_changed: 'Мероприятие подключили из другого CAS. При необходимости подключитесь заново.',
        event_exists: 'У этого CAS уже есть мероприятие. Подключите его или завершите перед созданием нового.',
        event_changed: 'Мероприятие изменилось. Повторите действие.',
        event_missing: 'Мероприятие недоступно.',
        feature_disabled: 'Включите заявки в настройках CAS.',
        empty_catalogue: 'Опубликуйте каталог или создайте мероприятие с заявками вне каталога.',
        invalid_data: 'Проверьте параметры. Время завершения должно быть в пределах двух суток.',
        catalogue_size: 'В каталог можно опубликовать до 2 000 записей. Выберите меньшую подборку.',
        closed: 'Мероприятие завершено.',
        track_unavailable: 'Файл недоступен. Выберите другую запись или верните заявку гостю.',
        duplicate: 'Эта запись уже стоит в очереди по другой заявке.',
        target_changed: 'Подборка целевой деки изменилась. Выберите деку и повторите добавление.',
        storage_failed: 'CAS не смог сохранить очередь. Проверьте доступ к профилю и повторите добавление.',
        rate_limited: 'Слишком много запросов. Повторите действие через минуту.',
        code_capacity: 'Для мероприятия выпущено максимальное количество кодов.',
        request_changed: 'Заявка уже изменилась. Дождитесь обновления списка.'
    };
    const MODE_HINT = {
        code: 'Один код в руки. Остаток сохраняется при смене сети и телефона.',
        browser: 'Лимит действует в браузере гостя. Другой профиль получает отдельный лимит.',
        ip: 'Гости с общим IP, например в Wi-Fi зала, используют одну квоту. Новый IP получает новую квоту.'
    };
    const element = id => document.getElementById(id);
    const error = code => Object.assign(new Error(ERRORS[code] || 'Не удалось выполнить действие.'), { code });
    const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
    const clean = (text, max) => String(text ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);

    class CASMusicRequests {
        constructor(app) {
            this.app = app;
            this.api = window.electronAPI;
            this.state = { requests: [], enabled: false };
            this.playback = [];
            this.playheads = new Map();
            this.finished = new Set();
            this.busyRequests = new Set();
            this.recentCodes = new Map();
            this.preview = [];
            this.matchResultsVersion = 0;
            this.timer = null;
        }

        async initialize() {
            this.bindUI();
            try { this.setState(await this.call('status')); } catch (reason) { this.message('requestsSettingsMessage', reason.message, true); }
        }

        async call(action, input) {
            const result = await this.api.musicRequests(action, input);
            if (!result?.success) {
                if (result?.status) this.setState(result.status);
                throw error(result?.code);
            }
            return result.data;
        }

        message(id, text, failed = false) {
            const node = element(id);
            setText(node, text);
            node.dataset.error = String(failed);
        }

        async run(button, messageId, work) {
            if (button) button.disabled = true;
            try {
                this.message(messageId, '');
                await work();
            } catch (reason) { this.message(messageId, reason.message || 'Не удалось выполнить действие.', true); }
            finally {
                if (button) button.disabled = false;
                this.renderSettings();
            }
        }

        bindUI() {
            const start = new Date(Date.now() + 6 * 60 * 60 * 1000);
            element('requestsEndsAt').value = new Date(start.valueOf() - start.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
            const settings = (id, work) => element(id).addEventListener('click', event =>
                void this.run(event.currentTarget, 'requestsSettingsMessage', work));
            const form = (id, messageId, work) => element(id).addEventListener('submit', event => {
                event.preventDefault();
                const formData = new FormData(event.currentTarget);
                void this.run(event.submitter, messageId, () => work(formData, event.submitter));
            });
            element('requestsEnabled').addEventListener('change', event => {
                const enabled = event.currentTarget.checked;
                void this.run(event.currentTarget, 'requestsSettingsMessage', async () => {
                    const state = await this.call('enable', { enabled });
                    this.setState(state);
                    if (state.pausePending) this.message('requestsSettingsMessage', 'Сайт приостановит приём после истечения связи с CAS.');
                });
            });
            form('requestsPairForm', 'requestsSettingsMessage', async fields => {
                this.setState(await this.call('pair', { code: fields.get('code').trim() }));
                element('requestsPairForm').reset();
                this.message('requestsSettingsMessage', this.state.credentialSaved
                    ? 'CAS подключён.' : 'CAS подключён на время сеанса. Системное хранилище ключей недоступно.');
            });
            element('requestsMode').addEventListener('change', event => setText(element('requestsModeHint'), MODE_HINT[event.target.value]));
            form('requestsEventForm', 'requestsSettingsMessage', async fields => {
                const payload = { title: fields.get('title'), mode: fields.get('mode'), quota: Number(fields.get('quota')),
                    endsAt: new Date(fields.get('endsAt')).valueOf(), maxPending: Number(fields.get('maxPending')),
                    allowText: fields.get('allowText') === 'on' };
                if (!payload.title.trim() || !Number.isFinite(payload.endsAt)) throw error('invalid_data');
                this.setState(await this.call('create', payload));
                element('requestsCodeQuota').value = String(payload.quota);
                this.message('requestsSettingsMessage', 'Мероприятие создано. Подготовьте каталог и откройте приём.');
            });
            settings('requestsResume', () => this.attach(this.state.event.id));
            settings('requestsFindEvent', async () => {
                const { events, status } = await this.call('list');
                this.setState(status);
                const event = events.find(item => item.state !== 'closed');
                if (!event) { this.message('requestsSettingsMessage', 'Открытых мероприятий нет.'); return; }
                await this.attach(event.id);
            });
            element('requestsTargetDeck').addEventListener('change', event => {
                const deck = event.currentTarget.value;
                void this.run(event.currentTarget, 'requestsSettingsMessage', async () => this.setState(await this.call('target', { deck })));
            });
            settings('requestsPreview', () => this.previewCatalogue());
            settings('requestsPublish', async () => {
                const result = await this.call('catalogue', { tracks: this.preview });
                this.setState(result.status);
                element('requestsCatalogueDialog').close();
                this.message('requestsSettingsMessage', `Опубликовано треков: ${result.count}.`);
            });
            settings('requestsOpen', () => this.control('open'));
            settings('requestsPause', () => this.control('pause'));
            settings('requestsClose', async () => {
                if (window.confirm('Завершить мероприятие? Гостевые коды и приём заявок закроются.')) await this.control('close');
            });
            settings('requestsShowQr', async () => {
                const result = await this.call('qr');
                element('requestsQrImage').src = result.image;
                element('requestsGuestUrl').value = result.url;
                this.message('requestsQrMessage', '');
                element('requestsQrDialog').showModal();
            });
            element('requestsCopyLink').addEventListener('click', () => {
                void this.copy(element('requestsGuestUrl').value, 'requestsQrMessage', element('requestsGuestUrl'));
            });
            element('requestsOpenSite').addEventListener('click', () => this.api.openExternal(element('requestsGuestUrl').value));
            settings('requestsCodes', async () => {
                this.recentCodes.clear();
                this.renderNewCodes();
                this.message('requestsCodesMessage', '');
                await this.refreshCodes();
                element('requestsCodeQuota').value = String(this.state.event.quota);
                element('requestsCodesDialog').showModal();
            });
            form('requestsCodesForm', 'requestsCodesMessage', async fields => {
                const result = await this.call('issue-codes', { count: Number(fields.get('count')), quota: Number(fields.get('quota')) });
                for (const code of result.codes) this.recentCodes.set(code.no, code);
                this.renderNewCodes();
                await this.refreshCodes();
            });
            element('requestsCodesDialog').addEventListener('close', () => {
                this.recentCodes.clear();
                this.renderNewCodes();
            });
            element('requestsCopyCodes').addEventListener('click', () => void this.copy(
                [...this.recentCodes.values()].map(item => `№${item.no}\t${item.code}`).join('\n'), 'requestsCodesMessage'));
            element('requestsPrintCodes').addEventListener('click', () => window.print());
            element('openMusicRequests').addEventListener('click', () => {
                this.renderInbox(true);
                element('musicRequestsInbox').showModal();
                this.schedule(0);
            });
            element('musicRequestsInbox').addEventListener('close', () => this.closeMatch());
            element('requestsMatchCancel').addEventListener('click', () => this.closeMatch());
            form('requestsMatchForm', 'requestsMatchMessage', (_fields, button) => this.findMatches(button?.value || 'local'));
        }

        async copy(text, messageId, input) {
            try {
                await navigator.clipboard.writeText(text);
                this.message(messageId, 'Скопировано.');
            } catch {
                input?.select();
                this.message(messageId, 'Выделите нужный текст и скопируйте его с клавиатуры.', true);
            }
        }

        async attach(id) {
                this.setState(await this.call('attach', { id }));
            this.message('requestsSettingsMessage', 'Подключено. Проверьте входящие и откройте приём.');
        }

        async control(action) {
            if (action === 'close') await this.synchronize();
            this.setState(await this.call('control', { action }));
            const messages = { open: 'Приём открыт.', pause: 'Приём новых заявок на паузе.', close: 'Мероприятие завершено.' };
            this.message('requestsSettingsMessage', messages[action]);
        }

        setState(state) {
            const changed = state.event?.id !== this.state.event?.id || !state.linked;
            this.state = state;
            if (changed) {
                this.playback = [];
                this.current = null;
                this.playheads.clear();
                this.finished.clear();
            }
            if (!state.linked) clearTimeout(this.timer);
            else if (!this.syncing) this.schedule(0);
            if (this.broadcasting() && !this.current && this.app.isPlaying && !this.app.isPaused && this.app.musicPlayer?.playing()) {
                this.started(this.app.musicPlayerTrack, this.app.musicPlayerToken, this.app.playingDeck);
            }
            this.renderSettings();
            this.renderInbox();
        }

        renderSettings() {
            const { event, linked, connected, enabled, paired, targetDeck, catalogueCount } = this.state;
            const active = Boolean(event && event.state !== 'closed');
            element('requestsEnabled').checked = Boolean(enabled);
            element('requestsSettingsBody').hidden = !enabled;
            element('requestsPairForm').hidden = Boolean(paired);
            element('requestsPairedSettings').hidden = !paired;
            element('requestsRestoreActions').hidden = Boolean(linked);
            element('requestsResume').hidden = !active;
            element('requestsEventForm').hidden = Boolean(active || linked);
            element('requestsEventControls').hidden = !(active && linked);
            element('requestsCodes').hidden = event?.mode !== 'code';
            element('requestsTargetDeck').value = targetDeck || 'B';
            element('requestsOpen').hidden = event?.state === 'open';
            element('requestsPause').hidden = event?.state !== 'open';
            const eventName = element('requestsEventName');
            eventName.hidden = !(paired && active);
            setText(eventName, event?.title || '');
            setText(element('requestsCatalogueCount'), `Опубликовано треков: ${catalogueCount || 0}`);
            const status = !enabled ? 'Функция выключена' : !paired ? 'Требуется подключение CAS' : !linked
                ? (active ? 'Мероприятие ожидает подключения' : 'CAS подключён. Создайте мероприятие.') : !connected
                    ? 'Нет связи с сайтом' : ({ open: 'Приём открыт', paused: 'Приём на паузе', draft: 'Черновик мероприятия' }[event.state]);
            setText(element('requestsConnection'), status);
            if (event?.lastSeen) element('requestsConnection').title = `Последний обмен в ${new Date(event.lastSeen).toLocaleTimeString('ru-RU')}`;
            const count = this.state.requests.filter(row => row.status === 'new' || row.status === 'attention').length;
            const inbox = element('openMusicRequests');
            inbox.hidden = !enabled || !linked;
            setText(inbox, count ? `Заявки (${count})` : 'Заявки');
        }

        async previewCatalogue() {
            const selection = element('requestsCatalogueSource').value;
            let tracks;
            if (selection === 'saved') {
                const library = await this.api.getOnlineLibrary();
                if (!library.success) throw error('track_unavailable');
                tracks = library.data;
            } else tracks = selection === 'both' ? [...this.app.decks.A.tracks, ...this.app.decks.B.tracks] : this.app.decks[selection].tracks;
            this.preview = [...new Map(tracks.filter(track => track?.path).map(track => [track.path, {
                path: track.path, title: clean(this.app.getTrackTitle(track), 160) || 'Без названия', artist: clean(track.artist, 120)
            }])).values()];
            if (this.preview.length > 2000) throw error('catalogue_size');
            setText(element('requestsPreviewCount'), `Треков в подборке: ${this.preview.length}. Гости увидят эти названия и исполнителей.`);
            element('requestsPreviewList').replaceChildren(...this.preview.map(track => {
                const li = document.createElement('li');
                li.textContent = track.artist ? `${track.artist} — ${track.title}` : track.title;
                return li;
            }));
            element('requestsCatalogueDialog').showModal();
        }

        button(label, work, key) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'toolbar-button';
            button.textContent = label;
            if (key) button.dataset.requestAction = key;
            button.addEventListener('click', () => work(button));
            return button;
        }

        renderNewCodes() {
            element('requestsNewCodes').hidden = this.recentCodes.size === 0;
            element('requestsPrintList').replaceChildren(...[...this.recentCodes.values()].map(item => {
                const row = document.createElement('li');
                row.textContent = `№${item.no}   ${item.code}`;
                return row;
            }));
        }

        async refreshCodes() {
            const { codes } = await this.call('codes');
            element('requestsCodeList').replaceChildren(...codes.map(code => {
                const row = document.createElement('li');
                const text = document.createElement('span');
                text.textContent = `№${code.no} · ${code.revoked ? 'Отозван' : code.remaining ? `Осталось ${code.remaining} из ${code.quota}` : 'Лимит исчерпан'}`;
                const actions = document.createElement('div');
                actions.className = 'requests-actions';
                const change = action => button => void this.run(button, 'requestsCodesMessage', async () => {
                    if (!window.confirm(`${action === 'replace' ? 'Перевыпустить' : 'Отозвать'} код №${code.no}? Старый код перестанет действовать.`)) return;
                    const result = await this.call('change-code', { id: code.id, action });
                    this.recentCodes.delete(code.no);
                    if (result.code) this.recentCodes.set(code.no, result);
                    this.renderNewCodes();
                    await this.refreshCodes();
                });
                actions.append(this.button('Перевыпустить', change('replace')));
                if (!code.revoked) actions.append(this.button('Отозвать', change('revoke')));
                row.append(text, actions);
                return row;
            }));
        }

        renderInbox(force = false) {
            const list = element('requestsInboxList');
            const rows = this.state.requests.filter(row => REVIEW.has(row.status));
            const key = JSON.stringify([rows, [...this.busyRequests], this.state.targetDeck]);
            if (!force && key === this.inboxKey) return;
            this.inboxKey = key;
            const focused = list.contains(document.activeElement) ? document.activeElement.dataset.requestAction : null;
            list.replaceChildren(...rows.map(request => this.requestRow(request)));
            element('requestsInboxEmpty').hidden = rows.length > 0;
            if (focused) [...list.querySelectorAll('button')].find(button => button.dataset.requestAction === focused)?.focus();
        }

        requestRow(request) {
            const row = document.createElement('li');
            const label = document.createElement('strong');
            label.textContent = `№${request.no} · ${request.title}${request.artist ? ` — ${request.artist}` : ''}`;
            const status = document.createElement('span');
            status.className = 'requests-muted';
            status.textContent = request.status === 'preparing' && !this.busyRequests.has(request.id)
                ? 'Подготовка прервана. Можно повторить.' : STATES[request.status];
            const actions = document.createElement('div');
            actions.className = 'requests-actions';
            const deck = document.createElement('select');
            deck.setAttribute('aria-label', `Дека для заявки №${request.no}`);
            deck.append(new Option('Дека A', 'A'), new Option('Дека B', 'B'));
            deck.value = this.state.targetDeck;
            const reason = document.createElement('select');
            reason.setAttribute('aria-label', `Причина отказа по заявке №${request.no}`);
            reason.append(new Option('Решение оператора', 'program'), new Option('Запись недоступна', 'unavailable'),
                new Option('Трек уже заказан', 'duplicate'));
            const add = this.button('В очередь', () => void this.addRequest(request, null, deck.value), `${request.id}-add`);
            const find = this.button('Выбрать запись', () => this.openMatch(request, deck.value), `${request.id}-find`);
            const reject = this.button('Отклонить', () => void this.reject(request, false, reason.value), `${request.id}-reject`);
            const refund = this.button('Отклонить и вернуть', () => void this.reject(request, true, reason.value), `${request.id}-refund`);
            if (request.status !== 'deferred') {
                actions.append(deck);
                if (request.trackId) actions.append(add);
                actions.append(find);
            }
            actions.append(reason, reject, refund);
            for (const button of actions.children) button.disabled = this.busyRequests.has(request.id);
            row.append(label, status, actions);
            return row;
        }

        async reject(request, refund, reasonCode) {
            if (this.busyRequests.has(request.id)) return;
            if (request.status === 'deferred' && !window.confirm(`Снять заявку №${request.no}? Трек останется обычной строкой деки.`)) return;
            this.busyRequests.add(request.id);
            this.renderInbox();
            try {
                await this.call('decide', { id: request.id, action: refund ? 'refund' : 'reject', reason: reasonCode });
                for (const deckId of ['A', 'B']) {
                    // Keep the operator's playlist entry while clearing its association with the rejected request.
                    for (const track of this.app.decks[deckId].tracks) {
                        if (track.guestRequest?.id === request.id) delete track.guestRequest;
                    }
                }
                this.app.saveStoredDataImmediate();
                this.message('requestsInboxMessage', refund ? `Заявка №${request.no} отклонена. Право возвращено.` : `Заявка №${request.no} отклонена.`);
                if (this.match?.id === request.id) this.closeMatch();
            } catch (reason) { this.message('requestsInboxMessage', reason.message, true); }
            finally { this.busyRequests.delete(request.id); this.renderInbox(); this.schedule(0); }
        }

        openMatch(request, deck) {
            this.match = request;
            this.matchDeck = deck;
            this.matchResultsVersion++;
            element('requestsMatchPanel').hidden = false;
            element('requestsMatchQuery').value = clean(`${request.artist || ''} ${request.title}`, 160);
            element('requestsMatchResults').replaceChildren();
            this.message('requestsMatchMessage', '');
            element('requestsMatchQuery').focus();
        }

        closeMatch() {
            this.match = null;
            this.matchResultsVersion++;
            element('requestsMatchPanel').hidden = true;
            element('requestsMatchResults').replaceChildren();
        }

        async findMatches(source) {
            const request = this.match;
            if (!request) return;
            const version = ++this.matchResultsVersion;
            const query = element('requestsMatchQuery').value.trim();
            if (!query) return;
            this.message('requestsMatchMessage', 'Ищем запись…');
            let tracks;
            if (source === 'online') {
                if (/https?:\/\/|www\./i.test(query)) throw new Error('Для заявки введите название записи и исполнителя.');
                const response = await this.api.searchOnline(query, 'all');
                if (!response.success) throw new Error('Не удалось выполнить поиск онлайн.');
                tracks = Array.isArray(response.data) ? response.data : response.data.tracks;
            } else {
                const saved = await this.api.getOnlineLibrary();
                const words = query.toLowerCase().split(/\s+/);
                tracks = [...new Map([...this.app.decks.A.tracks, ...this.app.decks.B.tracks, ...(saved.data || [])]
                    .filter(track => track.path).map(track => [track.path, track])).values()].filter(track => {
                    const text = `${this.app.getTrackTitle(track)} ${track.artist || ''}`.toLowerCase();
                    return words.every(word => text.includes(word));
                });
            }
            if (version !== this.matchResultsVersion) return;
            const matches = (tracks || []).slice(0, 25);
            this.message('requestsMatchMessage', matches.length ? `Показано записей: ${matches.length}.` : 'Совпадений нет. Измените запрос.');
            element('requestsMatchResults').replaceChildren(...matches.map(track => {
                const row = document.createElement('li');
                const title = document.createElement('span');
                title.textContent = `${this.app.getTrackTitle(track)}${track.artist ? ` — ${track.artist}` : ''}`;
                const targetDeck = this.matchDeck;
                row.append(title, this.button(`Выбрать и добавить в ${targetDeck}`, button => {
                    button.disabled = true;
                    void this.addRequest(request, track, targetDeck).finally(() => { button.disabled = false; });
                }));
                return row;
            }));
        }

        async resolveTrack(request, selection) {
            if (selection?.onlineId) {
                const online = await this.api.prepareOnlineTrack(selection.onlineId);
                if (!online.success || !online.data?.path) throw error('track_unavailable');
                return online.data;
            }
            const path = selection?.path || await this.call('source', { id: request.trackId });
            if (!path) throw error('track_unavailable');
            const result = await this.api.getAudioTracks([path]);
            if (!result.success || !result.data?.[0]) throw error('track_unavailable');
            return { ...result.data[0], ...(selection || {}), path: result.data[0].path };
        }

        insertTrack(track, target, request, eventId) {
            const decks = this.app.decks;
            const deck = decks[target.deckId];
            if (this.state.event?.id !== eventId || !this.state.linked || deck?.tracks !== target.tracks ||
                this.app.playlistRequestId[target.deckId] !== target.requestId) throw error('target_changed');
            const others = Object.values(decks).flatMap(item => item.tracks);
            if (others.some(item => item.guestRequest?.id === request.id)) return;
            if (others.some(item => item.path === track.path && item.guestRequest?.eventId === eventId &&
                !this.finished.has(item.guestRequest.id) && this.state.requests.some(row => row.id === item.guestRequest.id && LIVE.has(row.status)))) {
                throw error('duplicate');
            }
            const previousPlaylist = deck.playlist;
            const previousCustom = deck.customQueue;
            const playhead = deck.tracks.indexOf(this.playheads.get(target.deckId));
            const index = deck.tracks.findIndex((item, i) => item.path === track.path && !item.guestRequest && i > playhead && item !== this.app.musicPlayerTrack);
            const previous = deck.tracks[index];
            const entry = { ...(previous || track), guestRequest: { eventId, id: request.id } };
            if (index >= 0) deck.tracks[index] = entry;
            else deck.tracks.push(entry);
            deck.playlist ||= { name: 'Заявки на треки', path: null };
            deck.customQueue = true;
            if (this.app.saveStoredDataImmediate() === false) {
                if (index >= 0) deck.tracks[index] = previous;
                else deck.tracks.pop();
                deck.playlist = previousPlaylist;
                deck.customQueue = previousCustom;
                throw error('storage_failed');
            }
            this.app.displayTracks(target.deckId);
            this.app.updateDeckUI();
            this.app.updateTrackCounter();
        }

        async addRequest(request, selection, deck) {
            if (this.busyRequests.has(request.id)) return;
            this.busyRequests.add(request.id);
            this.renderInbox();
            const eventId = this.state.event?.id;
            const target = this.app.captureOnlineTarget(deck);
            let prepared = false;
            try {
                await this.call('decide', { id: request.id, action: 'prepare' });
                prepared = true;
                this.message('requestsInboxMessage', `Подготовка заявки №${request.no}…`);
                const track = await this.resolveTrack(request, selection);
                this.insertTrack(track, target, request, eventId);
                this.closeMatch();
                this.message('requestsInboxMessage', `Заявка №${request.no} добавлена в деку ${target.deckId}.`);
            } catch (reason) {
                this.message('requestsInboxMessage', reason.message, true);
                if (prepared && this.state.event?.id === eventId) {
                    try { await this.call('decide', { id: request.id, action: 'attention' }); } catch { /* The inbox will reconcile after reconnecting. */ }
                }
            } finally { this.busyRequests.delete(request.id); this.renderInbox(); this.schedule(0); }
        }

        queueSnapshot() {
            const eventId = this.state.event?.id;
            const cases = new Map(this.state.requests.map(request => [request.id, request.status]));
            const entries = [];
            for (const deckId of ['A', 'B']) {
                const tracks = this.app.decks[deckId].tracks;
                const playhead = tracks.indexOf(this.playheads.get(deckId));
                let position = 0;
                tracks.forEach((track, index) => {
                    const tag = track.guestRequest;
                    if (tag?.eventId !== eventId || !ID.test(tag?.id || '') || this.finished.has(tag.id) ||
                        this.current?.requestId === tag.id || (cases.has(tag.id) && !LIVE.has(cases.get(tag.id)))) return;
                    entries.push({ id: tag.id, deck: deckId, position: index > playhead ? ++position : null });
                });
            }
            return entries;
        }

        schedule(delay = SYNC_INTERVAL_MS) {
            clearTimeout(this.timer);
            if (this.state.linked) this.timer = setTimeout(() => void this.synchronize(), delay);
        }

        async synchronize() {
            if (this.syncing || !this.state.linked) return;
            this.syncing = true;
            const eventId = this.state.event.id;
            const batch = this.playback.slice(0, 250);
            try {
                const result = await this.call('sync', { eventId, queue: this.queueSnapshot(), playback: batch });
                if (this.state.event?.id !== eventId) return;
                if (result.recorded) this.playback.splice(0, batch.length);
                this.setState(result.status);
                if (result.warning && element('musicRequestsInbox').open) this.message('requestsInboxMessage', ERRORS[result.warning] || 'Заявки синхронизируются после восстановления связи.', true);
            } catch (reason) {
                if (element('musicRequestsInbox').open) this.message('requestsInboxMessage', reason.message, true);
            } finally {
                this.syncing = false;
                this.schedule(this.playback.length && this.state.connected ? 0 : SYNC_INTERVAL_MS);
            }
        }

        broadcasting() { return this.state.linked && ['open', 'paused'].includes(this.state.event?.state); }

        record(message) {
            this.playback.push({ ...message, deliveryId: crypto.randomUUID() });
            this.schedule(0);
        }

        started(track, token, deck, previousOutcome = 'interrupted') {
            if (!track || !this.broadcasting()) return;
            if (this.current && this.current.token === token) {
                if (this.current.paused) {
                    this.current.paused = false;
                    this.record({ playId: this.current.playId, kind: 'resume' });
                }
                return;
            }
            if (this.current) this.ended(this.current.token, previousOutcome);
            const playId = crypto.randomUUID();
            const requestId = track.guestRequest?.eventId === this.state.event.id ? track.guestRequest.id : null;
            this.current = { token, playId, requestId, paused: false };
            this.playheads.set(deck, track);
            this.record({ playId, kind: 'start', requestId,
                title: clean(this.app.getTrackTitle(track), 160) || 'Без названия', artist: clean(track.artist, 120) });
        }

        paused(token) {
            if (!this.current || this.current.token !== token || this.current.paused) return;
            this.current.paused = true;
            this.record({ playId: this.current.playId, kind: 'pause' });
        }

        ended(token, outcome) {
            if (!this.current || this.current.token !== token) return;
            const { playId, requestId } = this.current;
            if (requestId) this.finished.add(requestId);
            this.current = null;
            this.record({ playId, kind: 'finish', outcome });
        }

        stopped() {
            if (this.current) this.ended(this.current.token, 'interrupted');
        }

        dispose() {
            clearTimeout(this.timer);
            this.state = { ...this.state, linked: false };
        }
    }

    if (typeof module !== 'undefined' && module.exports) module.exports = { CASMusicRequests };
    else root.CASMusicRequests = CASMusicRequests;
})(globalThis);
