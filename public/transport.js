const ROOM_STORAGE = 'raspisnoy.room';
const SAVED_SEAT_PREFIX = 'raspisnoy.seat.';
const ROOM_COMMANDS = ['create', 'join', 'settings', 'start', 'bid', 'play', 'joker', 'combo', 'continue', 'leave'];

function randomHex(bytes) {
    // getRandomValues is also available on HTTP origins such as a LAN address.
    return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function readRoomSession() {
    try {
        const session = JSON.parse(sessionStorage.getItem(ROOM_STORAGE));
        if (!session || !/^[a-f0-9]{64}$/.test(session.resumeToken)) return null;
        if (session.pending && !ROOM_COMMANDS.includes(session.pending.name)) return null;
        if (session.pending?.name !== 'create' && !/^[A-Z0-9]{6}$/.test(session.roomId)) return null;
        return session;
    } catch {
        return null;
    }
}

// Each confirmed seat has its own key. Two tabs can update different players
// in the same room without overwriting one another or sharing pending actions.
class SavedSeats {
    constructor() {
        this.fallback = new Map();
    }

    remember(resumeToken, state) {
        const { roomId, gameType, expiresAt } = state;
        if (!Number.isFinite(expiresAt)) return;
        const seat = { roomId, gameType, expiresAt, playerName: state.players[state.playerIdx].name };
        try {
            localStorage.setItem(SAVED_SEAT_PREFIX + resumeToken, JSON.stringify(seat));
            this.fallback.delete(resumeToken);
        } catch {
            this.fallback.set(resumeToken, seat);
        }
    }

    forget(resumeToken) {
        this.fallback.delete(resumeToken);
        try {
            localStorage.removeItem(SAVED_SEAT_PREFIX + resumeToken);
        } catch {
            // Storage can be blocked even in a tab with a working session.
        }
    }

    list() {
        const seats = new Map(this.fallback);
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (!key?.startsWith(SAVED_SEAT_PREFIX)) continue;
                const token = key.slice(SAVED_SEAT_PREFIX.length);
                if (!/^[a-f0-9]{64}$/.test(token) || seats.has(token)) continue;
                try {
                    const seat = JSON.parse(localStorage.getItem(key));
                    if (/^[A-Z0-9]{6}$/.test(seat?.roomId) && typeof seat.playerName === 'string') seats.set(token, seat);
                } catch {
                    // A broken entry must not hide other rooms.
                }
            }
        } catch {
            // In-memory seats still support returning to the menu on pause.
        }
        const available = [];
        for (const [resumeToken, seat] of seats) {
            if (Number.isFinite(seat.expiresAt) && seat.expiresAt > Date.now()) available.push({ ...seat, resumeToken });
            else this.forget(resumeToken);
        }
        return available.sort((a, b) => b.expiresAt - a.expiresAt);
    }
}

class RoomTransport {
    constructor(game) {
        this.game = game;
        this.seats = new SavedSeats();
        this.session = readRoomSession();
        this.recovering = Boolean(this.session);
        this.retryDelay = 0;
    }

    start() {
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.schedule();
            else this.sync();
        });
        window.addEventListener('online', () => this.sync());
        window.addEventListener('storage', event => {
            if (!event.key || event.key.startsWith(SAVED_SEAT_PREFIX)) this.refreshSeats();
        });
        this.refreshSeats();
        this.game.updateRoomAvailability();
        this.sync();
    }

    refreshSeats() {
        clearTimeout(this.expiryTimer);
        const seats = this.seats.list();
        if (!this.session) this.game.updateSavedSeats(seats);
        if (seats.length) {
            const delay = seats.at(-1).expiresAt - Date.now();
            this.expiryTimer = setTimeout(() => this.refreshSeats(), Math.min(delay, 86400000));
        }
    }

    resumeSeat({ roomId, resumeToken, expiresAt }) {
        if (this.session) return;
        if (expiresAt <= Date.now()) return this.refreshSeats();
        this.recovering = true;
        this.submit({ roomId, resumeToken });
    }

    save(session) {
        this.session = session;
        try {
            if (session) sessionStorage.setItem(ROOM_STORAGE, JSON.stringify(session));
            else sessionStorage.removeItem(ROOM_STORAGE);
        } catch {
            // The current page can still reconnect if tab storage is unavailable.
        }
    }

    enter(roomId, data) {
        if (this.session) return;
        this.submit({ roomId, resumeToken: randomHex(32), pending: { name: roomId ? 'join' : 'create', data } });
    }

    command(name, fields = {}) {
        if (!this.game.canAct()) return;
        const data = { ...fields, version: this.game.gameState.version, actionId: randomHex(16) };
        this.submit({ ...this.session, pending: { name, data } });
    }

    submit(session) {
        // Persist before sending. A lost response or a reload must replay the
        // original action against its original version, including create/join.
        this.save(session);
        this.active?.abort();
        this.active = null;
        this.game.updateRoomAvailability();
        this.sync();
    }

    nextDelay() {
        if (document.hidden) return 30000;
        if (this.retryDelay) return this.retryDelay;
        const state = this.game.gameState;
        if (!state) return 15000;
        if (state.gamePaused || state.gameState === 'roundEnd') return 1000;
        if (state.gameState === 'waiting') return 3000;
        if (state.transitionAt != null) {
            return Math.max(250, Math.min(1000, state.transitionAt - Date.now() + 40));
        }
        const myTurn = state.waitingForJokerChoice ? Boolean(state.pendingJoker)
            : this.game.getCurrentPlayerIdx() === this.game.playerIdx;
        return myTurn ? 5000 : 1000;
    }

    schedule() {
        clearTimeout(this.timer);
        if (!this.active && this.game.gameState?.gameState !== 'finished') {
            this.timer = setTimeout(() => this.sync(), this.nextDelay());
        }
    }

    async request(signal) {
        const { roomId, resumeToken, pending } = this.session || {};
        const knownVersion = this.recovering ? undefined : this.game.gameState?.version;
        const headers = {};
        let url = '/api/rooms';
        let method = 'GET';
        if (resumeToken) headers.Authorization = 'Bearer ' + resumeToken;
        if (roomId) url += '/' + encodeURIComponent(roomId);
        if (pending) {
            if (pending.name !== 'create') url += '/' + pending.name;
            method = pending.name === 'settings' ? 'PATCH' : 'POST';
            headers['Content-Type'] = 'application/json';
        } else if (roomId) {
            url += '/state';
            if (knownVersion !== undefined) url += '?version=' + knownVersion;
        }

        const response = await fetch(url, {
            method, headers, signal, cache: 'no-store', body: pending && JSON.stringify(pending.data),
        });
        const conditionalPoll = !pending && knownVersion !== undefined;
        if (response.status === 204 && (conditionalPoll || pending?.name === 'leave')) return null;
        const data = await response.json();
        if (!response.ok) throw Object.assign(new Error(data?.error), { status: response.status });
        if (!resumeToken) {
            if (!data?.stats || !Array.isArray(data.rooms)) throw new Error('Некорректный список комнат');
            return data;
        }
        const state = data?.state || data;
        if (!Number.isInteger(state?.version) || state.version < (this.game.gameState?.version ?? 1)
            || !state.roomId || (roomId && roomId !== state.roomId)
            || !state.players?.[state.playerIdx] || !Array.isArray(state.hand)) {
            throw new Error('Некорректное состояние комнаты');
        }
        return state;
    }

    async sync() {
        if (this.active || this.game.gameState?.gameState === 'finished') return;
        clearTimeout(this.timer);
        const controller = new AbortController();
        this.active = controller;
        const timeout = setTimeout(() => controller.abort(), 10000);
        let result;
        try {
            result = await this.request(controller.signal);
        } catch (error) {
            if (controller !== this.active) return;
            this.active = null;
            this.handleError(error);
            return;
        } finally {
            clearTimeout(timeout);
        }
        // A command may have superseded the poll while its body was decoding.
        if (controller !== this.active) return;
        this.active = null;
        this.retryDelay = 0;
        this.recovering = false;
        if (!this.session) {
            this.game.updateLobby(result);
        } else if (this.session.pending?.name === 'leave') {
            this.returnToMenu('');
            return;
        } else if (result) {
            const { resumeToken, pending } = this.session;
            if (pending) this.save({ resumeToken, roomId: result.roomId });
            this.game.applyRoomState(result);
            if (result.gameState === 'finished') {
                this.seats.forget(resumeToken);
                this.save(null);
            } else {
                this.seats.remember(resumeToken, result);
            }
            this.refreshSeats();
        }
        this.schedule();
    }

    handleError(error) {
        const { status, message } = error;
        if (this.session && [401, 404, 410].includes(status)) {
            this.returnToMenu(message);
            return;
        }
        if (!status || status >= 500 || status === 408 || status === 429 || !this.session?.pending) {
            this.retryDelay = Math.min(10000, this.retryDelay * 2 || 1000);
            this.recovering = true;
            if (!this.session) this.game.updateStatus('Не удалось подключиться. Повторяем попытку…', 'warning');
            this.game.updateRoomAvailability();
            this.schedule();
            return;
        }
        const { resumeToken, roomId, pending } = this.session;
        if (['create', 'join'].includes(pending.name)) {
            this.returnToMenu(message);
            return;
        }
        this.save({ roomId, resumeToken });
        if (status === 409 || !this.game.gameState) {
            this.recovering = true;
            this.game.updateRoomAvailability();
            this.sync();
            return;
        }
        this.recovering = false;
        this.game.applyRoomState(this.game.gameState);
        this.game.showActionError(message);
        this.schedule();
    }

    returnToMenu(reason, keepSeat = false) {
        this.active?.abort();
        this.active = null;
        if (!keepSeat) this.seats.forget(this.session.resumeToken);
        this.save(null);
        this.recovering = false;
        this.game.resetRoom(reason);
        this.refreshSeats();
        this.sync();
    }
}
