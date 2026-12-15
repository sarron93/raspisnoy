const SUITS = ['♠', '♥', '♦', '♣'];

const SUIT_NAMES = { '♠': 'Пики', '♥': 'Червы', '♦': 'Бубны', '♣': 'Трефы' };

function shuffleLabel(mode) {
    return mode === 'home' ? 'Домашняя тасовка' : 'Равномерная тасовка';
}

function playerLabel({ name, isBot }) {
    return (isBot ? 'БОТ ' : '') + name;
}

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

// In Kozel the ten is stronger than the king.
const KOZEL_RANK_ORDER = { '6': 0, '7': 1, '8': 2, '9': 3, 'J': 4, 'Q': 5, 'K': 6, '10': 7, 'A': 8 };

// How long the menu shows why the player has come back to it.
const ERROR_DURATION = 8000;

const SEATS = {
    2: ['south', 'north'],
    3: ['south', 'west', 'east'],
    4: ['south', 'west', 'north', 'east'],
};

class OnlinePokerGame {
    constructor() {
        this.transport = new RoomTransport(this);
        this.motion = new TableMotion(this);
        this.sounds = new TableSounds();
        this.gameType = 'poker';
        this.roomId = null;
        this.playerIdx = null;
        this.gameState = null;
        this.myHand = [];

        // Several cards can go in one move of Kozel.
        this.kozelSelectedIdxs = [];
        // All the attacking cards except the joker must be of this suit.
        this.kozelSuitLock = null;
        this.handSelectionKey = null;
        this.selectedPokerCardId = null;

        this.availableRooms = [];
        const shuffle = document.getElementById('shuffleMode');
        if (shuffle) {
            shuffle.onchange = () => {
                document.getElementById('shuffleHelp').textContent = shuffle.value === 'home'
                    ? 'Мешаем пачками, переплетаем и снимаем колоду. Первую карту получает игрок после сдающего.'
                    : 'Перед каждой раздачей заново перемешиваем все 36 карт.';
            };
            shuffle.onchange();
        }
        const gameSelect = document.getElementById('gameTypeSelect');
        if (gameSelect) gameSelect.onchange = () => this.updateRoomsList(this.availableRooms);

        const buttons = {
            createRoomBtn: () => this.createRoom(),
            joinRoomBtn: () => this.joinRoom(),
            startBtn: () => this.startGame(),
            leaveRoomBtn: () => this.leaveRoom(),
            newGameBtn: () => location.reload(),
        };
        for (const [id, onClick] of Object.entries(buttons)) document.getElementById(id).onclick = onClick;

        const scores = document.getElementById('scoreDialog');
        document.getElementById('openScores').onclick = () => scores.showModal();
        this.makeClosable(scores, 'closeScores');
        this.makeClosable(document.getElementById('seatDialog'), 'closeSeats');
        this.menu = new TableMenu(this);
    }

    makeClosable(dialog, buttonId) {
        document.getElementById(buttonId).onclick = () => dialog.close();
        dialog.onclick = event => {
            if (event.target !== dialog) return;
            const bounds = dialog.getBoundingClientRect();
            if (event.clientX < bounds.left || event.clientX > bounds.right ||
                event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
        };
    }

    getSelectedGameType() {
        const select = document.getElementById('gameTypeSelect');
        return select?.value || 'poker';
    }

    updateLobby({ stats, rooms }) {
        document.getElementById('statPlayers').textContent = stats.totalPlayersConnected;
        document.getElementById('statRooms').textContent = stats.activeRooms;
        this.updateRoomsList(rooms);
        const status = document.getElementById('connectionStatus');
        if (!status.classList.contains('error')) this.updateStatus('Подключено', 'success');
    }

    updateSavedSeats(seats) {
        const list = document.getElementById('savedSeats');
        document.getElementById('savedSeatsPanel').hidden = !seats.length;
        list.replaceChildren();
        for (const seat of seats) {
            const item = this.textElement('div', '', 'room-item');
            const info = this.textElement('div', '', 'room-info');
            const type = seat.gameType === 'kozel' ? 'Козёл' : 'Покер';
            info.append(this.textElement('div', seat.playerName, 'seat-player'),
                this.textElement('div', type + ' · Комната ' + seat.roomId, 'room-details'));
            const resume = this.textElement('button', 'Продолжить', 'room-join-btn');
            resume.type = 'button';
            resume.setAttribute('aria-label', 'Продолжить игру за ' + seat.playerName + ' в комнате ' + seat.roomId);
            resume.onclick = () => this.transport.resumeSeat(seat);
            item.append(info, resume);
            list.appendChild(item);
        }
    }

    showSeats(seats, onChoose) {
        const dialog = document.getElementById('seatDialog');
        document.getElementById('freeSeats').replaceChildren(...seats.map(seat => {
            const item = this.textElement('div', '', 'room-item');
            const choose = this.textElement('button', 'Занять', 'room-join-btn');
            choose.type = 'button';
            choose.setAttribute('aria-label', 'Занять место: ' + playerLabel(seat));
            choose.onclick = () => {
                dialog.close();
                onChoose(seat.playerIdx);
            };
            item.append(this.playerName(seat), choose);
            return item;
        }));
        dialog.showModal();
    }

    showActionError(error) {
        if (error.includes('Недопустимый ход')) {
            alert('⚠️ ' + error + '\n\n📜 ПРАВИЛА РАСПИСНОГО ПОКЕРА:\n' +
                '1️⃣ Есть масть хода — ходи ею\n' +
                '2️⃣ Нет масти — бей козырем\n' +
                '3️⃣ Нет ничего — сбрасывай любую');
        } else {
            alert('⚠️ ' + error);
        }
    }

    getSortValue(card) {
        const rank = this.gameState.gameType === 'kozel' ? KOZEL_RANK_ORDER[card.rank] : card.value;
        const value = rank + SUITS_SORT_VALUE[card.suit];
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

    tags(...tags) {
        const group = this.textElement('span', '', 'tags');
        group.append(...tags.filter(Boolean));
        return group;
    }

    playerName(player) {
        return this.tags(player.isBot && this.textElement('span', 'БОТ', 'tag'), this.textElement('span', player.name, 'player-name'));
    }

    showRoundFinishedNotification({ roundNumber, totalRounds, playersScores, modeKey, isLast }, transitionAt) {
        const notification = document.createElement('div');
        notification.className = 'round-finished-notification';
        notification.id = 'roundFinishedNotification';

        const scores = document.createElement('div');
        scores.className = 'scores-container';
        playersScores.forEach((player, idx) => {
            const success = player.tricks === player.bid;
            const row = document.createElement('div');
            let result = `${player.tricks} / ${player.bid} ${success ? '✓' : '✕'}`;
            row.className = 'player-score';
            if (modeKey === 'KHAPKI') {
                result = `Взяток: ${player.tricks} · +${player.points}`;
            } else {
                row.classList.add(success ? 'success' : 'fail');
            }
            row.append(
                this.playerName(this.gameState.players[idx]),
                this.textElement('span', result, 'player-result tag' + (modeKey === 'KHAPKI' ? '' : success ? ' tag-ok' : ' tag-bad'))
            );
            scores.appendChild(row);
        });

        const timer = document.createElement('span');
        timer.id = 'countdownTimer';
        const countdown = document.createElement('div');
        countdown.className = 'countdown';
        countdown.append(isLast ? 'Итоги партии через ' : 'Следующий раунд через ', timer, ' сек...');
        notification.append(
            this.textElement('div', 'Раунд завершен', 'round-title'),
            this.textElement('div', `${roundNumber} из ${totalRounds}`, 'round-number'),
            scores, countdown
        );
        document.body.appendChild(notification);

        const tick = () => {
            const remaining = transitionAt - Date.now();
            if (remaining <= 0) {
                notification.remove();
                return;
            }
            timer.textContent = Math.ceil(remaining / 1000);
            this.roundTimer = setTimeout(tick, remaining % 1000 || 1000);
        };
        tick();
    }

    clearRoundNotification() {
        clearTimeout(this.roundTimer);
        document.getElementById('roundFinishedNotification')?.remove();
    }

    // Counts down the turn of the current player when the room has a limit.
    updateTurnTimer() {
        clearTimeout(this.turnTimer);
        const timer = document.getElementById('turnTimer');
        timer.textContent = '';
        const state = this.gameState;
        if (!state?.turnLimit || !state.transitionAt || state.trickCompleted) return;
        if (state.gameState !== 'roundEnd' && state.players[this.getCurrentPlayerIdx()]?.isBot) return;
        const tick = () => {
            const remaining = Math.max(0, state.transitionAt - Date.now());
            timer.textContent = `${Math.ceil(remaining / 1000)} сек`;
            if (remaining) this.turnTimer = setTimeout(tick, remaining % 1000 || 1000);
        };
        tick();
    }

    canSend() {
        const { session, recovering } = this.transport;
        return Boolean(session && !session.pending && !recovering && this.gameState);
    }

    canAct() {
        return this.canSend() && !this.gameState.gamePaused;
    }

    canPlay() {
        return this.canAct() && this.gameState?.gameState === 'playing'
            && !this.gameState.waitingForJokerChoice && !this.gameState.trickCompleted;
    }

    updateRoomAvailability() {
        let message = '';
        let absence = null;
        let resumable = false;
        const { session, recovering, waiting, seatRequests } = this.transport;
        if (session && recovering) {
            message = 'Восстанавливаем соединение с комнатой…';
        } else if (waiting) {
            message = 'Ждём, пока вас пустят за стол…';
        } else if (this.gameState?.gamePaused) {
            absence = this.gameState.absence;
            message = absence ? `Игра на паузе. Ждём возвращения игрока ${this.gameState.players[absence.playerIdx].name}.` : 'Игра на паузе.';
            resumable = !absence;
        }
        const notice = document.getElementById('roomConnectionNotice');
        notice.textContent = message;
        const addButton = (text, onClick) => {
            const button = this.textElement('button', text, 'room-join-btn');
            button.type = 'button';
            button.onclick = onClick;
            notice.append(button);
            return button;
        };
        // One request at a time. The game goes on while it waits for an answer.
        const request = this.gameState && !recovering && seatRequests[0];
        const seat = request && this.gameState.players[request.playerIdx];
        notice.hidden = !message && !seat;
        if (message) {
            if (absence?.canDecide) {
                const { playerIdx, canRemove } = absence;
                const decide = choice => this.transport.command('absent', { playerIdx, choice });
                addButton('Заменить ботом', () => decide('bot')).disabled = !this.canSend();
                if (canRemove) addButton('Играть без игрока', () => decide('remove')).disabled = !this.canSend();
            }
            if (resumable) addButton('Продолжить', () => this.transport.command('unpause')).disabled = !this.canSend();
            addButton('В меню', () => this.transport.returnToMenu('', true));
        }
        if (seat) {
            notice.append(this.textElement('span', `${request.playerName} просит место: ${playerLabel(seat)}`, 'seat-request'));
            const answer = allow => {
                for (const button of buttons) button.disabled = true;
                this.transport.answerSeatRequest(request.id, allow);
            };
            const buttons = [addButton('Пустить', () => answer(true)), addButton('Не пускать', () => answer(false))];
        }
        const blocked = Boolean(message || session?.pending);
        document.getElementById('menuScreen').inert = blocked;
        document.getElementById('waitingScreen').inert = blocked;
        document.getElementById('gameScreen').inert = blocked;
        const joker = document.getElementById('jokerChoiceModal');
        if (joker) joker.inert = blocked;
        if (message) {
            this.closeTableDialogs();
            joker?.remove();
        }
    }

    applyRoomState(state) {
        this.sounds.follow(this.gameState, state);
        this.gameState = state;
        this.gameType = state.gameType;
        this.roomId = state.roomId;
        this.playerIdx = state.playerIdx;
        this.myHand = this.prepareCards(state.hand);
        document.getElementById('displayRoomId').textContent = state.roomId;
        this.updateRoomAvailability();
        this.clearRoundNotification();
        this.updateTurnTimer();

        if (state.gameState === 'waiting') {
            document.getElementById('roomShuffle').textContent = shuffleLabel(state.shuffleMode)
                + (state.turnLimit ? ` · Лимит на ход ${state.turnLimit} сек` : '');
            this.showScreen('waitingScreen');
            this.updatePlayersList();
            this.motion.shown = state;
        } else if (state.gameState === 'finished') {
            document.getElementById('jokerChoiceModal')?.remove();
            // The deciding trick of Kozel stays on the table for a moment, like any other trick.
            if (state.gameType === 'kozel' && document.getElementById('gameScreen').classList.contains('active')) this.updateGameDisplay();
            else this.showResults();
        } else {
            this.showScreen('gameScreen');
            this.updateGameDisplay();
            if (state.roundFinished && state.transitionAt && !state.gamePaused) {
                this.showRoundFinishedNotification(state.roundFinished, state.transitionAt);
            }
            const modal = document.getElementById('jokerChoiceModal');
            if (state.waitingForJokerChoice && state.pendingJoker && !state.gamePaused) {
                if (!modal) {
                    const { card, isFirstCard } = state.pendingJoker;
                    this.showJokerChoiceModal(card, state.currentTrick + 1, isFirstCard);
                }
            } else {
                modal?.remove();
            }
        }
    }

    resetRoom(reason) {
        this.roomId = null;
        this.playerIdx = null;
        this.gameState = null;
        this.myHand = [];
        this.handSelectionKey = null;
        this.selectedPokerCardId = null;
        this._kozelPausedTrickKey = null;
        this.kozelSelectedIdxs = [];
        this.kozelSuitLock = null;
        document.getElementById('jokerChoiceModal')?.remove();
        document.getElementById('playerHand').replaceChildren();
        document.getElementById('controlArea').replaceChildren();
        document.getElementById('bidArea').replaceChildren();
        this.clearRoundNotification();
        this.motion.shown = null;
        this.updateTurnTimer();
        this.updateRoomAvailability();
        this.showScreen('menuScreen');
        this.updateStatus(reason, reason ? 'error' : 'success');
    }

    createRoom(testMode = false) {
        const playerName = document.getElementById('playerName').value.trim();
        if (!playerName) { alert('Введите ваше имя!'); return; }
        const gameType = this.getSelectedGameType();
        const shuffleMode = document.getElementById('shuffleMode').value || 'uniform';
        const limit = document.getElementById('turnLimit');
        if (!limit.reportValidity()) return;
        const turnLimit = limit.value ? Number(limit.value) : null;
        this.transport.enter({}, {
            playerName, maxPlayers: gameType === 'kozel' ? 2 : 4, testMode, gameType, shuffleMode, turnLimit,
        });
    }

    joinRoom(publicId) {
        const playerName = document.getElementById('playerName');
        if (!playerName.value.trim()) {
            alert('Введите ваше имя!');
            playerName.focus();
            return;
        }
        const roomId = document.getElementById('roomIdInput').value.trim().toUpperCase();
        if (!publicId && !/^[A-Z0-9]{6}$/.test(roomId)) { alert('Введите шестизначный код комнаты!'); return; }
        this.transport.enter(publicId ? { publicId } : { roomId }, { playerName: playerName.value.trim() });
    }

    leaveRoom() {
        if (this.gameState?.gameState === 'waiting') this.transport.command('leave');
    }

    startGame() {
        if (this.playerIdx === 0 && this.gameState?.gameState === 'waiting') this.transport.command('start');
    }

    makeBid(bid) {
        if (this.gameState?.gameState !== 'bidding' || this.getCurrentPlayerIdx() !== this.playerIdx) return;
        this.transport.command('bid', { bid });
    }

    playCard(cardIdx, action = null) {
        if (!this.canPlay() || this.getCurrentPlayerIdx() !== this.playerIdx) return;

        const isKozel = this.gameState?.gameType === 'kozel';
        const cardIdxs = Array.isArray(cardIdx) ? cardIdx : [cardIdx];

        this.transport.command('play', { cardIdx: isKozel ? cardIdxs : cardIdxs[0], action });
    }

    closeTableDialogs() {
        this.menu.close();
        for (const id of ['scoreDialog', 'quitDialog', 'rulesDialog']) {
            const dialog = document.getElementById(id);
            if (dialog.open) dialog.close();
        }
    }

    showScreen(screenId) {
        if (screenId !== 'gameScreen') this.closeTableDialogs();
        if (document.getElementById(screenId).classList.contains('active')) return;
        document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
        document.getElementById(screenId).classList.add('active');
    }

    updateStatus(message, type) {
        clearTimeout(this.statusTimer);
        const status = document.getElementById('connectionStatus');
        status.textContent = message;
        status.className = 'status ' + type;
        if (type === 'error') this.statusTimer = setTimeout(() => this.updateStatus('Подключено', 'success'), ERROR_DURATION);
    }

    updatePlayersList() {
        if (!this.gameState) return;
        const list = document.getElementById('playersList');
        list.replaceChildren(this.textElement('h2', 'Игроки'));
        const known = this.motion.shown?.players.length;
        const isHost = this.playerIdx === 0;
        const addButton = (parent, text, onClick) => {
            const button = this.textElement('button', text, 'room-join-btn');
            button.type = 'button';
            button.onclick = onClick;
            parent.append(button);
            return button;
        };
        this.gameState.players.forEach((player, idx) => {
            const div = document.createElement('div');
            div.className = 'player-waiting' + (player.isConnected ? '' : ' is-away') + (idx >= known ? ' is-new' : '');
            const name = this.playerName(player);
            if (idx === this.playerIdx) name.append(this.textElement('span', 'Вы', 'tag tag-accent'));
            if (player.isDealer) name.append(this.textElement('span', 'Сдающий', 'tag'));
            div.append(name);
            if (isHost && player.isBot) {
                addButton(div, 'Убрать', () => this.transport.command('removeBot', { playerIdx: idx }))
                    .setAttribute('aria-label', 'Убрать бота ' + player.name);
            }
            list.appendChild(div);
        });
        // The place of an absent guest can be given to a bot.
        if (isHost && this.gameState.players.filter(player => player.isConnected).length < this.gameState.maxPlayers) {
            const row = this.textElement('div', '', 'add-bot');
            addButton(row, 'Добавить бота', () => this.transport.command('addBot'));
            list.appendChild(row);
        }

        this.updateRoomSettings();

        const startBtn = document.getElementById('startBtn');
        if (this.playerIdx === 0 && this.gameState.players.filter(player => player.isConnected).length >= 2) {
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
            // The same boxes are updated, so the keyboard focus stays in place.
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

                // At least one mode must stay.
                if (modeKeys.length === 0) {
                    inputs.forEach(cb => { cb.checked = this.gameState.selectedModeKeys.includes(cb.dataset.modeKey); });
                    return;
                }

                this.transport.command('settings', { modeKeys });
            });
            container.dataset.bound = '1';
        }
    }

    updateGameDisplay() {
        if (!this.gameState) return;
        this.motion.redraw(() => {
            this.updateHeaders();
            this.updateScoreboards();
            this.updatePlayersArea();
            this.updateCardsOnTable();
            this.updateControlArea();
        });
    }

    usesBids() {
        const { gameType, modeKey } = this.gameState;
        return gameType === 'poker' && modeKey !== 'KHAPKI' && modeKey !== 'MISER';
    }

    isHandHidden() {
        return this.gameState.modeKey === 'BLIND' && !this.gameState.players[this.playerIdx]?.hasBid;
    }

    updateHeaders() {
        const state = this.gameState;
        const kozel = state.gameType === 'kozel';
        const online = state.players.filter(player => player.isConnected !== false && !player.isBot).length;
        const current = this.getCurrentPlayerIdx();
        const myTurn = current === this.playerIdx;
        const name = state.players[current] ? playerLabel(state.players[current]) : 'Соперник';
        const title = kozel ? 'Козёл' : state.mode?.split(' ').slice(1).join(' ') || state.mode;
        document.getElementById('gameBrand').textContent = kozel ? 'Козёл' : 'Расписной покер';
        for (const id of ['gameRoomCode', 'dialogRoomCode', 'menuRoomCode']) document.getElementById(id).textContent = state.roomId;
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
        else if (state.gameState === 'roundEnd' || state.gameState === 'finished') status = 'Итоги кона';
        else if (state.trickCompleted) status = state.trickLeader === this.playerIdx ? 'Ваша взятка' : `Взятка · ${playerLabel(state.players[state.trickLeader])}`;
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
        const current = state.gamePaused || state.trickCompleted || ['roundEnd', 'finished'].includes(state.gameState) ? null : this.getCurrentPlayerIdx();

        state.players.forEach((player, idx) => {
            const own = idx === this.playerIdx;
            const seat = document.createElement('div');
            seat.className = own ? 'your-seat' : 'seat ' + this.seatPosition(idx);
            seat.dataset.player = String(idx);
            if (idx === current) seat.classList.add('current');
            seat.title = playerLabel(player) + (player.isDealer ? ' · Сдающий' : '');
            if (own) {
                seat.append(this.textElement('i', '', 'dot'), 'Вы');
            } else {
                const art = this.textElement('div', '', 'seat-art');
                art.appendChild(this.textElement('span', Array.from(player.name)[0]?.toUpperCase() || '', 'avatar'));
                if (player.isBot) art.appendChild(this.textElement('span', 'БОТ', 'tag'));
                const name = this.textElement('b', player.name, 'seat-name');
                name.title = playerLabel(player);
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
                name.title = playerLabel(player);
                name.append(this.textElement('i', '', 'name-dot ' + this.seatPosition(idx)), own ? 'Вы' : player.name);
                if (player.isBot) name.append(this.textElement('span', 'БОТ', 'tag'));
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
        const indices = this.myHand.map((_, index) => index);
        // The hand is sorted on the screen. A card's id is its position on the server.
        if (this.gameState.gameType !== 'kozel') return indices.filter(index => this.gameState.validCards.includes(this.myHand[index].id));
        const completedTrick = this.kozelCompletedTrickKey();
        if (completedTrick && (this._kozelPausedTrickKey !== completedTrick || !this._kozelPauseExpired)) return [];

        const attackCount = (this.gameState.cardsOnTable || []).filter(entry => !entry.trickComplete).length;
        return indices.filter(index => {
            const { id } = this.myHand[index];
            if (this.kozelSelectedIdxs.includes(id)) return true;
            // Any cards may answer an attack: those that do not beat it are discarded.
            if (attackCount) return this.kozelSelectedIdxs.length < attackCount;
            return this.isKozelMove([...this.kozelSelectedIdxs, id]);
        });
    }

    updatePlayerHand() {
        this.motion.redraw(() => this.renderPlayerHand());
    }

    renderPlayerHand() {
        const hand = document.getElementById('playerHand');
        const focusedId = document.activeElement?.dataset?.cardId;
        this.syncHandSelection();
        const hidden = this.isHandHidden();
        const visibleCards = hidden ? [] : this.myHand;
        hand.style.setProperty('--hand-size', String(visibleCards.length));
        hand.classList.toggle('hand-long', visibleCards.length > 6);
        hand.classList.toggle('hand-full', visibleCards.length > 9);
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
        button.dataset.card = card.rank + card.suit;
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
            this.motion.makeDraggable(button, {
                group: () => this.draggedCardIds(card).map(id => document.querySelector(`#playerHand [data-card-id="${id}"]`)),
                drop: () => state === this.gameState && this.dropCard(card),
            });
        }
        return button;
    }

    // In Kozel the chosen cards move together with the one under the pointer.
    draggedCardIds(card) {
        return this.gameState.gameType === 'kozel' ? [...new Set([...this.kozelSelectedIdxs, card.id])] : [card.id];
    }

    // Returns false when the card has to go back to the hand.
    dropCard(card) {
        if (!this.canPlay() || !this.legalHandIndices().some(index => this.myHand[index].id === card.id)) return false;
        if (this.gameState.gameType !== 'kozel') {
            this.playCard(card.id);
            return true;
        }
        this.kozelSelectedIdxs = this.draggedCardIds(card);
        const attackCount = (this.gameState.cardsOnTable || []).filter(entry => !entry.trickComplete).length;
        if (!attackCount) {
            this.submitKozelAttack();
        } else if (this.kozelSelectedIdxs.length === attackCount) {
            this.submitKozelDefense(this.isKozelMove(this.kozelSelectedIdxs) ? 'beat' : 'discard');
        } else {
            // Not enough cards to answer yet. The card stays chosen.
            this.updatePlayerHand();
            this.updateControlArea();
        }
        return true;
    }

    // The server lists every set of cards that may attack or beat the attack.
    isKozelMove(ids) {
        return this.gameState.moves.some(move => move.length === ids.length && ids.every(id => move.includes(id)));
    }

    resetKozelSelection() {
        this.kozelSelectedIdxs = [];
        this.kozelSuitLock = null;
        this.updatePlayersArea();
        this.updateControlArea();
    }

    submitKozelCombo(comboType) {
        if (!this.canPlay() || this.gameState.gameType !== 'kozel') return;
        this.transport.command('combo', { comboType });
    }

    submitKozelAttack() {
        if (!this.canPlay()) return;
        if (!Array.isArray(this.kozelSelectedIdxs) || this.kozelSelectedIdxs.length === 0) return;

        this.playCard([...this.kozelSelectedIdxs], 'attack');
    }

    submitKozelDefense(action = 'discard') {
        if (!this.canPlay()) return;

        const attackCount = (this.gameState.cardsOnTable || []).filter(e => !e.trickComplete).length;
        if (!Array.isArray(this.kozelSelectedIdxs) || this.kozelSelectedIdxs.length !== attackCount) return;

        this.playCard([...this.kozelSelectedIdxs], action);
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
            piles.append(this.textElement('div', 'Взятку взял ' + playerLabel(this.gameState.players[this.gameState.lastTrickWinner.idx]), 'kozel-trick-winner'));
        }
        area.append(piles);
    }

    createCardElement({ playerIdx, card }, order, group = '') {
        const player = this.gameState.players[playerIdx];
        const node = document.createElement('div');
        node.dataset.card = card.rank + card.suit;
        node.dataset.player = String(playerIdx);
        const details = [playerLabel(player), playingCardName(card), group, 'Порядок ' + (order + 1)];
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
        addRow('Игрок', this.gameState.players.map(playerLabel));
        addRow('Очки', round.roundPoints);
        addRow('Штраф', round.penalties.map(n => n > 0 ? '+' + n : '0'));
        addRow('Всего', round.totalPenalties.map(n => n + ' / 12'));
        if (round.isEggs) summary.appendChild(this.textElement('p', 'Яйца · штраф следующего кона ×2'));
        return summary;
    }

    updateControlArea() {
        if (!this.gameState) return;
        const area = document.getElementById('controlArea');
        const bids = document.getElementById('bidArea');
        area.replaceChildren();
        bids.replaceChildren();
        document.getElementById('table').classList.toggle('is-bidding', this.gameState.gameState === 'bidding');
        if (this.gameState.gameType === 'kozel') {
            const currentPlayerIdx = this.getCurrentPlayerIdx();
            const isMyTurn = currentPlayerIdx === this.playerIdx;
            const activeCards = (this.gameState.cardsOnTable || []).filter(e => !e.trickComplete);
            const attackCount = activeCards.length;
            const trickJustComplete = attackCount === 0 && (this.gameState.cardsOnTable || []).some(e => e.trickComplete);
            const phase = attackCount === 0 ? 'attack' : 'defense';
            this.syncHandSelection();

            // The finished trick stays in view for 2 seconds before the next move.
            if (trickJustComplete) {
                const trickKey = this.kozelCompletedTrickKey();

                if (this._kozelPausedTrickKey !== trickKey) {
                    // The table is drawn several times during this time, but the timer starts once.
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
                    msg.textContent = winner ? 'Взятку забирает ' + playerLabel(this.gameState.players[winner.idx]) : 'Взятка завершена';
                    area.appendChild(msg);
                    return;
                }
            } else {
                this._kozelPausedTrickKey = null;
                this._kozelPauseExpired = false;
            }

            if (this.gameState.gameState === 'finished') {
                this.showResults();
                return;
            }

            const extra = this.textElement('div', '', 'move-extra');
            const button = (text, onClick, secondary = false, disabled = false) => {
                const btn = this.textElement('button', text, 'btn ' + (secondary ? 'btn-secondary' : 'btn-primary'));
                btn.type = 'button';
                btn.onclick = onClick;
                btn.disabled = disabled;
                (secondary ? extra : area).append(btn);
            };
            if (this.gameState.gameState === 'roundEnd' && this.gameState.roundSummary) {
                area.appendChild(this.createKozelRoundSummary(this.gameState.roundSummary));
                const { isReady } = this.gameState;
                button(isReady ? 'Ждём соперника' : 'Следующий кон', () => {
                    if (!this.canAct() || this.gameState?.gameState !== 'roundEnd') return;
                    this.transport.command('continue');
                }, false, isReady);
                return;
            }

            const selected = this.kozelSelectedIdxs.length;
            if (isMyTurn && phase === 'attack') {
                const hint = this.kozelSuitLock ? 'Масть атаки ' + this.kozelSuitLock : 'Выберите карты одной масти';
                area.appendChild(this.textElement('span', hint, 'move-hint'));
                button(selected ? `Ходить · ${countLabel(selected, 'карта', 'карты', 'карт')}` : 'Ходить', () => this.submitKozelAttack(), false, !selected);
            } else if (isMyTurn && selected === attackCount) {
                const canBeat = this.isKozelMove(this.kozelSelectedIdxs);
                if (canBeat) button('Отбить', () => this.submitKozelDefense('beat'));
                button('Скинуть', () => this.submitKozelDefense('discard'), canBeat);
            } else if (isMyTurn) {
                area.appendChild(this.textElement('span', `Выберите для защиты · ${selected} / ${attackCount}`, 'move-hint'));
            }
            if (isMyTurn && selected) button('Очистить выбор', () => this.resetKozelSelection(), true);
            const { combos } = this.gameState;
            if (combos.includes('hammer')) button('Молотка', () => this.submitKozelCombo('hammer'), true);
            if (combos.includes('moscow')) button('Москва', () => this.submitKozelCombo('moscow'), true);
            if (extra.firstChild) area.append(extra);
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
            if (myTurn) this.showBids(bids);
        } else if (myTurn && state.gameState === 'playing') {
            this.showPlayHints(area);
        }
    }

    showBids(area) {
        const state = this.gameState;
        const forbidden = state.forbiddenBid;
        area.append(this.textElement('div', 'Сколько взяток возьмёте?', 'bid-title'));
        if (forbidden !== null) {
            area.append(this.textElement('div', `Сдающему нельзя заказать ${forbidden}`, 'move-hint'));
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
        area.append(options);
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
            else if (trump) hint = 'Ходите козырем — ' + SUIT_NAMES[state.trumpSuit].toLowerCase();
            else hint = 'Можно сбросить любую карту';
        } else if (state.modeKey === 'MISER') {
            hint = 'Мизер · Старайтесь не брать взятки';
        } else if (state.modeKey === 'KHAPKI') {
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
        if (this.gameState.roundSummary) leaderboard.prepend(this.createKozelRoundSummary(this.gameState.roundSummary));
        const points = player => isKozel ? -player.penalties : player.score;
        const sortedPlayers = [...this.gameState.players].sort((a, b) => points(b) - points(a));
        sortedPlayers.forEach(player => {
            // Equal points share a place.
            const place = sortedPlayers.findIndex(other => points(other) === points(player)) + 1;
            const div = document.createElement('div');
            div.className = 'leaderboard-item';
            if (place === 1) div.classList.add('winner');
            const scoreText = isKozel
                ? `${player.penalties ?? 0} штрафных`
                : `${player.score} очков`;
            const score = this.textElement('strong', scoreText);
            div.append(this.textElement('span', place + '.'), this.playerName(player), score);
            leaderboard.appendChild(div);
        });
        this.showScreen('resultsScreen');
    }

    showJokerChoiceModal(card, trickNumber, isFirstCard = false) {
        const modal = document.createElement('dialog');
        modal.className = 'joker-choice-modal';
        modal.id = 'jokerChoiceModal';
        modal.setAttribute('aria-labelledby', 'jokerChoiceTitle');
        // The game is waiting for this choice before it can accept the next play.
        // The browser still closes a dialog on the second Escape, so it has to open again.
        modal.oncancel = event => event.preventDefault();
        modal.onclose = () => { if (modal.isConnected) modal.showModal(); };
        const title = this.textElement('h2', 'Ход джокером', 'joker-title');
        title.id = 'jokerChoiceTitle';
        modal.append(this.textElement('span', card.rank + card.suit, 'joker-card'), title,
            this.textElement('div', 'Взятка ' + trickNumber, 'joker-question'));

        let suit = null;
        const powers = document.createElement('div');
        powers.className = 'joker-options';
        if (isFirstCard) {
            const suits = document.createElement('div');
            suits.className = 'joker-suits';
            for (const symbol of SUITS) {
                const button = this.textElement('button', symbol, 'joker-suit-btn');
                button.type = 'button';
                button.dataset.suit = symbol;
                button.setAttribute('aria-label', SUIT_NAMES[symbol]);
                button.setAttribute('aria-pressed', 'false');
                button.onclick = () => {
                    for (const other of suits.children) {
                        const chosen = other === button;
                        other.classList.toggle('selected', chosen);
                        other.setAttribute('aria-pressed', String(chosen));
                    }
                    suit = symbol;
                    for (const power of powers.children) power.disabled = false;
                };
                suits.appendChild(button);
            }
            modal.append(this.textElement('div', 'Закажите масть', 'joker-suit-title joker-suit-selection'), suits,
                this.textElement('div', 'Какую карту этой масти должны положить?', 'joker-cardtype-title joker-cardtype-selection'));
            powers.classList.add('joker-cardtype-options');
        }
        for (const [value, label, description] of [
            ['high', isFirstCard ? 'Старшую' : 'Старший джокер', 'Берёт взятку'],
            ['low', isFirstCard ? 'Младшую' : 'Младший джокер', isFirstCard ? 'Берёт, если никто не сыграет в масть или козырем' : 'Уступает взятку'],
        ]) {
            const button = this.textElement('button', label, 'joker-btn');
            button.type = 'button';
            button.id = value === 'high' ? 'jokerHigh' : 'jokerLow';
            button.disabled = isFirstCard;
            button.appendChild(this.textElement('span', description, 'joker-desc'));
            button.onclick = () => this.sendJokerChoice(value, suit);
            powers.appendChild(button);
        }
        modal.appendChild(powers);
        document.body.appendChild(modal);
        modal.showModal();
    }

    sendJokerChoice(choice, suit = null) {
        if (!this.gameState?.waitingForJokerChoice || !this.gameState.pendingJoker) return;
        this.transport.command('joker', { choice, suit });
    }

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
            details.appendChild(this.textElement('span', room.playerCount + '/' + room.maxPlayers, 'tag' + (room.hasSpace ? ' tag-ok' : '')));
            if (room.testMode) details.appendChild(this.textElement('span', 'Тест', 'tag'));
            details.appendChild(this.textElement('span', shuffleLabel(room.shuffleMode), 'room-shuffle'));
            const info = document.createElement('div');
            info.className = 'room-info';
            info.append(this.textElement('div', room.hostName, 'seat-player'), details);
            const join = this.textElement('button', room.hasSpace ? 'Войти' : 'Мест нет', 'room-join-btn');
            join.type = 'button';
            join.disabled = !room.hasSpace;
            join.onclick = () => this.joinRoom(room.publicId);
            item.append(info, join);
            container.appendChild(item);
        }
    }
}

const game = new OnlinePokerGame();
document.addEventListener('DOMContentLoaded', () => game.transport.start());
