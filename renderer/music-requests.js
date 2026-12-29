(function (root) {
    'use strict';

    const SYNC_INTERVAL_MS = 2500;
    const ID = /^[A-Za-z0-9_-]{16,64}$/;
    const REVIEW = new Set(['new', 'preparing', 'attention']);
    const LIVE = new Set(['new', 'preparing', 'attention', 'deferred', 'queued', 'playing']);
    const ERRORS = {
        operator_auth: 'Мероприятие недоступно из этого профиля CAS. Создайте новое мероприятие.',
        credential_write: 'CAS не смог сохранить подключение. Проверьте доступ к профилю и повторите действие.',
        unreachable: 'Сайт недоступен. Проверьте подключение к интернету.',
        service_unavailable: 'Сервис заявок временно недоступен.',
        resume_required: 'Подключите мероприятие в настройках CAS.',
        lease_changed: 'Мероприятие подключили из другого CAS. При необходимости подключитесь заново.',
        event_exists: 'У этого CAS уже есть мероприятие. Подключите его или завершите перед созданием нового.',
        event_changed: 'Мероприятие изменилось. Повторите действие.',
        event_missing: 'Мероприятие недоступно.',
        feature_disabled: 'Включите заявки в настройках CAS.',
        invalid_data: 'Проверьте параметры. Время завершения должно быть в пределах двух суток.',
        closed: 'Мероприятие завершено.',
        track_unavailable: 'Запись не найдена. Добавьте её в медиатеку CAS или отклоните заявку.',
        track_download_failed: 'Не удалось получить полную запись. Проверьте доступ в «Музыке онлайн» или добавьте файл в медиатеку CAS.',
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


    const comparable = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

    function artistMatches(credits, requestedArtist) {
        return comparable(credits) === requestedArtist || credits.split(/[,;]|\s+(?:&|x|×|feat\.?|ft\.?)\s+/iu)
            .some(artist => comparable(artist) === requestedArtist);
    }

    function trackMatches(track, request, allowUnknownArtist = false) {
        const requestedTitle = comparable(request.title);
        const requestedArtist = comparable(request.artist);
        const credits = String(track.artist ?? '');
        const artist = comparable(credits);
        const names = [track.title, track.name].filter(Boolean)
            .map(name => String(name).replace(/\s*[\[(]official(?: music)? (?:audio|video)[\])]\s*$/i, ''));
        const titles = names.map(comparable);
        if (!requestedTitle) return false;
        if (!requestedArtist) return titles.some(title => title === requestedTitle ||
            (artist && (artist + ' ' + title === requestedTitle || title + ' ' + artist === requestedTitle)));
        if (titles.includes(requestedArtist + ' ' + requestedTitle) || titles.includes(requestedTitle + ' ' + requestedArtist)) return true;
        const unknownArtist = !artist || artist === 'неизвестный исполнитель';
        if (titles.includes(requestedTitle) && (artistMatches(credits, requestedArtist) || (allowUnknownArtist && unknownArtist))) return true;
        return names.some(name => {
            const parts = /^(.+?)\s+[-–—]\s+(.+)$/.exec(name);
            return parts && comparable(parts[2]) === requestedTitle && artistMatches(parts[1], requestedArtist);
        });
    }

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
            this.onlineLookup = Promise.resolve();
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
                void this.run(event.submitter, messageId, () => work(formData));
            });
            element('requestsEnabled').addEventListener('change', event => {
                const enabled = event.currentTarget.checked;
                void this.run(event.currentTarget, 'requestsSettingsMessage', async () => {
                    const state = await this.call('enable', { enabled });
                    this.setState(state);
                    if (state.pausePending) this.message('requestsSettingsMessage', 'Сайт приостановит приём после истечения связи с CAS.');
                });
            });
            element('requestsMode').addEventListener('change', event => setText(element('requestsModeHint'), MODE_HINT[event.target.value]));
            form('requestsEventForm', 'requestsSettingsMessage', async fields => {
                const payload = { title: fields.get('title'), mode: fields.get('mode'), quota: Number(fields.get('quota')),
                    endsAt: new Date(fields.get('endsAt')).valueOf(), maxPending: Number(fields.get('maxPending')),
                    showNowPlaying: fields.get('showNowPlaying') === 'on' };
                if (!payload.title.trim() || !Number.isFinite(payload.endsAt)) throw error('invalid_data');
                this.setState(await this.call('create', payload));
                element('requestsCodeQuota').value = String(payload.quota);
                this.message('requestsSettingsMessage', this.state.credentialSaved
                    ? 'Мероприятие создано. Откройте приём заявок.'
                    : 'Мероприятие создано. Системное хранилище ключей недоступно. Чтобы сохранить доступ к мероприятию, держите CAS открытым.');
            });
            settings('requestsResume', () => this.attach(this.state.event.id));
            settings('requestsFindEvent', async () => {
                const { events, status } = await this.call('list');
                this.setState(status);
                const event = events.find(item => item.state !== 'closed');
                if (!event) { this.message('requestsSettingsMessage', 'У этого CAS нет активного мероприятия.'); return; }
                await this.attach(event.id);
            });
            element('requestsTargetDeck').addEventListener('change', event => {
                const deck = event.currentTarget.value;
                void this.run(event.currentTarget, 'requestsInboxMessage', async () => this.setState(await this.call('target', { deck })));
            });
            element('requestsShowPlaying').addEventListener('change', event => {
                const showNowPlaying = event.currentTarget.checked;
                void this.run(event.currentTarget, 'requestsSettingsMessage', async () =>
                    this.setState(await this.call('display', { showNowPlaying })));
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
            const { event, linked, connected, enabled, hasCredential, targetDeck } = this.state;
            const active = Boolean(event && event.state !== 'closed');
            const canResume = active && Boolean(hasCredential);
            element('requestsEnabled').checked = Boolean(enabled);
            element('requestsSettingsBody').hidden = !enabled;
            element('requestsRestoreActions').hidden = !hasCredential || linked;
            element('requestsResume').hidden = !canResume;
            element('requestsEventForm').hidden = canResume || Boolean(linked);
            element('requestsEventControls').hidden = !(active && linked);
            element('requestsCodes').hidden = event?.mode !== 'code';
            element('requestsTargetDeck').value = targetDeck || 'B';
            element('requestsShowPlaying').checked = event?.showNowPlaying !== false;
            element('requestsOpen').hidden = event?.state === 'open';
            element('requestsPause').hidden = event?.state !== 'open';
            const eventName = element('requestsEventName');
            eventName.hidden = !canResume;
            setText(eventName, event?.title || '');
            const status = !enabled ? 'Функция выключена' : !linked
                ? (canResume ? 'Мероприятие ожидает подключения' : 'Новое мероприятие') : !connected
                    ? 'Нет связи с сайтом' : ({ open: 'Приём открыт', paused: 'Приём на паузе', draft: 'Черновик мероприятия' }[event.state]);
            setText(element('requestsConnection'), status);
            if (event?.lastSeen) element('requestsConnection').title = `Последний обмен в ${new Date(event.lastSeen).toLocaleTimeString('ru-RU')}`;
            element('musicRequestsInbox').hidden = !enabled || !linked;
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

        renderInbox() {
            const list = element('requestsInboxList');
            const localQueue = new Set(Object.values(this.app.decks).flatMap(deck => deck.tracks)
                .filter(track => track.guestRequest?.eventId === this.state.event?.id && track.guestRequest)
                .map(track => track.guestRequest.id));
            const rows = this.state.requests.filter(row => REVIEW.has(row.status) &&
                !localQueue.has(row.id) && !this.finished.has(row.id));
            const key = JSON.stringify([rows, [...this.busyRequests]]);
            if (key === this.inboxKey) return;
            this.inboxKey = key;
            const focus = list.contains(document.activeElement) ? document.activeElement.dataset.requestAction : null;
            list.replaceChildren(...rows.map(request => this.requestRow(request)));
            element('requestsInboxEmpty').hidden = rows.length > 0;
            if (focus) {
                const buttons = [...list.querySelectorAll('button')];
                (buttons.find(button => button.dataset.requestAction === focus) || buttons[0] || element('requestsTargetDeck')).focus();
            }
        }

        requestRow(request) {
            const row = document.createElement('li');
            const label = document.createElement('div');
            label.className = 'requests-inbox-track';
            const title = document.createElement('strong');
            title.textContent = request.title;
            label.append(title);
            if (request.artist) {
                const artist = document.createElement('span');
                artist.textContent = request.artist;
                label.append(artist);
            }

            const actions = document.createElement('div');
            actions.className = 'requests-inbox-actions';
            const buttons = [
                ['✓', 'Добавить в очередь', 'accept', () => void this.addRequest(request)],
                ['×', 'Отклонить', 'reject', () => void this.reject(request)]
            ];
            for (const [symbol, description, action, work] of buttons) {
                const button = this.button(symbol, work, request.id + '-' + action);
                button.classList.add('requests-inbox-action', 'requests-inbox-' + action);
                button.title = description;
                button.setAttribute('aria-label', description + ' «' + request.title + '»');
                if (this.busyRequests.has(request.id)) button.setAttribute('aria-disabled', 'true');
                actions.append(button);
            }
            row.append(label, actions);
            return row;
        }

        async reject(request) {
            if (this.busyRequests.has(request.id) || this.finished.has(request.id)) return;
            this.busyRequests.add(request.id);
            this.renderInbox();
            try {
                const unavailable = request.status === 'attention' && request.reason === 'unavailable';
                await this.call('decide', { id: request.id, action: unavailable ? 'refund' : 'reject',
                    reason: unavailable ? 'unavailable' : 'program' });
                this.finished.add(request.id);
                this.message('requestsInboxMessage', unavailable ? 'Заявка отклонена. Лимит гостя восстановлен.' : 'Заявка отклонена.');
            } catch (reason) { this.message('requestsInboxMessage', reason.message, true); }
            finally { this.busyRequests.delete(request.id); this.renderInbox(); this.schedule(0); }
        }

        async resolveTrack(request) {
            const readLocal = async (path, track) => {
                if (!path) return null;
                const result = await this.api.getAudioTracks([path]);
                const verified = result.success && result.data?.[0];
                return verified ? { ...verified, ...track, path: verified.path } : null;
            };
            const findLocal = async tracks => {
                for (const track of tracks) {
                    if (!trackMatches(track, request, true)) continue;
                    const verified = await readLocal(track.path, track);
                    if (verified) return verified;
                }
                return null;
            };
            if (request.trackId) {
                const source = await this.call('source', { id: request.trackId });
                const track = await readLocal(source);
                if (track) return track;
            }
            const loaded = await findLocal(Object.values(this.app.decks).flatMap(deck => deck.tracks));
            if (loaded) return loaded;
            const saved = await this.api.getOnlineLibrary();
            const imported = await findLocal(saved.data || []);
            if (imported) return imported;
            const library = await this.api.readDirectory();
            const folders = (library.data || []).map(folder => folder.path);
            if (this.app.config?.musicFolder) folders.unshift(this.app.config.musicFolder);
            for (const folder of folders) {
                const playlist = await this.api.getPlaylistTracks(folder);
                const track = await findLocal(playlist.data || []);
                if (track) return track;
            }

            const query = clean([request.artist, request.title].filter(Boolean).join(' '), 160);
            if (!query || /https?:\/\/|www\./i.test(query)) throw error('track_unavailable');
            const lookup = this.onlineLookup.then(() => this.api.searchOnline(query, 'all', true));
            this.onlineLookup = lookup.catch(() => {});
            const result = await lookup;
            const tracks = result.success ? result.data?.tracks || [] : [];
            const matches = tracks.filter(track => track.onlineId && trackMatches(track, request));
            if (!request.artist && new Set(matches.map(track => comparable(track.artist)).filter(Boolean)).size > 1) {
                throw error('track_unavailable');
            }
            for (const track of matches.slice(0, 3)) {
                const prepared = await this.api.prepareOnlineTrack(track.onlineId);
                if (prepared.success && prepared.data?.path) return prepared.data;
            }
            throw error(matches.length ? 'track_download_failed' : 'track_unavailable');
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

        async addRequest(request) {
            if (this.busyRequests.has(request.id) || this.finished.has(request.id)) return;
            this.busyRequests.add(request.id);
            this.renderInbox();
            const eventId = this.state.event?.id;
            const target = this.app.captureOnlineTarget(this.state.targetDeck);
            let prepared = false;
            try {
                await this.call('decide', { id: request.id, action: 'prepare' });
                prepared = true;
                this.message('requestsInboxMessage', 'Ищем запись…');
                const track = await this.resolveTrack(request);
                this.insertTrack(track, target, request, eventId);
                this.message('requestsInboxMessage', `Трек добавлен в деку ${target.deckId}.`);
            } catch (reason) {
                if (this.state.event?.id === eventId) {
                    this.message('requestsInboxMessage', reason.message, true);
                    if (prepared) {
                        try { await this.call('decide', { id: request.id, action: 'attention' }); }
                        catch { /* The inbox will reconcile after reconnecting. */ }
                    }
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
                if (result.warning && !element('musicRequestsInbox').hidden) this.message('requestsInboxMessage', ERRORS[result.warning] || 'Заявки синхронизируются после восстановления связи.', true);
            } catch (reason) {
                if (!element('musicRequestsInbox').hidden) this.message('requestsInboxMessage', reason.message, true);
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
