(function(root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else Object.assign(root.CASRenderer ||= {}, factory());
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
    // All topics and images ship with CAS. Only the selected article loads its screenshots.
    const topics = [
        {
            id: 'start', label: 'Быстрый старт', title: 'Как запустить первый трек',
            keywords: 'начало подготовка концерт репетиция первый запуск',
            steps: [
                ['Подготовьте папку', 'Внутри «Музыки» создайте подпапки, например «Открытие» и «Антракт». Разложите по ним аудиофайлы. При первом запуске выберите общую папку «Музыка».'],
                ['Загрузите плейлист', 'Нажмите заголовок деки A, затем название плейлиста слева. Дека — это список треков, из которого вы будете запускать музыку.'],
                ['Проверьте громкость и нажмите ▶', 'В «Микшере» выставьте уровень «Музыка». Кнопка ▶ под деками запускает выбранный трек. Щелчок по строке трека сразу включает его.']
            ],
            image: ['decks', 'В деку A загружено «Открытие», в B подготовлен «Антракт»'],
            tip: 'Пока играет A, выберите заголовок B и загрузите следующий плейлист туда. Замена плейлиста в звучащей деке остановит её.',
            next: 'files'
        },
        {
            id: 'files', label: 'Файлы и плейлисты', title: 'Как добавить музыку с компьютера',
            keywords: 'папка каталог импорт локальные mp3 wav flac добавить добавлять загрузить музыка файлы',
            steps: [
                ['Выберите папку с музыкой', 'Откройте настройки шестерёнкой. В разделе «Хранилище и библиотека» нажмите «Выбрать…». Смена папки сбрасывает содержимое дек, поэтому делайте это до выступления.'],
                ['Обновите список', 'В каждой подпапке первого уровня должен быть хотя бы один аудиофайл. Нажмите «К декам», затем «Обновить» в блоке «Плейлисты» или F5.'],
                ['Добавьте отдельный файл', 'В меню «Файл» выберите «Загрузить трек в деку A…» или «Загрузить трек в деку B…». Так вы дополните очередь и сохраните остальные треки.']
            ],
            image: ['playlists', 'Общая папка «Музыка» и четыре плейлиста из её подпапок'],
            tip: 'Файлы, лежащие прямо в общей папке, не образуют плейлист. После перезапуска CAS нужны исходные файлы по прежним путям.',
            action: ['settingsChangeFolderBtn', 'К настройке папки'], next: 'download'
        },
        {
            id: 'download', label: 'Скачать музыку', title: 'Как скачать трек или сразу его включить',
            keywords: 'музыка онлайн скачать скачивание скачивать загрузка интернет ссылка поиск youtube soundcloud яндекс',
            steps: [
                ['Откройте «Поиск» вверху окна', 'Введите исполнителя и название или вставьте ссылку на один трек. Нажмите «Найти» или Enter. «Все» ищет сразу в трёх сервисах. Для ссылки CAS сам определит сервис.'],
                ['Чтобы сохранить файл, нажмите «Скачать»', 'Очередь и звучащая музыка останутся прежними. После загрузки нажмите «Показать», чтобы найти трек в «Сохранённых».'],
                ['Чтобы использовать трек сразу, выберите деку', '«В очередь» добавит трек без запуска. «Запустить» переключит музыку на этот трек, как только он будет готов. Обе кнопки также сохраняют запись в CAS.']
            ],
            image: ['download', 'Три действия для найденного трека и выбор деки над списком'],
            tip: 'Для первой загрузки нужен интернет. CAS принимает полные записи до 30 минут. Используйте музыку, которую вам разрешено скачивать и воспроизводить.',
            more: ['Загрузка не завершается', '«Отмена» рядом с загрузкой остановит её. Если сервис предлагает только фрагмент, проверьте доступ к полной записи через «Аккаунты» или нажмите «Другие источники». Пауза и стоп отменяют отложенный запуск, сам файл может сохраниться.'],
            action: ['search', 'Открыть поиск'], next: 'saved'
        },
        {
            id: 'saved', label: 'Сохранённые треки', title: 'Как найти скачанное без интернета',
            keywords: 'библиотека сохраненные найти удалить путь диск офлайн папка без сети',
            steps: [
                ['Откройте «Поиск» → «Сохранённые»', 'Введите часть названия или имя исполнителя. Поиск по этим файлам работает без сети. Сбросьте фильтр крестиком в поле поиска.'],
                ['Проверьте деку A или B', 'Нажмите «В очередь» для подготовки или «Запустить» для перехода к записи. Если в деке уже есть тот же файл, второй экземпляр не добавится.'],
                ['Откройте папку или удалите запись', '«Папка» покажет локальные файлы. «Удалить» стирает файл с диска после подтверждения. Если трек занят, CAS укажет деку или номер пэда.']
            ],
            image: ['saved', 'Поиск по локальной библиотеке и кнопка «Папка»'],
            tip: 'Перед выездом проверьте нужные записи без сети. Для старого неполного файла CAS может запросить повторную загрузку.',
            more: ['Как освободить занятый трек', 'После выступления загрузите в указанную деку другой плейлист. Если трек назначен на пэд, выберите этот пэд правой кнопкой и нажмите «Очистить». Вернитесь к сохранённым и повторите удаление.'],
            action: ['library', 'Открыть сохранённые'], next: 'accounts'
        },
        {
            id: 'accounts', label: 'Аккаунты сервисов', title: 'Как подключить музыкальный сервис',
            keywords: 'вход подключение аккаунт авторизация яндекс youtube soundcloud куки cookies подписка браузер',
            steps: [
                ['Откройте «Поиск» → «Аккаунты»', 'Выберите сервис, который просит войти. Пароль вводите только на сайте самого сервиса.'],
                ['Яндекс Музыка', 'Нажмите «Войти в Яндекс» и «Скопировать код». Вставьте код на открывшейся странице Яндекса, подтвердите вход и дождитесь сообщения в CAS.'],
                ['YouTube и SoundCloud', 'Разверните «Как получить файл входа». Выберите расширение для своего браузера и проверьте его разрешения. Войдите на сайт сервиса, экспортируйте cookies только текущего сайта в формате Netscape. Нажмите «Выбрать cookies.txt» у этого же сервиса.'],
                ['Нажмите «Готово» и повторите загрузку', 'Для двух сервисов нужны отдельные файлы. Файл даёт доступ к аккаунту. Не передавайте его другим людям. После успешного импорта исходный файл можно удалить.']
            ],
            image: ['accounts', 'Вход по коду и выбор файла для каждого сервиса'],
            tip: 'Статус «Данные входа сохранены» не подтверждает доступ к конкретному треку. Проверьте подписку, регион и доступность полной записи в браузере.',
            more: ['Если вход истёк', 'Для Яндекса нажмите «Войти заново». Для YouTube или SoundCloud экспортируйте новый файл и нажмите «Заменить файл». Отключение аккаунта в CAS оставляет скачанные треки в библиотеке.'],
            action: ['accounts', 'Открыть аккаунты'], next: 'requests'
        },
        {
            id: 'requests', label: 'Приём заявок', title: 'Как создать мероприятие для гостей',
            keywords: 'настроить прием заявок заявки гости заказ песни мероприятие qr куар сайт лимит',
            steps: [
                ['Включите «Заявки на треки»', 'Нажмите шестерёнку вверху окна и включите переключатель в первой секции. Для связи с гостевым сайтом CAS нужен интернет.'],
                ['Введите название и выберите способ учёта', 'Код выдаётся лично каждому гостю. При лимите по браузеру каждый профиль получает свой лимит. При лимите по IP гости одной сети могут делить один лимит.'],
                ['Задайте ограничения и создайте мероприятие', 'Выберите одну или две заявки, вместимость входящих и время завершения в пределах двух суток. При желании отключите «Сейчас играет». Нажмите «Создать мероприятие».']
            ],
            image: ['requests', 'Создание мероприятия с лимитом по индивидуальным кодам'],
            tip: 'Сначала создаётся черновик. Для приёма заявок отдельно нажмите «Открыть приём». В режиме кодов сначала выпустите карточки.',
            action: ['requestsEnabled', 'К настройкам заявок'], next: 'codes'
        },
        {
            id: 'codes', label: 'Коды и QR для гостей', title: 'Как открыть приём и выдать коды',
            keywords: 'код коды qr куар гости карточки печать раздать ссылка сайт отозвать',
            steps: [
                ['Выпустите коды, если выбран этот режим', 'Нажмите «Управление кодами», укажите количество и лимит, затем «Выпустить коды». Скопируйте список или распечатайте его до закрытия окна. Выдайте по одной карточке на гостя.'],
                ['Откройте приём', 'Нажмите «Открыть приём», затем «Ссылка и QR». Покажите QR мероприятия гостям или скопируйте адрес. QR мобильного пульта даёт управление звуком, его гостям не показывайте.'],
                ['Проверьте со стороны гостя', 'Откройте ссылку на телефоне. Если сайт просит код, введите его и нажмите «Подтвердить код». Выберите подсказку или впишите название и нажмите «Отправить заявку».']
            ],
            image: ['event', 'Кнопки мероприятия перед открытием приёма'],
            extraImage: ['codes', 'Выпуск партии индивидуальных кодов'],
            tip: 'Потерянный код можно перевыпустить с оставшимся лимитом. Прежний код перестанет работать. Для браузера и IP карточки не нужны.',
            action: ['requestsEnabled', 'К мероприятию'], next: 'inbox'
        },
        {
            id: 'inbox', label: 'Очередь заявок', title: 'Как разобрать входящие заявки',
            keywords: 'прием заявок заявки заказ одобрить отклонить галочка очередь пауза восстановить завершить',
            steps: [
                ['Вернитесь «К декам»', 'В блоке «Заявки» под микшером выберите A или B. Этот выбор относится к заявкам гостей.'],
                ['Нажмите ✓, чтобы добавить трек', 'CAS проверит свои плейлисты и сохранённые треки, затем поищет запись онлайн. Дождитесь сообщения о добавлении в деку. Запуск остаётся за вами.'],
                ['Нажмите ×, чтобы отклонить', 'Если запись не нашлась, можно добавить файл в библиотеку и повторить ✓. При отклонении недоступной записи гостю возвращается попытка.'],
                ['После программы завершите мероприятие', 'В настройках поставьте приём на паузу, разберите оставшиеся заявки и нажмите «Завершить мероприятие». Его коды больше не действуют.']
            ],
            image: ['inbox', 'Выбор деки, добавление и отклонение заявок под микшером'],
            extraImage: ['guest', 'Форма заказа трека на телефоне гостя'],
            tip: 'После потери связи приём приостанавливается. В настройках нажмите «Подключить сохранённое мероприятие» или «Найти своё мероприятие». Дождитесь синхронизации и снова откройте приём.',
            action: ['requestsEnabled', 'К настройкам заявок'], next: 'remote'
        },
        {
            id: 'remote', label: 'Мобильный пульт', title: 'Как управлять CAS с телефона',
            keywords: 'мобильный пульт телефон подключить смартфон wifi wi-fi сеть pin пин qr',
            steps: [
                ['Подключите устройства к одной доверенной сети', 'Например, подключите телефон и компьютер к одному Wi-Fi. Звук будет идти с компьютера, на телефон ничего устанавливать не нужно.'],
                ['Откройте пульт', 'Нажмите значок телефона вверху CAS или выберите «Настройки» → «Мобильный пульт (телефон)». Включите переключатель справа.'],
                ['Подключите телефон', 'Отсканируйте появившийся QR-код камерой или откройте указанный адрес в браузере. Если появится запрос, введите четыре цифры PIN с экрана CAS.'],
                ['Проверьте управление', 'В «Эфире» управляйте музыкой и громкостью. В «Треках» выберите деку и трек, затем нажмите «Запустить». В «Пэдах» нажатие сразу воспроизводит эффект.']
            ],
            image: ['remote', 'Переключатель пульта в правом верхнем углу окна'],
            extraImage: ['phone', 'Выбор записи на телефоне перед запуском'],
            tip: 'Ссылка, QR и PIN дают доступ к управлению. Держите их внутри команды. После работы выключите пульт переключателем. Кнопка «Закрыть» только убирает окно.',
            more: ['Если телефон не подключается', 'Проверьте сеть и текущий адрес. Гостевой Wi-Fi может изолировать устройства. Проверьте разрешение CAS в брандмауэре для частной сети. После перезапуска пульта используйте новый QR или PIN.'],
            action: ['remote', 'Открыть пульт'], next: 'decks'
        },
        {
            id: 'decks', label: 'Деки и переходы', title: 'Как собрать очередь и настроить переход',
            keywords: 'добавлять дека очереди переход кроссфейд плавный треки порядок цикл плейлист',
            steps: [
                ['Подготовьте A и B', 'Нажмите на заголовок деки или Shift+A / Shift+B перед загрузкой плейлиста. Кнопки «Обе», A и B над списками меняют вид.'],
                ['Расставьте треки', 'Очистите поиск в деках. Перетащите строку за точки или поставьте на неё фокус и используйте Alt+↑/↓. Alt+←/→ переносит трек в другую деку.'],
                ['Задайте режим под кнопками плеера', '«Следующий» продолжает очередь, «Зациклить» повторяет трек, «Один трек» останавливает воспроизведение в конце записи.'],
                ['Настройте плавность', 'Включите переход «В треках» внутри плейлиста или «Между деками» при переключении A и B. Задайте длительность ползунком и проверьте переход на репетиции.']
            ],
            image: ['transport', 'Кнопки плеера, режимы воспроизведения и длительность перехода'],
            tip: 'Выбор заголовка деки меняет цель загрузки. Нажатие на сам трек запускает его сразу.',
            next: 'pads'
        },
        {
            id: 'pads', label: 'Пэды и микшер', title: 'Как назначить и запустить эффект',
            keywords: 'эффекты звук пэды пады назначить громкость микшер mute паника нет звука',
            steps: [
                ['Выберите пэд без запуска', 'Щёлкните по пэду правой кнопкой или перейдите к нему клавишей Tab. Нажмите «Назначить» со значком папки и выберите файл. Кнопка с карандашом меняет название.'],
                ['Проверьте уровень «Эффекты»', 'В микшере «Музыка» отвечает за деки, «Эффекты» — за пэды. Наведите мышь на нужный регулятор и прокрутите колесо.'],
                ['Запустите звук', 'Нажмите на пэд левой кнопкой или используйте клавиши 1–9, 0, −, = для пэдов 1–12. «Стоп все» под пэдами останавливает эффекты, музыка продолжается.']
            ],
            image: ['pads', 'Выбран первый пэд, под сеткой находятся действия для него'],
            extraImage: ['mixer', 'Раздельная громкость музыки и эффектов'],
            tip: 'M отключает весь звук. Нажмите M ещё раз, чтобы вернуть его. Esc в рабочем окне останавливает и музыку, и эффекты.',
            next: 'sound'
        },
        {
            id: 'sound', label: 'Звук и точка старта', title: 'Как убрать паузы и выровнять громкость',
            keywords: 'настройки обрезка тишины старт метаданные позиция нормализация стабилизация компрессор задержка',
            steps: [
                ['Задайте старт отдельному треку', 'Нажмите «…» в его строке и укажите «Старт с позиции», например 0:12. Нажмите «Сохранить». Ручная точка имеет приоритет над автоматической обрезкой начала.'],
                ['Для всех треков откройте настройки', 'Включите «Автоматическая обрезка тишины». Отдельно выберите начало и конец. Если пропадает тихая атака, уменьшите порог и увеличьте защитный запас.'],
                ['Смягчите перепады громкости', 'Включите «Стабилизация и нормализация громкости». Выберите режим компрессора. Для выравнивания разных фонограмм включите автовыравнивание и выберите целевой уровень.']
            ],
            image: ['trim', 'Выбор границ, порога и защитного запаса для обрезки тишины'],
            extraImage: ['volume', 'Режим компрессора и выравнивание громкости'],
            tip: 'Обработка не меняет исходный аудиофайл. При первом запуске дождитесь анализа. «Очистить кэш» в разделе «Хранилище и библиотека» запустит повторный анализ при следующем воспроизведении.',
            action: ['settingTrimSilenceEnabled', 'К настройкам звука'], next: 'layout'
        },
        {
            id: 'layout', label: 'Вкладки и таймер', title: 'Как собрать рабочую вкладку',
            keywords: 'окно перенести блок вернуть вкладка рабочее пространство время таймер отсчет',
            steps: [
                ['Создайте вкладку', 'Нажмите «+» справа от вкладок. В меню «Вкладки» можно изменить название. Всего доступно до 12 вкладок.'],
                ['Перенесите нужные блоки', 'Наведите мышь на блок. Перетащите его за точки на вкладку или нажмите на точки, выберите вкладку и нажмите «Перенести». Кнопка со стрелкой рядом выносит блок в отдельное окно.'],
                ['Запустите таймер', 'Укажите минуты и секунды и нажмите ▶ в блоке «Таймер». Квадрат останавливает отсчёт, круговая стрелка сбрасывает его. Окончание отсчёта не выключает музыку.']
            ],
            image: ['transfer', 'Выбор вкладки для переноса блока'],
            extraImage: ['timer', 'Минуты, секунды и кнопки таймера'],
            tip: 'Переключение вкладок не останавливает звук. При удалении вкладки её блоки возвращаются на «Основную».',
            next: 'keys'
        },
        {
            id: 'keys', label: 'Горячие клавиши', title: 'Управление с клавиатуры',
            keywords: 'горячие клавиши сочетания управление клавиатура пауза стоп',
            keys: [
                ['Пробел', 'Пауза или продолжение музыки'],
                ['Esc', 'Остановить музыку и пэды'],
                ['M', 'Отключить или вернуть весь звук'],
                ['Shift + A / B', 'Выбрать деку A или B'],
                ['← / →', 'Предыдущий или следующий трек'],
                ['↑ / ↓', 'Громкость музыки'],
                ['Shift + ↑ / ↓', 'Громкость эффектов'],
                ['1–9, 0, −, =', 'Запустить пэды 1–12'],
                ['Alt + ↑ / ↓', 'Переместить трек в очереди'],
                ['Alt + ← / →', 'Перенести трек в другую деку'],
                ['Ctrl + O', 'Выбрать папку с музыкой'],
                ['Ctrl + ,', 'Открыть настройки'],
                ['F5', 'Обновить плейлисты'],
                ['Tab / Shift + Tab', 'Следующий или предыдущий элемент']
            ],
            tip: 'На кнопке пробел нажимает её. В полях ввода клавиши работают с текстом. В диалогах Esc закрывает окно. Для перестановки выберите строку клавишей Tab и очистите фильтр. На Mac вместо Ctrl можно использовать ⌘.',
            next: 'start'
        }
    ];

    const element = id => document.getElementById(id);
    const normalize = value => value.toLowerCase().replace(/ё/g, 'е').replace(/[-‑]/g, '');
    function node(tag, text, className) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (text) el.textContent = text;
        return el;
    }

    class CASGuide {
        constructor(app) {
            this.app = app;
            this.dialog = element('guideDialog');
            this.article = element('guideArticle');
            this.search = element('guideSearch');
            this.buttons = new Map();
            for (const topic of topics) {
                const button = node('button', topic.label);
                button.type = 'button';
                button.setAttribute('aria-controls', 'guideArticle');
                button.addEventListener('click', () => this.select(topic));
                element('guideTopics').append(button);
                this.buttons.set(topic, button);
            }
            document.querySelectorAll('[data-guide]').forEach(button => {
                button.addEventListener('click', () => this.open(button.dataset.guide, button));
            });
            this.search.addEventListener('input', () => this.filter());
            this.search.addEventListener('keydown', event => {
                if (event.key === 'Enter' || event.key === 'ArrowDown') {
                    event.preventDefault();
                    const first = element('guideTopics').querySelector('button:not([hidden])');
                    if (first) {
                        first.focus();
                        if (event.key === 'Enter') first.click();
                    }
                }
            });
            this.dialog.addEventListener('close', () => {
                this.opener?.focus({ preventScroll: true });
                this.opener = null;
            });
        }

        open(id, opener) {
            this.opener = opener;
            this.search.value = '';
            this.filter();
            this.select(topics.find(topic => topic.id === id) || topics[0]);
            if (!this.dialog.open) this.dialog.showModal();
            this.search.focus();
            this.buttons.get(this.current).scrollIntoView({ block: 'nearest' });
        }

        filter() {
            const words = normalize(this.search.value).split(/[\s?.,!]+/).filter(word => word && word !== 'как');
            const matches = [];
            for (const [topic, button] of this.buttons) {
                const label = normalize(topic.label);
                const title = normalize(topic.title + ' ' + topic.keywords);
                const text = normalize([label, title, topic.steps, topic.keys, topic.tip, topic.more].join(' '));
                button.hidden = !words.every(word => text.includes(word));
                if (!button.hidden) {
                    // A mention in a warning should not outrank a whole topic on the subject.
                    const score = words.reduce((sum, word) => sum + (label.includes(word) ? 2 : title.includes(word) ? 1 : 0), 0);
                    matches.push({ topic, button, score });
                }
            }
            matches.sort((a, b) => b.score - a.score);
            const list = element('guideTopics');
            list.append(...matches.map(match => match.button));
            list.scrollTop = list.scrollLeft = 0;
            element('guideNoMatch').hidden = matches.length > 0;
            this.article.hidden = matches.length === 0;
            if (words.length && matches.length && this.current !== matches[0].topic) this.select(matches[0].topic);
        }

        select(topic) {
            this.current = topic;
            for (const [item, button] of this.buttons) {
                if (item === topic) button.setAttribute('aria-current', 'true');
                else button.removeAttribute('aria-current');
            }
            const header = node('div', '', 'guide-article-header');
            const heading = node('h3', topic.title);
            heading.id = 'guideHeading';
            heading.setAttribute('aria-live', 'polite');
            header.append(heading);
            if (topic.action) {
                const [target, label] = topic.action;
                const action = node('button', label, 'toolbar-button guide-action');
                action.type = 'button';
                action.addEventListener('click', () => this.navigate(target));
                header.append(action);
            }
            this.article.replaceChildren(header);
            if (topic.steps) {
                const steps = node('ol', '', 'guide-steps');
                for (const [title, body] of topic.steps) {
                    const item = node('li');
                    item.append(node('strong', title), node('p', body));
                    steps.append(item);
                }
                this.article.append(steps);
            }
            if (topic.keys) {
                const shortcuts = node('dl', '', 'guide-keys');
                for (const [key, description] of topic.keys) {
                    const term = node('dt');
                    term.append(node('kbd', key));
                    shortcuts.append(term, node('dd', description));
                }
                this.article.append(shortcuts);
            }
            if (topic.image) this.article.append(this.picture(...topic.image));
            this.article.append(node('p', topic.tip, 'guide-tip'));
            if (topic.extraImage) this.article.append(this.picture(...topic.extraImage));
            if (topic.more) {
                const more = node('details', '', 'guide-more');
                more.append(node('summary', topic.more[0]), node('p', topic.more[1]));
                this.article.append(more);
            }
            const next = topics.find(item => item.id === topic.next);
            const link = node('button', 'Далее · ' + next.label, 'guide-link');
            link.type = 'button';
            link.addEventListener('click', () => {
                this.search.value = '';
                this.filter();
                this.select(next);
                this.buttons.get(next).scrollIntoView({ block: 'nearest' });
                this.article.focus();
            });
            this.article.append(link);
            this.article.scrollTop = 0;
        }

        picture(name, caption) {
            const button = node('button', '', 'guide-picture');
            button.type = 'button';
            button.setAttribute('aria-label', 'Увеличить снимок. ' + caption);
            button.setAttribute('aria-haspopup', 'dialog');
            const image = node('img');
            image.src = 'assets/guide/' + name + '.png';
            image.alt = caption;
            const label = node('span', caption);
            label.append(node('span', 'Увеличить'));
            button.append(image, label);
            button.addEventListener('click', () => {
                element('guideFullImage').src = image.src;
                element('guideFullImage').width = Math.max(image.naturalWidth, Math.round(image.width * 1.6));
                element('guideFullImage').alt = caption;
                element('guideCaption').textContent = caption;
                element('guideZoom').showModal();
                element('guideZoom').scrollTop = 0;
            });
            return button;
        }

        navigate(target) {
            this.opener = null;
            this.dialog.close();
            // The guide can also be opened from an account or phone dialog.
            const accounts = element('onlineAccountsDialog');
            const remote = element('remoteConnectDialog');
            if (accounts.open && target !== 'accounts') accounts.close();
            if (remote.open && target !== 'remote') remote.close();
            if (target === 'accounts') {
                if (!accounts.open) this.app.onlinePanel.openAccounts();
            } else if (target === 'remote') {
                if (!remote.open) this.app.showRemoteControlDialog();
            } else if (target === 'search' || target === 'library') {
                element('openOnlineSearch').click();
                if (target === 'library') {
                    this.app.onlinePanel.showLibrary();
                    element('onlineLibraryQuery').focus();
                }
            } else {
                this.app.workspaces.activateSettings();
                const control = element(target);
                control.closest('.settings-card').scrollIntoView({ block: 'start' });
                control.focus({ preventScroll: true });
            }
        }
    }

    return { CASGuide };
});
