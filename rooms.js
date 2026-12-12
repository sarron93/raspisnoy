const { randomBytes } = require('node:crypto');
const verifiedTelegramName = require('./telegram-auth');
const PokerGame = require('./games/poker/PokerGame');
const KozelGame = require('./games/kozel/KozelGame');

const RECONNECT_TIMEOUT = 60_000;

class GameRoom {
    constructor(game, io, clock) {
        this.game = game;
        this.io = io;
        this.clock = clock;
        this.createdAt = Date.now();
        this.disconnectTimers = new Map();
        this.transition = null;
    }

    get paused() {
        return this.disconnectTimers.size > 0;
    }

    stateFor(playerIdx) {
        const game = this.game;
        const state = game.getGameStateWithHand(playerIdx);
        state.playerIdx = playerIdx;
        state.gamePaused = this.paused;
        state.players.forEach((entry, idx) => {
            entry.isConnected = game.players[idx].isConnected;
        });
        if (game.pendingJoker?.playerIdx === playerIdx) {
            state.pendingJoker = { card: game.pendingJoker.card.toJSON(), isFirstCard: game.pendingJoker.isFirstCard };
        }
        return state;
    }

    notifyPlayers(event = 'gameState', exceptIdx = -1) {
        this.game.players.forEach((player, idx) => {
            if (player.isConnected && idx !== exceptIdx) this.io.to(player.socketId).emit(event, this.stateFor(idx));
        });
    }

    notifyRoom(event, data) {
        this.io.to(this.game.roomId).emit(event, data);
    }

    publish(event) {
        this.notifyRoom(event, this.game.getGameState());
        this.notifyPlayers();
        this.announceFinish();
    }

    announceFinish() {
        if (this.game.gameState === 'finished') {
            this.notifyRoom('gameFinished', this.game.getGameState());
        }
    }

    onCardPlayed(result, playerIdx) {
        const game = this.game;
        this.publish('cardPlayed');
        if (game.gameType !== 'poker') return;
        if (result.waitingForJokerChoice) {
            const joker = game.pendingJoker;
            this.notifyRoom('jokerPlayed', {
                playerIdx, playerName: game.players[playerIdx].name, card: joker.card.toJSON(),
                trickNumber: game.currentTrick + 1, isFirstCard: joker.isFirstCard,
            });
        } else if (result.roundEnded) {
            this.notifyRoom('roundFinished', {
                roundNumber: game.modeRoundCount + 1, totalRounds: game.actualRounds,
                modeKey: game.selectedModeKeys[game.currentModeIdx],
                playersScores: game.players.map(player => ({
                    name: player.name, tricks: player.tricks, bid: player.bid, points: game.roundPointsFor(player),
                })),
            });
            this.scheduleTransition(5000, () => game.endRound());
        } else if (result.trickEnded) {
            this.scheduleTransition(3000, () => game.clearTrick());
        }
    }

    scheduleTransition(delay, action) {
        const timer = this.clock.setTimeout(() => {
            this.transition.ready = true;
            if (this.advanceIfReady()) {
                this.notifyPlayers();
                this.announceFinish();
            }
        }, delay);
        this.transition = { timer, action, ready: false };
    }

    advanceIfReady() {
        if (this.paused || !this.transition?.ready) return false;
        const { action } = this.transition;
        this.transition = null;
        action();
        return true;
    }

    cancelTimers() {
        for (const timer of this.disconnectTimers.values()) this.clock.clearTimeout(timer);
        this.disconnectTimers.clear();
        if (this.transition) this.clock.clearTimeout(this.transition.timer);
        this.transition = null;
    }
}

function registerRooms(io, clock = globalThis, botToken = process.env.TELEGRAM_BOT_TOKEN) {
    const rooms = new Map();
    let totalRoomsCreated = 0;

    function stats() {
        let totalPlayersConnected = 0;
        let playersInGames = 0;
        for (const { game } of rooms.values()) {
            const connected = game.players.filter(p => p.isConnected).length;
            totalPlayersConnected += connected;
            if (game.gameState !== 'waiting' && game.gameState !== 'finished') playersInGames += connected;
        }
        return { totalRoomsCreated, activeRooms: rooms.size, totalPlayersConnected, playersInGames };
    }

    function availableRooms() {
        return Array.from(rooms.values()).filter(({ game }) => game.gameState === 'waiting').map(({ game, createdAt }) => ({
            roomId: game.roomId, maxPlayers: game.maxPlayers, playerCount: game.players.length,
            hasSpace: game.players.length < game.maxPlayers, gameType: game.gameType,
            creatorName: game.players[0].name.charAt(0).toUpperCase() + '***', testMode: !!game.testMode, createdAt,
        })).sort((a, b) => b.playerCount - a.playerCount);
    }

    function updateLobby() {
        io.emit('serverStats', stats());
        io.emit('availableRooms', availableRooms());
    }

    function closeRoom(room, reason) {
        const id = room.game.roomId;
        if (rooms.get(id) !== room) return;
        room.cancelTimers();
        rooms.delete(id);
        room.notifyRoom('roomClosed', { reason });
        io.in(id).socketsLeave(id);
        updateLobby();
    }

    io.on('connection', socket => {
        const initData = socket.handshake?.auth?.initData;
        const verifyLaunch = botToken && initData !== undefined;
        const telegramName = verifyLaunch ? verifiedTelegramName(initData, botToken) : null;
        if (telegramName) socket.emit('telegramName', telegramName);

        let membership;
        function currentRoom() {
            if (!membership || membership.player.socketId !== socket.id) return;
            const room = membership.room;
            if (rooms.get(room.game.roomId) === room) return room;
        }

        function bindSeat(room, playerIdx, event) {
            const player = room.game.players[playerIdx];
            membership = { room, player };
            player.socketId = socket.id;
            player.isConnected = true;
            socket.join(room.game.roomId);
            socket.emit(event, {
                roomId: room.game.roomId, playerIdx, resumeToken: player.resumeToken,
                testMode: !!room.game.testMode, state: room.stateFor(playerIdx),
            });
        }

        function join(data, create) {
            if (currentRoom()) return socket.emit('error', 'Вы уже за столом');
            if (verifyLaunch && !telegramName) return socket.emit('error', 'Не удалось подтвердить данные Telegram. Откройте игру заново.');
            const name = telegramName ?? (typeof data?.playerName === 'string' ? data.playerName.trim() : '');
            if (!data || !name || name.length > 20) return socket.emit('error', 'Введите имя длиной от 1 до 20 символов');
            const type = data.gameType ?? 'poker';
            if (!['poker', 'kozel'].includes(type)) return socket.emit('error', 'Неизвестная игра');
            let room;
            if (create) {
                let id;
                do { id = randomBytes(3).toString('hex').toUpperCase(); } while (rooms.has(id));
                const limit = data.maxPlayers ?? 4;
                if (type === 'poker' && (!Number.isInteger(limit) || limit < 2 || limit > 4)) {
                    return socket.emit('error', 'В покере от 2 до 4 игроков');
                }
                const game = type === 'kozel' ? new KozelGame(id) : new PokerGame(id, limit);
                game.testMode = type === 'poker' && data.testMode === true;
                room = new GameRoom(game, io, clock);
            } else {
                room = rooms.get(data.roomId);
                if (!room) return socket.emit('error', 'Комната не найдена');
                if (room.game.gameType !== type) return socket.emit('error', 'Эта комната создана для другой игры');
                if (room.game.gameState !== 'waiting') return socket.emit('error', 'Игра уже началась');
            }
            const game = room.game;
            const result = game.addPlayer(socket.id, name);
            if (!result.success) return socket.emit('error', result.error);
            // The token identifies this seat for its whole lifetime and is sent only to its owner.
            game.players[result.playerIdx].resumeToken = randomBytes(32).toString('hex');
            if (create) {
                rooms.set(game.roomId, room);
                totalRoomsCreated++;
            }
            bindSeat(room, result.playerIdx, create ? 'roomCreated' : 'roomJoined');
            if (!create) room.notifyPlayers('playerJoined', result.playerIdx);
            updateLobby();
        }

        socket.on('createRoom', data => join(data, true));
        socket.on('joinRoom', data => join(data, false));
        socket.on('resumeRoom', data => {
            const room = rooms.get(data?.roomId);
            const playerIdx = room?.game.players.findIndex(p => p.resumeToken === data.resumeToken);
            if (!room || playerIdx < 0 || (currentRoom() && membership.player !== room.game.players[playerIdx])) {
                return socket.emit('resumeFailed', { reason: 'Место за столом больше недоступно' });
            }
            const player = room.game.players[playerIdx];
            if (player.isConnected && player.socketId !== socket.id) {
                io.in(player.socketId).socketsLeave(room.game.roomId);
                io.to(player.socketId).emit('roomClosed', { reason: 'Игра продолжена в другом соединении' });
            }
            clock.clearTimeout(room.disconnectTimers.get(player));
            room.disconnectTimers.delete(player);
            const advanced = room.advanceIfReady();
            bindSeat(room, playerIdx, 'roomResumed');
            room.notifyPlayers(room.game.gameState === 'waiting' ? 'roomUpdated' : 'gameState', playerIdx);
            if (advanced) room.announceFinish();
            updateLobby();
        });

        function onAction(event, options, action) {
            socket.on(event, data => {
                const room = currentRoom();
                if (!room || room.game.roomId !== data?.roomId) return socket.emit('error', 'Вы не в этой комнате');
                const idx = room.game.players.indexOf(membership.player);
                if (options.host && idx !== 0) return socket.emit('error', 'Доступно только создателю комнаты');
                if (options.type && room.game.gameType !== options.type) return socket.emit('error', 'Команда другой игры');
                if (room.paused && event !== 'getGameState') return socket.emit('error', 'Ожидаем возвращения игрока');
                const result = action(room, idx, data);
                if (result?.success === false) socket.emit('error', result.error);
            });
        }

        onAction('getGameState', {}, (room, idx) => {
            socket.emit('gameState', room.stateFor(idx));
        });
        onAction('setRoomModes', { host: true, type: 'poker' }, (room, idx, data) => {
            const result = room.game.setRoomModes(data.modeKeys);
            if (result.success) room.notifyPlayers('roomUpdated');
            return result;
        });
        onAction('startGame', { host: true }, room => {
            const result = room.game.startGame();
            if (result.success) {
                room.publish('gameStarted');
                updateLobby();
            }
            return result;
        });
        onAction('makeBid', { type: 'poker' }, (room, idx, data) => {
            const result = room.game.makeBid(idx, data.bid);
            if (result.success) room.publish('bidMade');
            return result;
        });
        onAction('playCard', {}, (room, idx, data) => {
            const result = room.game.playCard(idx, data.cardIdx, data.action);
            if (result.success) room.onCardPlayed(result, idx);
            return result;
        });
        onAction('jokerChoice', { type: 'poker' }, (room, idx, data) => {
            const result = room.game.chooseJoker(idx, data.choice, data.suit, data.cardType);
            if (result.success) room.onCardPlayed(result, idx);
            return result;
        });
        onAction('playCombo', { type: 'kozel' }, (room, idx, data) => {
            const result = room.game.playCombo(idx, data.comboType);
            if (result.success) room.notifyPlayers();
            return result;
        });
        onAction('kozelContinue', { type: 'kozel' }, room => {
            const result = room.game.confirmRoundEnd();
            if (result.success) room.notifyPlayers();
            return result;
        });
        socket.on('getAvailableRooms', () => socket.emit('availableRooms', availableRooms()));
        socket.on('getServerStats', () => socket.emit('serverStats', stats()));
        socket.emit('serverStats', stats());
        socket.emit('availableRooms', availableRooms());

        socket.on('disconnect', () => {
            const room = currentRoom();
            if (!room) return;
            const { player } = membership;
            const game = room.game;
            player.isConnected = false;
            player.socketId = null;
            if (game.gameState === 'waiting' || game.gameState === 'finished') {
                if (game.gameState === 'waiting') {
                    game.players.splice(game.players.indexOf(player), 1);
                    room.notifyPlayers('playerLeft');
                }
                if (!game.players.some(p => p.isConnected)) {
                    closeRoom(room, 'Все игроки покинули комнату');
                    return;
                }
            } else {
                room.disconnectTimers.set(player, clock.setTimeout(() => {
                    closeRoom(room, 'Игрок «' + player.name + '» не вернулся в течение минуты');
                }, RECONNECT_TIMEOUT));
                room.notifyPlayers();
            }
            updateLobby();
        });
    });
}

module.exports = registerRooms;
