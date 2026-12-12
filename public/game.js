const SUITS = ['♠', '♥', '♦', '♣'];

const SUIT_NAMES = { '♠': 'Пики', '♥': 'Червы', '♦': 'Бубны', '♣': 'Трефы' };

function countLabel(count, one, few, many) {
    const units = count % 10;
    const teens = count % 100 >= 11 && count % 100 <= 14;
    const word = !teens && units === 1 ? one : !teens && units >= 2 && units <= 4 ? few : many;
    return count + ' ' + word;
}

const SUITS_SORT_VALUE = {
  '♠': 300,
  '♥': 200,
  '♦': 100,
  '♣': 0,
};

// Старшинство для "Козла": 6 < 7 < 8 < 9 < В(=J) < Д(=Q) < К < 10 < Т(=A)
const KOZEL_RANK_ORDER = { '6': 0, '7': 1, '8': 2, '9': 3, 'J': 4, 'Q': 5, 'K': 6, '10': 7, 'A': 8 };


const SEATS = {
    2: ['south', 'north'],
    3: ['south', 'west', 'east'],
    4: ['south', 'west', 'north', 'east'],
};

class OnlinePokerGame {
    constructor(socket) {
        this.socket = socket;
        this.gameType = 'poker';
        this.roomId = null;
        this.playerIdx = null;
        this.gameState = null;
        this.myHand = [];
        this.isProcessing = false;

        // 🐐 Козел: выбор нескольких карт за один ход (клиентская логика)
        this.kozelSelectedIdxs = [];
        this.kozelSuitLock = null; // только для атаки: масть для не-джокеров
        this.handSelectionKey = null;
        this.selectedPokerCardId = null;

        this.membership = this.readMembership();
        this.awaitingResume = Boolean(this.membership);
        this.jokerChoiceSent = false;

        this.availableRooms = [];
        const gameSelect = document.getElementById('gameTypeSelect');
        if (gameSelect) gameSelect.onchange = () => this.updateRoomsList(this.availableRooms);

        const scores = document.getElementById('scoreDialog');
        if (scores) {
            document.getElementById('openScores').onclick = () => scores.showModal();
            document.getElementById('closeScores').onclick = () => scores.close();
            scores.onclick = event => {
                if (event.target !== scores) return;
                const bounds = scores.getBoundingClientRect();
                if (event.clientX < bounds.left || event.clientX > bounds.right ||
                    event.clientY < bounds.top || event.clientY > bounds.bottom) scores.close();
            };
        }
        this.setupSocketListeners();
    }

    getSelectedGameType() {
        const select = document.getElementById('gameTypeSelect');
        return select?.value || 'poker';
    }

    setupSocketListeners() {
        this.socket.on('connect', () => {
            this.awaitingResume = Boolean(this.membership);
            if (this.membership) this.socket.emit('resumeRoom', this.membership);
            this.updateStatus('Подключено', 'success');
            this.updateRoomAvailability();
        });

        // ✅ ОБРАБОТЧИК: Статистика сервера
        this.socket.on('serverStats', (stats) => {
            const playersEl = document.getElementById('statPlayers');
            const roomsEl = document.getElementById('statRooms');

            if (playersEl) {
                playersEl.textContent = stats.totalPlayersConnected || 0;
            }

            if (roomsEl) {
                roomsEl.textContent = stats.activeRooms || 0;
            }
        });

        // ✅ ОБРАБОТЧИК: Список доступных комнат
        this.socket.on('availableRooms', (rooms) => {
            this.updateRoomsList(rooms);
        });

        setInterval(() => {
            if (this.socket.connected && document.getElementById('menuScreen')?.classList.contains('active')) {
                this.socket.emit('getAvailableRooms');
            }
        }, 5000);

        this.socket.on('disconnect', () => {
            this.isProcessing = false;
            this.awaitingResume = Boolean(this.membership);
            this.updateStatus('Восстанавливаем соединение…', 'warning');
            this.updateRoomAvailability();
        });

        this.socket.on('connect_error', () => {
            this.updateStatus('Не удалось подключиться. Повторяем попытку…', 'warning');
        });

        for (const event of ['roomCreated', 'roomJoined', 'roomResumed']) {
            this.socket.on(event, ({ roomId, playerIdx, resumeToken, state }) => {
                this.saveMembership({ roomId, resumeToken });
                this.roomId = roomId;
                this.playerIdx = playerIdx;
                this.gameType = state.gameType;
                this.awaitingResume = false;
                this.jokerChoiceSent = false;
                this.kozelSelectedIdxs = [];
                this.kozelSuitLock = null;
                document.getElementById('displayRoomId').textContent = roomId;
                this.applyRoomState(state);
            });
        }

        for (const event of ['playerJoined', 'playerLeft', 'roomUpdated', 'gameState']) {
            this.socket.on(event, state => {
                if (this.canUseRoom() && state.roomId === this.roomId) this.applyRoomState(state);
            });
        }

        // Every start, bid and play is followed by a snapshot with this seat's hand.
        this.socket.on('gameFinished', state => {
            if (this.membership && state.roomId === this.roomId) this.applyRoomState(state);
        });

        this.socket.on('resumeFailed', ({ reason } = {}) => {
            if (this.awaitingResume) this.resetRoom(reason || 'Место в комнате больше недоступно.');
        });
        this.socket.on('roomClosed', ({ reason }) => {
            if (this.membership) this.resetRoom(reason);
        });

        this.socket.on('error', (error) => {
            this.isProcessing = false;
            this.jokerChoiceSent = false;

            if (error.includes('Недопустимый ход')) {
                alert('⚠️ ' + error + '\n\n📜 ПРАВИЛА РАСПИСНОГО ПОКЕРА:\n' +
                    '1️⃣ Есть масть хода — ходи ею\n' +
                    '2️⃣ Нет масти — бей козырем\n' +
                    '3️⃣ Нет ничего — сбрасывай любую');
            } else {
                alert('⚠️ ' + error);
            }
            this.updateStatus(error, 'error');
        });

        this.socket.on('roundFinished', ({ roundNumber, totalRounds, playersScores, modeKey }) => {
            if (this.canUseRoom()) this.showRoundFinishedNotification(roundNumber, totalRounds, playersScores, modeKey);
        });
    }
    
    getSortValue(card) {
        const value = card.value + SUITS_SORT_VALUE[card.suit];
        const trumpValue = card.suit === this.gameState.trumpSuit ? 1000 : 0;
        const jokerValue =  card.isSixSpades ? 2000 : 0;

        return value + trumpValue + jokerValue
    }

    prepareCards(hand) {
        if(!hand){
            return []
        }
        return hand
        .map((c, id) => ({ ...c, id }))
        .sort((a, b) => this.getSortValue(b) - this.getSortValue(a));
    }

    textElement(tagName, text, className = '') {
        const element = document.createElement(tagName);
        element.className = className;
        element.textContent = text;
        return element;
    }

    // ✅ МЕТОД: Показ уведомления о завершении раунда
    showRoundFinishedNotification(roundNumber, totalRounds, playersScores, modeKey) {
        // ✅ Создаём уведомление
        const notification = document.createElement('div');
        notification.className = 'round-finished-notification';
        notification.id = 'roundFinishedNotification';

        const scores = document.createElement('div');
        scores.className = 'scores-container';
        playersScores.forEach(player => {
            const success = player.tricks === player.bid;
            const row = document.createElement('div');
            let result = `${player.tricks}/${player.bid} ${success ? '✅' : '❌'}`;
            row.className = 'player-score';
            if (modeKey === 'KHAPKI') {
                result = `Взяток: ${player.tricks} · +${player.points}`;
            } else {
                row.classList.add(success ? 'success' : 'fail');
            }
            row.append(
                this.textElement('span', player.name, 'player-name'),
                this.textElement('span', result, 'player-result')
            );
            scores.appendChild(row);
        });

        const timer = this.textElement('span', '5');
        timer.id = 'countdownTimer';
        const countdown = document.createElement('div');
        countdown.className = 'countdown';
        countdown.append('Следующий раунд через ', timer, ' сек...');
        notification.append(
            this.textElement('div', 'Раунд завершен', 'round-title'),
            this.textElement('div', `${roundNumber} из ${totalRounds}`, 'round-number'),
            scores, countdown
        );
        document.body.appendChild(notification);

        // ✅ Запускаем обратный отсчёт
        let secondsLeft = 5;
        const countdownInterval = setInterval(() => {
            secondsLeft--;
            timer.textContent = secondsLeft;

            if (secondsLeft <= 0) {
                clearInterval(countdownInterval);
            }
        }, 1000);

        // ✅ Удаляем уведомление через 5 секунд
        setTimeout(() => {
            notification.remove();
        }, 5000);
    }


    readMembership() {
        try {
            const saved = JSON.parse(sessionStorage.getItem('raspisnoy.room'));
            if (saved && typeof saved.roomId === 'string' && typeof saved.resumeToken === 'string') {
                return { roomId: saved.roomId, resumeToken: saved.resumeToken };
            }
        } catch {
            // The browser may disable tab storage.
        }
        return null;
    }

    saveMembership(membership) {
        this.membership = membership;
        try {
            if (membership) sessionStorage.setItem('raspisnoy.room', JSON.stringify(membership));
            else sessionStorage.removeItem('raspisnoy.room');
        } catch {
            // The in-memory credential still supports transport reconnects.
        }
    }

    canUseRoom() {
        return Boolean(this.membership && this.socket.connected && !this.awaitingResume);
    }

    canAct() {
        return this.canUseRoom() && !this.gameState?.gamePaused && !this.isProcessing;
    }

    canPlay() {
        return this.canAct() && this.gameState?.gameState === 'playing'
            && !this.gameState.waitingForJokerChoice && !this.gameState.trickCompleted;
    }

    updateRoomAvailability() {
        let message = '';
        if (this.membership && !this.canUseRoom()) {
            message = 'Восстанавливаем соединение с комнатой…';
        } else if (this.gameState?.gamePaused) {
            message = 'Игра на паузе. Ждём возвращения игрока.';
        }
        const notice = document.getElementById('roomConnectionNotice');
        notice.textContent = message;
        notice.hidden = !message;
        document.getElementById('waitingScreen').inert = Boolean(message);
        document.getElementById('gameScreen').inert = Boolean(message);
        if (message) {
            const scores = document.getElementById('scoreDialog');
            if (scores?.open) scores.close();
            document.getElementById('jokerChoiceModal')?.remove();
        }
    }

    applyRoomState(state) {
        this.gameState = state;
        if (Number.isInteger(state.playerIdx)) this.playerIdx = state.playerIdx;
        if (Array.isArray(state.hand)) this.myHand = this.prepareCards(state.hand);
        this.isProcessing = false;
        this.updateRoomAvailability();

        if (state.gameState === 'waiting') {
            this.showScreen('waitingScreen');
            this.updatePlayersList();
        } else if (state.gameState === 'finished') {
            this.saveMembership(null);
            document.getElementById('jokerChoiceModal')?.remove();
            document.getElementById('roundFinishedNotification')?.remove();
            this.showResults();
        } else {
            this.showScreen('gameScreen');
            this.updateGameDisplay();
            const modal = document.getElementById('jokerChoiceModal');
            if (state.waitingForJokerChoice && state.pendingJoker && !state.gamePaused) {
                if (!modal && !this.jokerChoiceSent) {
                    const { card, isFirstCard } = state.pendingJoker;
                    this.showJokerChoiceModal(card, state.currentTrick + 1, isFirstCard);
                }
            } else {
                this.jokerChoiceSent = false;
                modal?.remove();
            }
        }
    }

    resetRoom(reason) {
        this.saveMembership(null);
        this.roomId = null;
        this.playerIdx = null;
        this.gameState = null;
        this.myHand = [];
        this.isProcessing = false;
        this.awaitingResume = false;
        this.jokerChoiceSent = false;
        this.handSelectionKey = null;
        this.selectedPokerCardId = null;
        this._kozelPausedTrickKey = null;
        this.kozelSelectedIdxs = [];
        document.getElementById('jokerChoiceModal')?.remove();
        document.getElementById('roundFinishedNotification')?.remove();
        this.updateRoomAvailability();
        this.showScreen('menuScreen');
        this.updateStatus(reason, 'warning');
    }

    createRoom(testMode = false) {
        if (!this.socket.connected || this.membership || this.isProcessing) return;
        const playerName = document.getElementById('playerName').value.trim();
        if (!playerName) { alert('Введите ваше имя!'); return; }
        this.gameType = this.getSelectedGameType();

        this.isProcessing = true;
        this.socket.emit('createRoom', {
            playerName,
            maxPlayers: this.gameType === 'kozel' ? 2 : 4,
            testMode: testMode,  // ✅ Передаём флаг
            gameType: this.gameType
        });
    }

    joinRoom() {
        if (!this.socket.connected || this.membership || this.isProcessing) return;
        const playerName = document.getElementById('playerName').value.trim();
        const roomId = document.getElementById('roomIdInput').value.trim().toUpperCase();
        if (!playerName) { alert('Введите ваше имя!'); return; }
        if (!roomId) { alert('Введите код комнаты!'); return; }
        this.gameType = this.getSelectedGameType();
        this.isProcessing = true;
        this.socket.emit('joinRoom', { roomId, playerName, gameType: this.gameType });
    }

    startGame() {
        if (!this.canAct() || this.playerIdx !== 0 || this.gameState?.gameState !== 'waiting') return;
        this.isProcessing = true;
        this.socket.emit('startGame', { roomId: this.roomId });
    }

    makeBid(bid) {
        if (!this.canAct() || this.gameState?.gameState !== 'bidding' || this.getCurrentPlayerIdx() !== this.playerIdx) return;
        this.isProcessing = true;
        this.socket.emit('makeBid', { roomId: this.roomId, bid });
    }

    playCard(cardIdx, action = null) {
        if (!this.canPlay() || this.getCurrentPlayerIdx() !== this.playerIdx) return;

        if (!this.myHand || this.myHand.length === 0) {
            console.warn('⚠️ Нет карт в руке');
            return;
        }

        const isKozel = this.gameState?.gameType === 'kozel';
        const cardIdxs = Array.isArray(cardIdx) ? cardIdx : [cardIdx];

        if (cardIdxs.length === 0 || cardIdxs.some((i) => i < 0 || i >= this.myHand.length)) {
            console.warn('⚠️ Неверные индексы карты:', cardIdxs);
            return;
        }

        // ✅ БЛОКИРУЕМ интерфейс СРАЗУ, до отправки
        this.isProcessing = true;

        this.socket.emit('playCard', {
            roomId: this.roomId,
            cardIdx: isKozel ? cardIdxs : cardIdxs[0],
            action: action
        });
    }

    showScreen(screenId) {
        const scores = document.getElementById('scoreDialog');
        if (screenId !== 'gameScreen' && scores?.open) scores.close();
        if (document.getElementById(screenId).classList.contains('active')) return;
        document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
        document.getElementById(screenId).classList.add('active');
    }

    updateStatus(message, type) {
        const status = document.getElementById('connectionStatus');
        status.textContent = message;
        status.className = 'status ' + type;
    }

    updatePlayersList() {
        if (!this.gameState) return;
        const list = document.getElementById('playersList');
        list.replaceChildren(this.textElement('h2', 'Игроки'));
        this.gameState.players.forEach((player, idx) => {
            const div = document.createElement('div');
            div.className = 'player-waiting';
            div.append(this.textElement('span', player.name));
            if (idx === this.playerIdx) div.appendChild(this.textElement('small', ' · Вы'));
            if (player.isDealer) div.appendChild(this.textElement('small', ' · Сдающий'));
            list.appendChild(div);
        });

        // ✅ Настройки комнаты: режим
        this.updateRoomSettings();

        const startBtn = document.getElementById('startBtn');
        if (this.playerIdx === 0 && this.gameState.players.length >= 2) {
            startBtn.classList.remove('hidden');
        } else {
            startBtn.classList.add('hidden');
        }
    }

    updateRoomSettings() {
        const container = document.getElementById('modeCheckboxes');
        const help = document.getElementById('modeHelp');
        if (!container || !help || !this.gameState) return;
        if (this.gameState.gameType === 'kozel') {
            container.textContent = 'Козёл один на один';
            help.textContent = 'Партия до 12 штрафных очков.';
            return;
        }

        const isHost = this.playerIdx === 0;
        const availableModes = Array.isArray(this.gameState.availableModes) ? this.gameState.availableModes : [];
        const selectedModeKeys = Array.isArray(this.gameState.selectedModeKeys)
            ? this.gameState.selectedModeKeys
            : [];

        // ✅ Рендерим чекбоксы (и поддерживаем idempotent updates)
        const nextKeys = availableModes.map(m => m.key);
        const currentKeys = [...container.querySelectorAll('input[type="checkbox"][data-mode-key]')].map(i => i.dataset.modeKey);
        const keysChanged =
            currentKeys.length !== nextKeys.length ||
            currentKeys.some((k, i) => k !== nextKeys[i]);

        if (keysChanged) {
            container.innerHTML = '';

            const list = document.createElement('div');
            list.className = 'mode-list';

            availableModes.forEach(({ key, name }) => {
                const row = document.createElement('label');
                row.className = 'mode-item';
                if (isHost) {
                    row.style.cursor = 'pointer';
                }

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.dataset.modeKey = key;
                cb.disabled = !isHost;
                cb.checked = selectedModeKeys.includes(key);

                const text = document.createElement('span');
                text.textContent = name.replace(/^\S+ (?=[А-ЯЁ])/, '');

                row.appendChild(cb);
                row.appendChild(text);
                list.appendChild(row);
            });

            container.appendChild(list);
        } else {
            // ✅ Обновляем checked/disabled без пересоздания DOM
            const inputs = [...container.querySelectorAll('input[type="checkbox"][data-mode-key]')];
            inputs.forEach((cb) => {
                cb.disabled = !isHost;
                cb.parentElement.style.cursor = isHost ? 'pointer' : '';
                cb.checked = selectedModeKeys.includes(cb.dataset.modeKey);
            });
        }

        help.textContent = isHost
            ? 'Выберите режимы кампании и нажмите «Начать игру».'
            : 'Режимы выбирает создатель комнаты.';

        if (!container.dataset.bound) {
            container.addEventListener('change', () => {
                if (!this.canAct() || this.playerIdx !== 0 || this.gameState?.gameState !== 'waiting') return;

                const inputs = [...container.querySelectorAll('input[type="checkbox"][data-mode-key]')];
                const modeKeys = inputs.filter(i => i.checked).map(i => i.dataset.modeKey);

                // ✅ Нельзя оставить пусто
                if (modeKeys.length === 0) {
                    inputs.forEach(cb => { cb.checked = this.gameState.selectedModeKeys.includes(cb.dataset.modeKey); });
                    return;
                }

                this.socket.emit('setRoomModes', { roomId: this.roomId, modeKeys });
            });
            container.dataset.bound = '1';
        }
    }

    updateGameDisplay() {
        if (!this.gameState) {
            console.log('⚠️ Нет состояния игры');
            return;
        }
        if (this.gameState.gameState === 'finished') {
            this.showResults();
            return;
        }
        this.updateHeaders();
        this.updateScoreboards();
        this.updatePlayersArea();
        this.updateCardsOnTable();
        this.updateControlArea();
    }

    usesBids() {
        const { gameType, mode } = this.gameState;
        return gameType === 'poker' && mode !== '🔥 Хапки' && mode !== '😈 Мизер';
    }

    isHandHidden() {
        return this.gameState.mode === '👁️ Слепая' && !this.gameState.players[this.playerIdx]?.hasBid;
    }

    updateHeaders() {
        const state = this.gameState;
        const kozel = state.gameType === 'kozel';
        const online = state.players.filter(player => player.isConnected !== false).length;
        const current = this.getCurrentPlayerIdx();
        const myTurn = current === this.playerIdx;
        const name = state.players[current]?.name || 'Соперник';
        const title = kozel ? 'Козёл' : state.mode?.split(' ').slice(1).join(' ') || state.mode;
        document.getElementById('gameBrand').textContent = kozel ? 'Козёл' : 'Расписной покер';
        document.getElementById('gameRoomCode').textContent = state.roomId;
        document.getElementById('gamePlayerCount').textContent = countLabel(online, 'игрок', 'игрока', 'игроков') + ' онлайн';
        document.getElementById('modeBar').textContent = title;
        const round = document.getElementById('progressBar');
        round.textContent = kozel ? `Кон ${state.roundNumber}` : `Раунд ${state.roundNumber} из ${state.maxRounds}`;
        round.title = kozel ? '' : `Режим ${state.modeIdx} из ${state.totalModes}${state.testMode ? ' · Тестовая раздача' : ''}`;
        const trick = state.currentTrick + (state.trickCompleted ? 0 : 1);
        document.getElementById('infoBar').textContent = kozel ? `В колоде ${state.kozel.deckCount}`
            : state.gameState === 'bidding' ? 'Торговля' : `Взятка ${trick} из ${state.cardsPerRound}`;
        document.getElementById('handCount').textContent = this.isHandHidden() ? 'Скрыта до заявки'
            : countLabel(this.myHand.length, 'карта', 'карты', 'карт');

        let status;
        if (state.gamePaused) status = 'Пауза';
        else if (state.gameState === 'roundEnd') status = 'Итоги кона';
        else if (state.trickCompleted) status = state.trickLeader === this.playerIdx ? 'Ваша взятка' : `Взятка · ${state.players[state.trickLeader].name}`;
        else if (state.waitingForJokerChoice) status = state.pendingJoker ? 'Выберите силу джокера' : 'Выбирают силу джокера';
        else if (state.gameState === 'bidding') status = myTurn ? 'Ваша заявка' : `Заявка · ${name}`;
        else status = myTurn ? 'Ваш ход' : `Ход · ${name}`;
        document.getElementById('turnBar').textContent = status;

        const suit = state.trumpSuit;
        const red = suit === '♥' || suit === '♦' ? ' red' : '';
        const suitIcon = () => this.textElement('b', suit, 'trump-symbol' + red);
        for (const id of ['trumpLabel', 'mobileTrump']) {
            const label = document.getElementById(id);
            if (suit) label.replaceChildren(id === 'mobileTrump' ? 'Козырь ' : '', suitIcon(), ' ' + SUIT_NAMES[suit]);
            else label.textContent = 'Без козыря';
        }
        document.getElementById('trumpArt').replaceChildren(this.textElement('div', '', 'back'),
            this.textElement('div', suit || '✧', 'trump-emblem' + red));
    }

    seatPosition(idx) {
        const length = this.gameState.players.length;
        return SEATS[length][(idx - this.playerIdx + length) % length];
    }

    updatePlayersArea() {
        const area = document.getElementById('playersArea');
        const state = this.gameState;
        const biddingMode = this.usesBids();
        area.replaceChildren();
        const current = state.gamePaused || state.trickCompleted || state.gameState === 'roundEnd' ? null : this.getCurrentPlayerIdx();

        state.players.forEach((player, idx) => {
            const own = idx === this.playerIdx;
            const seat = document.createElement('div');
            seat.className = own ? 'your-seat' : 'seat ' + this.seatPosition(idx);
            if (idx === current) seat.classList.add('current');
            seat.title = player.name + (player.isDealer ? ' · Сдающий' : '');
            if (own) {
                seat.append(this.textElement('i', '', 'dot'), 'Вы');
            } else {
                const art = this.textElement('div', '', 'seat-art');
                art.appendChild(this.textElement('span', Array.from(player.name)[0]?.toUpperCase() || '', 'avatar'));
                const name = this.textElement('b', player.name, 'seat-name');
                name.title = player.name;
                seat.append(art, name);
            }
            if (player.isDealer) {
                const badge = this.textElement('span', 'С', 'dealer-mark');
                badge.title = 'Сдающий';
                badge.setAttribute('aria-label', 'Сдающий');
                seat.appendChild(badge);
            }
            const bid = player.hasBid ? player.bid : '—';
            const numbers = this.textElement('span', biddingMode ? `${player.tricks} / ${bid}`
                : countLabel(player.tricks, 'взятка', 'взятки', 'взяток'), 'seat-numbers');
            numbers.title = biddingMode ? `Взято: ${player.tricks}, заявка: ${bid}` : numbers.textContent;
            numbers.setAttribute('aria-label', numbers.title);
            seat.appendChild(numbers);
            area.appendChild(seat);
        });
        this.updatePlayerHand();
    }

    updateScoreboards() {
        const state = this.gameState;
        const kozel = state.gameType === 'kozel';
        const bids = this.usesBids();
        const columns = ['Игрок', 'Взято', ...(kozel ? ['Карты', 'Штраф'] : bids ? ['Заявка', 'Очки'] : ['Очки'])];
        for (const id of ['scoreboard', 'mobileScoreboard']) {
            const table = document.createElement('table');
            const head = document.createElement('thead');
            const headings = document.createElement('tr');
            for (const label of columns) {
                const th = this.textElement('th', label);
                th.scope = 'col';
                headings.appendChild(th);
            }
            head.appendChild(headings);
            const body = document.createElement('tbody');
            state.players.forEach((player, idx) => {
                const row = document.createElement('tr');
                const own = idx === this.playerIdx;
                row.setAttribute('data-player', own ? 'you' : String(idx));
                const name = document.createElement('td');
                name.title = player.name;
                name.append(this.textElement('i', '', 'name-dot ' + this.seatPosition(idx)), own ? 'Вы' : player.name);
                row.append(name, this.textElement('td', player.tricks));
                if (bids) row.appendChild(this.textElement('td', player.hasBid ? player.bid : '—'));
                if (kozel) row.appendChild(this.textElement('td', player.handLength));
                row.appendChild(this.textElement('td', kozel ? player.penalties : player.score));
                body.appendChild(row);
            });
            table.append(head, body);
            document.getElementById(id).replaceChildren(table);
        }
    }

    syncHandSelection() {
        const state = this.gameState;
        // A server index can refer to a different card after a play or a new deal.
        const key = JSON.stringify([
            this.roomId, this.playerIdx, state.gameType, state.gameState, state.modeIdx, state.roundNumber,
            state.currentTrick, this.getCurrentPlayerIdx(), state.waitingForJokerChoice, state.trickCompleted,
            (state.cardsOnTable || []).map(({ card, playerIdx, trickComplete }) => [playerIdx, card.rank, card.suit, trickComplete]),
            this.myHand.map(card => [card.id, card.rank, card.suit]),
        ]);
        if (key !== this.handSelectionKey) {
            this.handSelectionKey = key;
            this.selectedPokerCardId = null;
            this.kozelSelectedIdxs = [];
            this.kozelSuitLock = null;
        }
    }

    kozelCompletedTrickKey() {
        return (this.gameState.cardsOnTable || []).filter(entry => entry.trickComplete)
            .map(({ card }) => card.rank + card.suit).join(',');
    }

    legalHandIndices() {
        if (!this.canPlay() || this.getCurrentPlayerIdx() !== this.playerIdx) return [];
        const indices = this.getValidClientIndices();
        if (this.gameState.gameType !== 'kozel') return indices;
        const completedTrick = this.kozelCompletedTrickKey();
        if (completedTrick && (this._kozelPausedTrickKey !== completedTrick || !this._kozelPauseExpired)) return [];

        const attackCount = (this.gameState.cardsOnTable || []).filter(entry => !entry.trickComplete).length;
        return indices.filter(index => {
            const card = this.myHand[index];
            if (this.kozelSelectedIdxs.includes(card.id)) return true;
            if (attackCount) return this.kozelSelectedIdxs.length < attackCount;
            return !this.kozelSuitLock || card.isSixSpades || card.suit === this.kozelSuitLock;
        });
    }

    updatePlayerHand() {
        const hand = document.getElementById('playerHand');
        const focusedId = document.activeElement?.dataset?.cardId;
        this.syncHandSelection();
        const hidden = this.isHandHidden();
        const visibleCards = hidden ? [] : this.myHand;
        hand.classList.toggle('hand-long', visibleCards.length > 6);
        hand.classList.toggle('hand-full', visibleCards.length > 10);
        if (hidden) {
            hand.replaceChildren(this.textElement('span', 'Карты откроются после вашей заявки', 'hand-hidden-message'));
            return;
        }

        const legal = this.legalHandIndices();
        if (this.gameState.gameType !== 'kozel') {
            if (legal.length === 1) this.selectedPokerCardId = this.myHand[legal[0]].id;
            else if (!legal.some(index => this.myHand[index].id === this.selectedPokerCardId)) this.selectedPokerCardId = null;
        }
        const buttons = visibleCards.map((card, index) => this.createPlayerCardMini(card, legal.includes(index)));
        hand.replaceChildren(...buttons);
        if (focusedId !== undefined) buttons.find(button => button.dataset.cardId === focusedId && !button.disabled)?.focus();
    }

    createPlayerCardMini(card, legal) {
        const button = document.createElement('button');
        const state = this.gameState;
        const isKozel = state.gameType === 'kozel';
        const selected = isKozel ? this.kozelSelectedIdxs.includes(card.id) : this.selectedPokerCardId === card.id;
        button.type = 'button';
        button.className = 'in-hand';
        button.dataset.cardId = String(card.id);
        button.dataset.legal = String(legal);
        button.setAttribute('aria-pressed', String(selected));
        button.setAttribute('aria-label', playingCardName(card));
        button.title = playingCardName(card);
        button.disabled = !legal;
        button.append(createPlayingCard(card));
        if (legal) {
            button.onclick = () => {
                if (state !== this.gameState || !this.legalHandIndices().some(index => this.myHand[index].id === card.id)) return;
                if (isKozel) {
                    if (this.kozelSelectedIdxs.includes(card.id)) {
                        this.kozelSelectedIdxs = this.kozelSelectedIdxs.filter(id => id !== card.id);
                    } else {
                        this.kozelSelectedIdxs.push(card.id);
                    }
                    this.kozelSuitLock = this.myHand.find(c => !c.isSixSpades && this.kozelSelectedIdxs.includes(c.id))?.suit || null;
                } else {
                    this.selectedPokerCardId = card.id;
                }
                this.updatePlayerHand();
                this.updateControlArea();
            };
        }
        return button;
    }

    canKozelBeat(attackCard, defendCard) {
        if (!attackCard || !defendCard) return false;
        if (defendCard.isSixSpades) return true; // 6♠ - джокер

        // Если атаковали пиками — отбиваем ТОЛЬКО пиками (по старшинству)
        if (attackCard.suit === '♠') {
            return defendCard.suit === '♠' &&
                KOZEL_RANK_ORDER[defendCard.rank] > KOZEL_RANK_ORDER[attackCard.rank];
        }

        // Та же масть
        if (defendCard.suit === attackCard.suit) {
            return KOZEL_RANK_ORDER[defendCard.rank] > KOZEL_RANK_ORDER[attackCard.rank];
        }

        // Козырь (если козыря нет — this.gameState.trumpSuit будет null)
        if (this.gameState?.trumpSuit && defendCard.suit === this.gameState.trumpSuit) {
            if (attackCard.suit === this.gameState.trumpSuit) {
                return KOZEL_RANK_ORDER[defendCard.rank] > KOZEL_RANK_ORDER[attackCard.rank];
            }
            return true; // любой козырь бьет не-козырную атаку
        }

        return false;
    }

    resetKozelSelection() {
        this.kozelSelectedIdxs = [];
        this.kozelSuitLock = null;
        // Чтобы UI не показывал старое выделение до прихода gameState.
        this.updatePlayersArea();
        this.updateControlArea();
    }

    clientHasHammer() {
        if (!this.myHand || this.myHand.length < 4) return false;
        const jokerCount = this.myHand.filter(c => c.isSixSpades).length;
        const nonJokers = this.myHand.filter(c => !c.isSixSpades);
        for (const suit of ['♠', '♥', '♦', '♣']) {
            if (nonJokers.filter(c => c.suit === suit).length + jokerCount >= 4) return true;
        }
        return false;
    }

    clientHasMoscow() {
        if (!this.myHand || this.myHand.length < 4) return false;
        const POINTS = { 'A': 11, '10': 10, 'K': 4, 'Q': 3, 'J': 2 };
        return this.myHand.reduce((sum, c) => sum + (c.isSixSpades ? 11 : (POINTS[c.rank] || 0)), 0) >= 41;
    }

    submitKozelCombo(comboType) {
        if (!this.canPlay() || this.gameState.gameType !== 'kozel') return;
        this.isProcessing = true;
        this.socket.emit('playCombo', {
            roomId: this.roomId,
            comboType,
        });
    }

    submitKozelAttack() {
        if (!this.canPlay()) return;
        if (!Array.isArray(this.kozelSelectedIdxs) || this.kozelSelectedIdxs.length === 0) return;

        const cardIdxs = [...this.kozelSelectedIdxs];
        this.resetKozelSelection();
        this.playCard(cardIdxs, 'attack');
    }

    submitKozelDefense(action = 'discard') {
        if (!this.canPlay()) return;

        const attackCount = (this.gameState.cardsOnTable || []).filter(e => !e.trickComplete).length;
        if (!Array.isArray(this.kozelSelectedIdxs) || this.kozelSelectedIdxs.length !== attackCount) return;

        const cardIdxs = [...this.kozelSelectedIdxs];
        this.resetKozelSelection();
        this.playCard(cardIdxs, action);
    }

    canKozelBeatAllFromSelection() {
        const attackEntries = this.gameState.cardsOnTable || [];
        const attackSuit = this.gameState.kozelAttackSuit || '♠';

        const attackCardsNorm = attackEntries.map(({ card }) => {
            if (card.isSixSpades) {
                return { suit: attackSuit, rank: 'A', isSixSpades: false };
            }
            return { suit: card.suit, rank: card.rank, isSixSpades: false };
        });

        const defenseCards = (this.kozelSelectedIdxs || [])
            .map((i) => this.myHand.find(c => c.id === i))
            .filter(Boolean);

        if (attackCardsNorm.length === 0) return false;
        if (defenseCards.length !== attackCardsNorm.length) return false;

        const n = attackCardsNorm.length;
        const used = Array(n).fill(false);

        const dfs = (attackIdx) => {
            if (attackIdx >= n) return true;
            for (let defendIdx = 0; defendIdx < n; defendIdx++) {
                if (used[defendIdx]) continue;
                const defendCard = defenseCards[defendIdx];
                if (this.canKozelBeat(attackCardsNorm[attackIdx], defendCard)) {
                    used[defendIdx] = true;
                    if (dfs(attackIdx + 1)) return true;
                    used[defendIdx] = false;
                }
            }
            return false;
        };

        return dfs(0);
    }

    updateCardsOnTable() {
        const area = document.getElementById('cardsOnTable');
        const entries = this.gameState.cardsOnTable || [];
        area.replaceChildren();
        if (!entries.length) return;
        if (this.gameState.gameType !== 'kozel') {
            entries.forEach((entry, order) => {
                const node = this.createCardElement(entry, order);
                node.className = 'played ' + this.seatPosition(entry.playerIdx)[0];
                area.append(node);
            });
            return;
        }

        const piles = document.createElement('div');
        piles.className = 'kozel-piles';
        for (const [isDefense, label] of [[false, 'Атака'], [true, 'Защита']]) {
            const cards = document.createElement('div');
            cards.className = 'kozel-pile-cards';
            entries.forEach((entry, order) => {
                if (Boolean(entry.isDefense) !== isDefense) return;
                const node = this.createCardElement(entry, order, label);
                node.className = 'kozel-played';
                cards.append(node);
            });
            if (!cards.children.length) continue;
            const pile = document.createElement('div');
            pile.className = 'kozel-pile';
            pile.append(this.textElement('div', label, 'kozel-pile-label'), cards);
            piles.append(pile);
        }
        if (entries.some(entry => entry.trickComplete) && this.gameState.lastTrickWinner) {
            piles.append(this.textElement('div', 'Взятку взял ' + this.gameState.lastTrickWinner.name, 'kozel-trick-winner'));
        }
        area.append(piles);
    }

    createCardElement({ playerIdx, card }, order, group = '') {
        const player = this.gameState.players[playerIdx];
        const node = document.createElement('div');
        const details = [player.name, playingCardName(card), group, 'Порядок ' + (order + 1)];
        if (player.isDealer) details.push('Дилер');
        if (card.jokerPower) details.push(card.jokerPower === 'high' ? 'Старший джокер' : 'Младший джокер');
        node.title = details.filter(Boolean).join(' · ');
        node.setAttribute('role', 'img');
        node.setAttribute('aria-label', node.title);
        node.append(createPlayingCard(card));
        return node;
    }

    getCurrentPlayerIdx() {
        const state = this.gameState;
        if (!state) return null;
        if (state.gameType === 'kozel' || state.gameState === 'bidding') return state.currentPlayer ?? null;
        if (state.gameState !== 'playing') return null;
        return (state.trickLeader + (state.cardsOnTable?.length || 0)) % state.players.length;
    }

    getValidClientIndices() {
        if (!this.myHand || this.myHand.length === 0) return [];
        if (this.gameState?.gameType === 'kozel') {
            return this.myHand.map((_, i) => i);
        }

        // ✅ Если есть условие джокера — находим ОДНУ конкретную карту
        if (this.gameState.jokerCondition &&
            this.gameState.jokerPlayerIdx !== this.playerIdx) {

            const { suit, cardType } = this.gameState.jokerCondition;

            // Находим все карты нужной масти (исключая джокеров)
            const suitCards = this.myHand.map((card, i) => ({ card, index: i }))
                .filter(({ card }) => card.suit === suit && !card.isSixSpades);

            if (suitCards.length > 0) {
                let validIndex = -1;

                if (cardType === 'high') {
                    // ✅ Находим ОДНУ старшую карту
                    const maxCard = suitCards.reduce((max, current) =>
                        current.card.value > max.card.value ? current : max
                    );
                    validIndex = maxCard.index;
                    console.log(`🔍 Клиент: условие джокера → валидна только ${maxCard.card.rank}${maxCard.card.suit}`);
                } else if (cardType === 'low') {
                    // ✅ Находим ОДНУ младшую карту
                    const minCard = suitCards.reduce((min, current) =>
                        current.card.value < min.card.value ? current : min
                    );
                    validIndex = minCard.index;
                    console.log(`🔍 Клиент: условие джокера → валидна только ${minCard.card.rank}${minCard.card.suit}`);
                }

                // ✅ Возвращаем ОДНУ карту + джокеры
                const jokerIndices = this.myHand.map((_, i) => i).filter(i => this.myHand[i].isSixSpades);
                return [validIndex, ...jokerIndices].filter(i => i !== -1);
            }

            // Если нет карт нужной масти — можно сбрасывать любые
            return this.myHand.map((_, i) => i);
        }

        // ✅ Обычная логика (без условия джокера)
        const cardsOnTableCount = this.gameState.cardsOnTable ? this.gameState.cardsOnTable.length : 0;
        if (cardsOnTableCount === 0 || !this.gameState.leadSuit) {
            return this.myHand.map((_, i) => i);
        }

        const leadSuit = this.gameState.leadSuit;
        const mode = this.gameState.mode;

        const sameSuitIndices = this.myHand.map((_, i) => i).filter(i =>
            this.myHand[i].suit === leadSuit && !this.myHand[i].isSixSpades
        );

        if (sameSuitIndices.length > 0) {
            const jokerIndices = this.myHand.map((_, i) => i).filter(i => this.myHand[i].isSixSpades);
            return [...sameSuitIndices, ...jokerIndices];
        }

        if (mode === '🃏 Бескозырка') {
            return this.myHand.map((_, i) => i);
        }

        if (this.gameState.trumpSuit) {
            const trumpIndices = this.myHand.map((_, i) => i).filter(i =>
                this.myHand[i].suit === this.gameState.trumpSuit && !this.myHand[i].isSixSpades
            );
            if (trumpIndices.length > 0) {
                const jokerIndices = this.myHand.map((_, i) => i).filter(i => this.myHand[i].isSixSpades);
                return [...trumpIndices, ...jokerIndices];
            }
        }

        return this.myHand.map((_, i) => i);
    }

    createKozelRoundSummary(round) {
        const summary = document.createElement('div');
        summary.className = 'kozel-summary';
        const table = document.createElement('table');
        summary.append(this.textElement('h3', 'Итоги кона'), table);
        const addRow = (label, values) => {
            const row = document.createElement('tr');
            const heading = this.textElement('th', label);
            heading.scope = 'row';
            row.appendChild(heading);
            values.forEach(value => row.appendChild(this.textElement('td', value)));
            table.appendChild(row);
        };
        addRow('Игрок', round.playerNames);
        addRow('Очки', round.roundPoints);
        addRow('Штраф', round.penalties.map(n => n > 0 ? '+' + n : '0'));
        addRow('Всего', round.totalPenalties.map(n => n + ' / 12'));
        if (round.isEggs) summary.appendChild(this.textElement('p', 'Яйца · штраф следующего кона ×2'));
        return summary;
    }

    updateControlArea() {
        if (!this.gameState) return;
        if (this.gameState.gameState === 'finished') {
            this.showResults();
            return;
        }
        const area = document.getElementById('controlArea');
        area.replaceChildren();
        if (this.gameState.gameType === 'kozel') {
            const currentPlayerIdx = this.getCurrentPlayerIdx();
            const isMyTurn = currentPlayerIdx === this.playerIdx;
            // Считаем только живые карты (не из lastTrick)
            const activeCards = (this.gameState.cardsOnTable || []).filter(e => !e.trickComplete);
            const attackCount = activeCards.length;
            const trickJustComplete = attackCount === 0 && (this.gameState.cardsOnTable || []).some(e => e.trickComplete);
            const phase = attackCount === 0 ? 'attack' : 'defense';
            this.syncHandSelection();

            // Пауза 2 секунды после завершения взятки перед следующим ходом
            if (trickJustComplete) {
                // Уникальный ключ взятки — чтобы не перезапускать таймер при повторных рендерах
                const trickKey = this.kozelCompletedTrickKey();

                if (this._kozelPausedTrickKey !== trickKey) {
                    // Новая завершённая взятка — запускаем таймер один раз
                    this._kozelPausedTrickKey = trickKey;
                    this._kozelPauseExpired = false;
                    setTimeout(() => {
                        if (this._kozelPausedTrickKey !== trickKey) return;
                        this._kozelPauseExpired = true;
                        this.updatePlayerHand();
                        this.updateControlArea();
                    }, 2000);
                }

                if (!this._kozelPauseExpired) {
                    const msg = document.createElement('div');
                    msg.className = 'message';
                    const winner = this.gameState.lastTrickWinner;
                    msg.textContent = winner ? 'Взятку забирает ' + winner.name : 'Взятка завершена';
                    area.appendChild(msg);
                    return;
                }
                // Пауза истекла — показываем обычный UI атаки
            } else {
                this._kozelPausedTrickKey = null;
                this._kozelPauseExpired = false;
            }

            const button = (text, onClick, secondary = false, disabled = false) => {
                const btn = this.textElement('button', text, 'btn ' + (secondary ? 'btn-secondary' : 'btn-primary'));
                btn.type = 'button';
                btn.onclick = onClick;
                btn.disabled = disabled;
                area.appendChild(btn);
            };
            if (this.gameState.gameState === 'roundEnd' && this.gameState.roundSummary) {
                area.appendChild(this.createKozelRoundSummary(this.gameState.roundSummary));
                button('Следующий кон', () => {
                    if (!this.canAct() || this.gameState?.gameState !== 'roundEnd') return;
                    this.isProcessing = true;
                    this.socket.emit('kozelContinue', { roomId: this.roomId });
                });
                return;
            }

            const selected = this.kozelSelectedIdxs.length;
            if (isMyTurn && phase === 'attack') {
                const hint = this.kozelSuitLock ? 'Масть атаки ' + this.kozelSuitLock : 'Выберите карты одной масти';
                area.appendChild(this.textElement('span', hint, 'move-hint'));
                button(selected ? `Ходить · ${countLabel(selected, 'карта', 'карты', 'карт')}` : 'Ходить', () => this.submitKozelAttack(), false, !selected);
            } else if (isMyTurn && selected === attackCount) {
                const canBeat = this.canKozelBeatAllFromSelection();
                if (canBeat) button('Отбить', () => this.submitKozelDefense('beat'));
                button('Скинуть', () => this.submitKozelDefense('discard'), canBeat);
            } else if (isMyTurn) {
                area.appendChild(this.textElement('span', `Выберите для защиты · ${selected} / ${attackCount}`, 'move-hint'));
            }
            if (isMyTurn && selected) button('Очистить выбор', () => this.resetKozelSelection(), true);
            if (!this.gameState.comboBlocked) {
                if (this.clientHasHammer()) button('Молотка', () => this.submitKozelCombo('hammer'), true);
                if (this.clientHasMoscow()) button('Москва', () => this.submitKozelCombo('moscow'), true);
            }
            return;
        }

        const state = this.gameState;
        const myTurn = this.getCurrentPlayerIdx() === this.playerIdx;
        if (state.trickCompleted || state.waitingForJokerChoice || state.gamePaused) return;
        if (state.jokerCondition) {
            const { suit, cardType } = state.jokerCondition;
            const strength = cardType === 'high' ? 'старшую' : 'младшую';
            area.appendChild(this.textElement('div', `Джокер требует ${strength} карту ${suit}`, 'message'));
        }
        if (state.gameState === 'bidding') {
            if (myTurn) this.showBiddingInterface(area);
        } else if (myTurn && state.gameState === 'playing') {
            this.showPlayHints(area);
        }
    }

    showBiddingInterface(area) {
        const state = this.gameState;
        const dealer = state.players[this.playerIdx].isDealer;
        const total = state.players.reduce((sum, player) => sum + (player.hasBid ? player.bid : 0), 0);
        const forbidden = dealer ? state.cardsPerRound - total : null;
        const group = this.textElement('div', '', 'bid-container');
        group.append(this.textElement('div', 'Сколько взяток возьмёте?', 'bid-title'));
        if (forbidden !== null && forbidden >= 0 && forbidden <= state.cardsPerRound) {
            group.append(this.textElement('div', `Сдающему нельзя заказать ${forbidden}`, 'move-hint'));
        }
        const options = this.textElement('div', '', 'bid-options');
        for (let bid = 0; bid <= state.cardsPerRound; bid++) {
            const button = this.textElement('button', bid, 'bid-option');
            button.type = 'button';
            button.setAttribute('aria-label', 'Заявка ' + bid);
            button.disabled = bid === forbidden || !this.canAct();
            if (!button.disabled) {
                button.onclick = () => { if (state === this.gameState) this.makeBid(bid); };
            }
            options.append(button);
        }
        group.append(options);
        area.append(group);
    }

    showPlayHints(area) {
        const state = this.gameState;
        if (this.getCurrentPlayerIdx() !== this.playerIdx) return;
        const legal = this.legalHandIndices();
        const card = this.myHand.find(c => c.id === this.selectedPokerCardId);
        let hint = 'Выберите карту для первого хода';
        if (state.leadSuit) {
            const suited = legal.some(index => this.myHand[index].suit === state.leadSuit && !this.myHand[index].isSixSpades);
            const trump = legal.some(index => this.myHand[index].suit === state.trumpSuit && !this.myHand[index].isSixSpades);
            if (suited) hint = 'Масть хода — ' + SUIT_NAMES[state.leadSuit].toLowerCase();
            else if (trump && !state.jokerCondition) hint = 'Ходите козырем — ' + SUIT_NAMES[state.trumpSuit].toLowerCase();
            else hint = 'Можно сбросить любую карту';
        } else if (state.mode === '😈 Мизер') {
            hint = 'Мизер · Старайтесь не брать взятки';
        } else if (state.mode === '🔥 Хапки') {
            hint = 'Хапки · Каждая взятка приносит 20 очков';
        }
        area.append(this.textElement('span', hint, 'move-hint'));
        const button = this.textElement('button', card ? 'Сыграть ' + card.rank + card.suit : 'Сыграть карту', 'btn btn-primary action');
        button.type = 'button';
        button.disabled = !card || !legal.some(index => this.myHand[index].id === card.id);
        const arrow = this.textElement('span', '→', 'arrow action-arrow');
        arrow.setAttribute('aria-hidden', 'true');
        button.append(arrow);
        if (!button.disabled) {
            button.onclick = () => {
                if (state === this.gameState && this.selectedPokerCardId === card.id &&
                    this.legalHandIndices().some(index => this.myHand[index].id === card.id)) {
                    this.playCard(card.id);
                }
            };
        }
        area.append(button);
    }

    showResults() {
        if (document.getElementById('resultsScreen').classList.contains('active')) return;
        const leaderboard = document.getElementById('leaderboard');
        const isKozel = this.gameState?.gameType === 'kozel';
        document.getElementById('resultsTitle').textContent = isKozel ? 'Партия завершена' : 'Кампания завершена';
        const heading = this.textElement('h2', isKozel ? 'Штрафные очки' : 'Итоговый счёт');
        leaderboard.replaceChildren(heading);
        const sortedPlayers = [...this.gameState.players].sort((a, b) => isKozel ? a.penalties - b.penalties : b.score - a.score);
        sortedPlayers.forEach((player, idx) => {
            const div = document.createElement('div');
            div.className = 'leaderboard-item';
            if (idx === 0) div.classList.add('winner');
            const scoreText = isKozel
                ? `${player.penalties ?? 0} штрафных`
                : `${player.score} очков`;
            const score = this.textElement('strong', scoreText);
            div.append(`${idx + 1}. ${player.name} — `, score);
            leaderboard.appendChild(div);
        });
        this.showScreen('resultsScreen');
    }

    // ✅ МЕТОД: Показать модальное окно выбора силы джокера
    showJokerChoiceModal(card, trickNumber, isFirstCard = false) {
        const modal = document.createElement('dialog');
        modal.className = 'joker-choice-modal';
        modal.id = 'jokerChoiceModal';
        modal.setAttribute('aria-labelledby', 'jokerChoiceTitle');
        // The game is waiting for this choice before it can accept the next play.
        modal.oncancel = event => event.preventDefault();
        const title = this.textElement('h2', 'Ход джокером', 'joker-title');
        title.id = 'jokerChoiceTitle';
        modal.append(this.textElement('span', card.rank + card.suit, 'joker-card'), title,
            this.textElement('div', 'Взятка ' + trickNumber, 'joker-question'));

        let suit = null;
        let cardType = null;
        const powers = document.createElement('div');
        powers.className = 'joker-options';
        const addChoice = (text, value, options, onSelect, className, id) => {
            const button = this.textElement('button', text, className);
            button.type = 'button';
            if (id) button.id = id;
            button.setAttribute('aria-pressed', 'false');
            button.onclick = () => {
                for (const other of options.children) {
                    const chosen = other === button;
                    other.classList.toggle('selected', chosen);
                    other.setAttribute('aria-pressed', String(chosen));
                }
                onSelect(value);
                for (const power of powers.children) power.disabled = !suit || !cardType;
            };
            options.appendChild(button);
            return button;
        };
        if (isFirstCard) {
            const suits = document.createElement('div');
            suits.className = 'joker-suits';
            for (const symbol of SUITS) {
                const b = addChoice(symbol, symbol, suits, value => { suit = value; }, 'joker-suit-btn');
                b.dataset.suit = symbol;
                b.setAttribute('aria-label', SUIT_NAMES[symbol]);
            }
            const types = document.createElement('div');
            types.className = 'joker-cardtype-options';
            addChoice('Старшую', 'high', types, value => { cardType = value; }, 'joker-cardtype-btn', 'cardTypeHigh');
            addChoice('Младшую', 'low', types, value => { cardType = value; }, 'joker-cardtype-btn', 'cardTypeLow');
            modal.append(this.textElement('div', 'Закажите масть', 'joker-suit-title joker-suit-selection'), suits,
                this.textElement('div', 'Какую карту этой масти должны положить?', 'joker-cardtype-title joker-cardtype-selection'), types);
        }
        for (const [value, label, description] of [
            ['high', 'Старший джокер', 'Берёт взятку'],
            ['low', 'Младший джокер', isFirstCard ? 'Берёт, если никто не сыграет в масть или козырем' : 'Уступает взятку'],
        ]) {
            const button = this.textElement('button', label, 'joker-btn');
            button.type = 'button';
            button.id = value === 'high' ? 'jokerHigh' : 'jokerLow';
            button.disabled = isFirstCard;
            button.appendChild(this.textElement('span', description, 'joker-desc'));
            button.onclick = () => this.sendJokerChoice(value, suit, cardType);
            powers.appendChild(button);
        }
        modal.appendChild(powers);
        document.body.appendChild(modal);
        modal.showModal();
    }

    sendJokerChoice(choice, suit = null, cardType = null) {
        if (!this.canAct() || this.jokerChoiceSent || !this.gameState?.waitingForJokerChoice || !this.gameState.pendingJoker) return;
        this.jokerChoiceSent = true;
        this.socket.emit('jokerChoice', { roomId: this.roomId, choice, suit, cardType });
    }

    // ✅ МЕТОД: Обновление списка доступных комнат
    updateRoomsList(rooms) {
        this.availableRooms = rooms || [];
        const container = document.getElementById('roomsList');
        if (!container) return;
        const type = this.getSelectedGameType();
        const matches = this.availableRooms.filter(room => (room.gameType || 'poker') === type);
        container.replaceChildren();
        if (!matches.length) {
            const empty = this.textElement('div', 'Нет доступных комнат', 'rooms-empty');
            empty.append(document.createElement('br'), this.textElement('small', 'Создайте свою или подождите других игроков'));
            container.appendChild(empty);
            return;
        }
        for (const room of matches) {
            const item = document.createElement('div');
            item.className = 'room-item' + (room.hasSpace ? '' : ' room-full');
            const details = this.textElement('div', type === 'kozel' ? 'Козёл' : 'Покер', 'room-details');
            details.appendChild(this.textElement('span', room.playerCount + '/' + room.maxPlayers, 'room-players'));
            if (room.testMode) details.appendChild(this.textElement('span', 'Тест', 'room-test-badge'));
            const info = document.createElement('div');
            info.className = 'room-info';
            info.append(this.textElement('div', room.roomId, 'room-id'), details);
            const join = this.textElement('button', room.hasSpace ? 'Войти' : 'Мест нет', 'room-join-btn');
            join.type = 'button';
            join.disabled = !room.hasSpace;
            join.onclick = () => this.quickJoinRoom(room.roomId);
            item.append(info, join);
            container.appendChild(item);
        }
    }

    quickJoinRoom(roomId) {
        if (!this.socket.connected || this.membership || this.isProcessing) return;
        const playerName = document.getElementById('playerName').value.trim();
        if (!playerName) {
            alert('⚠️ Введите ваше имя перед входом в комнату!');
            document.getElementById('playerName').focus();
            return;
        }

        console.log('🚪 Быстрый вход в комнату:', roomId);
        this.gameType = this.getSelectedGameType();
        this.isProcessing = true;
        this.socket.emit('joinRoom', { roomId, playerName, gameType: this.gameType });
    }
}

function validInvite(roomId, gameType) {
    return /^[0-9a-f]{6}$/i.test(roomId) && ['poker', 'kozel'].includes(gameType);
}

function setupLaunch() {
    if (!globalThis.location) return false;
    const query = new URLSearchParams(location.search);
    const roomId = query.get('room');
    const gameType = query.get('game');
    if (validInvite(roomId, gameType)) {
        document.getElementById('roomIdInput').value = roomId.toUpperCase();
        document.getElementById('gameTypeSelect').value = gameType;
    }

    const hash = new URLSearchParams(location.hash.slice(1));
    return query.get('tg') === '1' || [query, hash].some(params =>
        params.has('tgWebAppData') || params.has('tgWebAppVersion') || params.has('tgWebAppPlatform'));
}

function setupTelegram(game, app) {
    document.documentElement.classList.add('telegram');
    if (typeof app.initData === 'string' && app.initData) game.socket.auth = { initData: app.initData };
    game.socket.on('telegramName', name => {
        const input = document.getElementById('playerName');
        input.value = name;
        input.readOnly = true;
    });

    if (location.protocol === 'https:' && typeof app.openTelegramLink === 'function') {
        const share = document.getElementById('shareRoomBtn');
        share.hidden = false;
        share.onclick = () => {
            if (!game.canUseRoom() || game.gameState?.gameState !== 'waiting') return;
            const { roomId, gameType } = game.gameState;
            if (!validInvite(roomId, gameType)) return;
            const invite = `${location.origin}/?room=${roomId}&game=${gameType}`;
            app.openTelegramLink('https://t.me/share/url?url=' + encodeURIComponent(invite));
        };
    }

    try {
        app.ready?.();
        app.expand?.();
    } catch {
        // The native bridge may be unavailable even if the script loaded.
    }
}

function connectTelegram(game) {
    const script = document.createElement('script');
    script.src = 'https://telegram.org/js/telegram-web-app.js';
    script.referrerPolicy = 'no-referrer';
    const timeout = setTimeout(connect, 5000);
    function connect(app) {
        clearTimeout(timeout);
        script.onload = script.onerror = null;
        if (app) setupTelegram(game, app);
        game.socket.connect();
    }
    script.onload = () => connect(globalThis.Telegram?.WebApp);
    script.onerror = () => connect();
    document.head.append(script);
}

const telegramLaunch = setupLaunch();
const game = new OnlinePokerGame(telegramLaunch ? io({ autoConnect: false }) : io());
if (telegramLaunch) connectTelegram(game);
