const ROOM_STORAGE = 'raspisnoy.room';
const SAVED_SEAT_PREFIX = 'raspisnoy.seat.';
const REPLY_TIMEOUT = 5000;
const ROOM_COMMANDS = ['create', 'join', 'settings', 'start', 'bid', 'play', 'joker', 'combo', 'continue', 'leave', 'absent', 'addBot', 'removeBot'];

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
        this.attempt = 0;
        this.retryDelay = 0;
    }

    start() {
        this.socket = io();
        this.socket.on('connect', () => this.sync());
        this.socket.on('connect_error', () => this.connectionLost());
        this.socket.on('disconnect', reason => {
            this.connectionLost();
            // The only case in which Socket.IO does not reconnect by itself.
            if (reason === 'io server disconnect') this.socket.connect();
        });
        this.socket.on('state', state => this.receive(state));
        this.socket.on('lobby', lobby => {
            if (!this.session) this.game.updateLobby(lobby);
        });
        // A phone may kill the connection in the background without telling the page.
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) this.sync();
        });
        window.addEventListener('storage', event => {
            if (!event.key || event.key.startsWith(SAVED_SEAT_PREFIX)) this.refreshSeats();
        });
        this.refreshSeats();
        this.game.updateRoomAvailability();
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

    command(name, data = {}) {
        // The only thing to decide during a pause is what to do without the absent player.
        if (name === 'absent' ? !this.game.canSend() : !this.game.canAct()) return;
        const pending = { name, data, version: this.game.gameState.version, actionId: randomHex(16) };
        this.submit({ ...this.session, pending });
    }

    submit(session) {
        // Persist before sending. A lost reply or a reload must replay the
        // original action against its original version, including create/join.
        this.save(session);
        if (!this.socket.connected) this.recovering = true;
        this.game.updateRoomAvailability();
        this.sync();
    }

    isFinished() {
        return this.game.gameState?.gameState === 'finished';
    }

    connectionLost() {
        // Replies to anything sent over the old connection no longer matter.
        this.attempt++;
        clearTimeout(this.retryTimer);
        if (this.isFinished()) return;
        this.recovering = Boolean(this.session);
        if (!this.session) this.game.updateStatus('Не удалось подключиться. Повторяем попытку…', 'warning');
        this.game.updateRoomAvailability();
    }

    async request() {
        const { roomId, resumeToken: token, pending } = this.session || {};
        let event = 'lobby';
        let payload = {};
        if (['create', 'join'].includes(pending?.name)) {
            event = 'enter';
            payload = { token, roomId, data: pending.data };
        } else if (pending) {
            const { name: kind, data, version, actionId } = pending;
            event = 'act';
            payload = { token, roomId, kind, version, actionId, data };
        } else if (token) {
            event = 'resume';
            payload = { token, roomId };
        }
        const reply = await this.socket.timeout(REPLY_TIMEOUT).emitWithAck(event, payload);
        if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
        return reply;
    }

    // Sends whatever this tab still waits for: an action, a seat or the lobby.
    async sync() {
        clearTimeout(this.retryTimer);
        if (!this.socket.connected || this.isFinished()) return;
        const attempt = ++this.attempt;
        let reply;
        try {
            reply = await this.request();
        } catch (error) {
            if (attempt === this.attempt) this.handleError(error);
            return;
        }
        if (attempt !== this.attempt || this.isFinished()) return;
        this.retryDelay = 0;
        if (reply.lobby) this.game.updateLobby(reply.lobby);
        else if (reply.left) this.returnToMenu('');
        else this.settle(reply.state);
    }

    settle(state) {
        const { resumeToken, pending } = this.session;
        const current = this.game.gameState;
        const unblock = this.recovering || Boolean(pending);
        this.recovering = false;
        if (pending) this.save({ resumeToken, roomId: state.roomId });
        // A newer table may have arrived while the reply was on its way.
        // After a lost connection the same table can have a fresh countdown.
        if (!current || state.version > current.version || (unblock && state.version === current.version)) this.apply(state);
        else if (unblock) this.game.applyRoomState(current);
    }

    receive(state) {
        if (!this.session || state.roomId !== this.session.roomId) return;
        if (state.version > (this.game.gameState?.version ?? 0)) this.apply(state);
    }

    apply(state) {
        const { resumeToken } = this.session;
        state.transitionAt = state.transitionIn === null ? null : Date.now() + state.transitionIn;
        this.game.applyRoomState(state);
        if (this.isFinished()) {
            this.seats.forget(resumeToken);
            this.save(null);
        } else {
            this.seats.remember(resumeToken, state);
        }
        this.refreshSeats();
    }

    handleError({ status, code, message }) {
        const { resumeToken, roomId, pending } = this.session || {};
        if (this.session && [401, 404, 410].includes(status)) {
            this.returnToMenu(message);
            return;
        }
        if (!status) {
            // No reply at all. The connection only looks alive, so open a new one.
            this.socket.disconnect().connect();
            return;
        }
        if (status >= 500 || !pending) {
            this.connectionLost();
            this.retryDelay = Math.min(10000, this.retryDelay * 2 || 1000);
            this.retryTimer = setTimeout(() => this.sync(), this.retryDelay);
            return;
        }
        if (['create', 'join'].includes(pending.name)) {
            this.returnToMenu(message);
            return;
        }
        this.save({ roomId, resumeToken });
        if (status === 409 || !this.game.gameState) {
            this.recovering = true;
            this.game.updateRoomAvailability();
            this.sync();
            // Explain why the chosen move has disappeared.
            if (code === 'stale_state' && ['bid', 'play', 'joker', 'combo'].includes(pending.name)) {
                this.game.showActionError(message);
            }
            return;
        }
        this.recovering = false;
        this.game.applyRoomState(this.game.gameState);
        this.game.showActionError(message);
    }

    returnToMenu(reason, keepSeat = false) {
        if (!keepSeat) this.seats.forget(this.session.resumeToken);
        this.save(null);
        this.recovering = false;
        this.game.resetRoom(reason);
        this.refreshSeats();
        if (this.socket.connected) this.sync();
        else this.connectionLost();
    }
}
