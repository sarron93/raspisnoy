import { createHash, randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { Server, Socket } from 'socket.io';
import { Limits } from './limits';
import { logError } from './log';
import { invalidSession, RequestError, seatTaken } from './match';
import { Command, Door, Rooms, Table } from './rooms';

type Payload = Record<string, unknown>;
type Seat = { roomId: string; playerId: string };
// Someone waits until a player at the table lets them take the seat.
type SeatRequest = {
    id: string; socket: Socket; roomId: string; tokenHash: string; seatId: string; playerName: string; admitted?: boolean;
};

const LOBBY = 'lobby';
const LOBBY_DELAY = 300;
const RETRY_DELAY = 5000;
const seatChannel = (playerId: string) => 'seat:' + playerId;

function isObject(value: unknown): value is Payload {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sessionHash({ token }: Payload) {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw invalidSession();
    return createHash('sha256').update(token).digest('hex');
}

function roomCode({ roomId }: Payload) {
    if (typeof roomId !== 'string' || !/^[0-9A-F]{6}$/.test(roomId)) {
        throw new RequestError(404, 'missing_room', 'Комната не найдена');
    }
    return roomId;
}

function readDoor({ roomId, publicId }: Payload): Door {
    if (roomId != null) return { roomId: roomCode({ roomId }) };
    if (publicId == null) return {};
    if (typeof publicId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(publicId)) {
        throw new RequestError(404, 'missing_room', 'Комната не найдена');
    }
    return { publicId };
}

// What each command may carry. Nothing else reaches the game or the action log.
const COMMAND_FIELDS: Record<string, string[]> = {
    start: [], leave: [], continue: [], pause: [], unpause: [],
    settings: ['modeKeys'],
    addBot: [],
    removeBot: ['playerIdx'],
    absent: ['playerIdx', 'choice'],
    bid: ['bid'],
    play: ['cardIdx', 'action'],
    joker: ['choice', 'suit'],
    combo: ['comboType'],
};
const MAX_COMMAND_SIZE = 300;

function readCommand({ kind, version, actionId, data }: Payload): Command {
    if (typeof kind !== 'string' || !Number.isSafeInteger(version) || Number(version) < 1
        || typeof actionId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(actionId) || !isObject(data)) {
        throw new RequestError(400, 'invalid_command', 'Укажите версию партии и идентификатор команды');
    }
    if (!Object.hasOwn(COMMAND_FIELDS, kind)) throw new RequestError(400, 'invalid_command', 'Неизвестная команда');
    const known = Object.fromEntries(COMMAND_FIELDS[kind].filter(field => Object.hasOwn(data, field)).map(field => [field, data[field]]));
    if (JSON.stringify(known).length > MAX_COMMAND_SIZE) {
        throw new RequestError(400, 'invalid_command', 'Слишком длинная команда');
    }
    return { kind, version: Number(version), actionId, data: known as Command['data'] };
}

function describe(error: unknown, where: string) {
    if (error instanceof RequestError) {
        return { status: error.status, code: error.code, message: error.message };
    }
    logError(where, error);
    return { status: 503, code: 'unavailable', message: 'Сервер временно недоступен' };
}

// Keeps open connections. The database stays the only source of the game state,
// so a lost connection or a restart never loses a table.
export class LiveTables {
    private io: Server;
    private timers = new Map<string, NodeJS.Timeout>();
    private requests: SeatRequest[] = [];
    // Rooms whose players now see a request, so they need to hear when it is gone.
    private announced = new Set<string>();
    private lobbyTimer?: NodeJS.Timeout;
    private recoverTimer?: NodeJS.Timeout;
    private closed = false;

    constructor(server: HttpServer, private rooms: Rooms, private limits: Limits) {
        this.io = new Server(server, {
            maxHttpBufferSize: 8 * 1024,
            allowRequest: (request, decide) => decide(null, limits.canConnect(request)),
        });
        this.io.engine.on('connection', connection => connection.once('close', limits.connected(connection.request)));
        rooms.isLive = playerId => this.hasListeners(seatChannel(playerId));
        this.io.on('connection', socket => this.listen(socket));
    }

    async recover() {
        try {
            for (const roomId of await this.rooms.recover()) this.schedule(roomId, 0);
        } catch (error) {
            if (this.closed) return;
            logError('Восстановление партий, повторяем', error);
            this.recoverTimer = setTimeout(() => void this.recover(), RETRY_DELAY);
        }
    }

    close() {
        this.closed = true;
        clearTimeout(this.lobbyTimer);
        clearTimeout(this.recoverTimer);
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        return this.io.close();
    }

    private hasListeners(channel: string) {
        return this.io.sockets.adapter.rooms.has(channel);
    }

    private listen(socket: Socket) {
        const address = this.limits.address(socket.request);
        const on = (event: string, handler: (payload: Payload) => Promise<unknown>) => {
            socket.on(event, async (payload: unknown, reply: unknown) => {
                if (typeof reply !== 'function') return;
                const data = isObject(payload) ? payload : {};
                try {
                    this.limits.requests.take(address);
                    reply(await handler(data));
                } catch (error) {
                    const details = [event, data.kind, data.roomId].filter(part => typeof part === 'string');
                    reply({ error: describe(error, details.join(' ').slice(0, 60)) });
                }
            });
        };

        on('lobby', async () => {
            this.withdraw(socket);
            // Going to the menu frees the seat at once, even if an old connection of the same person still hangs.
            const seat: Seat | undefined = socket.data.seat;
            if (seat) this.io.socketsLeave(seatChannel(seat.playerId));
            this.sit(socket, null);
            socket.join(LOBBY);
            return { lobby: await this.rooms.lobby() };
        });
        on('enter', async payload => {
            const door = readDoor(payload);
            const data = isObject(payload.data) ? payload.data : {};
            this.limits.entries.take(address);
            if (!door.roomId && !door.publicId) this.limits.newRooms.take(address);
            this.withdraw(socket);
            const tokenHash = sessionHash(payload);
            const entered = await this.rooms.enter(tokenHash, data, door);
            if ('playerId' in entered) return this.answer(socket, entered);
            const { table, seats, claim } = entered;
            this.publish(table);
            if (!claim) return { seats };
            const { roomId } = table;
            // Nobody is there to ask, so the code alone is enough.
            if (!this.isAttended(table)) return this.answer(socket, await this.rooms.takeSeat(roomId, tokenHash, claim));
            if (!socket.connected) return {};
            this.requests.push({ id: randomUUID(), socket, roomId, tokenHash, ...claim });
            this.announceRequests(table);
            return { waiting: true };
        });
        on('admit', async ({ requestId, allow }) => {
            const seat: Seat | undefined = socket.data.seat;
            if (!seat) throw invalidSession();
            const request = this.waiting(seat.roomId).find(({ id }) => id === requestId);
            // Another player may have already answered.
            if (!request) return {};
            if (allow === true) await this.admit(request);
            else this.refuse(request, new RequestError(403, 'refused', 'Вас не пустили за стол'));
            await this.refresh(seat.roomId);
            return {};
        });
        on('resume', async payload => {
            return this.answer(socket, await this.rooms.resume(roomCode(payload), sessionHash(payload)));
        });
        on('act', async payload => {
            const command = readCommand(payload);
            return this.answer(socket, await this.rooms.act(roomCode(payload), sessionHash(payload), command));
        });
        socket.on('disconnect', () => {
            this.withdraw(socket);
            this.release(socket.data.seat);
        });
    }

    private answer(socket: Socket, { table, playerId }: { table: Table; playerId: string }) {
        const seated = table.match.game.players.some(player => player.playerId === playerId);
        // A connection may close while the database is busy. Then its seat stays unattended.
        if (socket.connected) this.sit(socket, seated ? { roomId: table.roomId, playerId } : null);
        this.publish(table, socket);
        return seated ? { state: this.rooms.view(table, playerId) } : { left: true };
    }

    private isAttended({ match }: Table) {
        return match.game.players.some(({ playerId }) => this.hasListeners(seatChannel(playerId)));
    }

    // The person has gone back to the menu, chosen another seat or lost the connection.
    private withdraw(socket: Socket) {
        const request = this.requests.find(request => request.socket === socket);
        if (!request) return;
        this.forget(request);
        void this.refresh(request.roomId);
    }

    private waiting(roomId: string) {
        return this.requests.filter(request => request.roomId === roomId && !request.admitted);
    }

    private forget(request: SeatRequest) {
        this.requests = this.requests.filter(other => other !== request);
    }

    private refuse(request: SeatRequest, error: unknown) {
        this.forget(request);
        request.socket.emit('admitted', { error: describe(error, 'Место за столом ' + request.roomId) });
    }

    private async admit(request: SeatRequest) {
        request.admitted = true;
        const { socket, roomId, tokenHash } = request;
        try {
            const seat = await this.rooms.takeSeat(roomId, tokenHash, request);
            // The person may have left for the menu while the database was busy.
            const stillHere = this.requests.includes(request);
            this.forget(request);
            if (stillHere) socket.emit('admitted', this.answer(socket, seat));
            else this.publish(seat.table);
        } catch (error) {
            this.refuse(request, error);
        }
    }

    // Every player at the table sees who asks for a seat. Any of them may answer.
    private announceRequests(table: Table) {
        const { roomId, match: { game: { players } } } = table;
        const waiting = this.waiting(roomId);
        if (!waiting.length && !this.announced.delete(roomId)) return;
        if (waiting.length) this.announced.add(roomId);
        const requests = waiting.map(({ id, playerName, seatId }) => ({
            id, playerName, playerIdx: players.findIndex(({ playerId }) => playerId === seatId),
        }));
        for (const { playerId } of players) this.io.to(seatChannel(playerId)).emit('requests', { roomId, requests });
    }

    private reviewRequests(table: Table) {
        const { roomId, match: { game } } = table;
        const isFree = (seatId: string) => game.gameState !== 'finished' && game.players.some(({ playerId, bot }) => (
            playerId === seatId && (bot || !this.hasListeners(seatChannel(playerId)))));
        for (const request of this.waiting(roomId)) {
            if (!isFree(request.seatId)) this.refuse(request, seatTaken());
        }
        this.announceRequests(table);
        // The last player has gone, so there is nobody left to ask.
        const [next] = this.waiting(roomId);
        if (next && !this.isAttended(table)) void this.admit(next);
    }

    private sit(socket: Socket, seat: Seat | null) {
        const previous: Seat | undefined = socket.data.seat;
        if (seat) {
            socket.leave(LOBBY);
            socket.join(seatChannel(seat.playerId));
        }
        if (previous?.playerId === seat?.playerId) return;
        socket.data.seat = seat ?? undefined;
        if (previous) {
            socket.leave(seatChannel(previous.playerId));
            this.release(previous);
        }
    }

    private release(seat?: Seat) {
        if (seat && !this.hasListeners(seatChannel(seat.playerId))) void this.refresh(seat.roomId, seat.playerId);
    }

    private publish(table: Table, author?: Socket) {
        const { match, roomId } = table;
        if (table.changed) {
            for (const { playerId } of match.game.players) {
                const channel = seatChannel(playerId);
                if (!this.hasListeners(channel)) continue;
                const target = author ? this.io.to(channel).except(author.id) : this.io.to(channel);
                target.emit('state', this.rooms.view(table, playerId));
            }
            this.publishLobby();
        }
        this.reviewRequests(table);
        this.schedule(roomId, table.players.length ? this.rooms.nextDeadline(table) : null);
    }

    private publishLobby() {
        if (this.lobbyTimer || this.closed) return;
        this.lobbyTimer = setTimeout(async () => {
            this.lobbyTimer = undefined;
            if (!this.hasListeners(LOBBY)) return;
            try {
                this.io.to(LOBBY).emit('lobby', await this.rooms.lobby());
            } catch (error) {
                logError('Рассылка списка комнат', error);
            }
        }, LOBBY_DELAY);
    }

    private schedule(roomId: string, delay: number | null) {
        clearTimeout(this.timers.get(roomId));
        this.timers.delete(roomId);
        if (delay === null || this.closed) return;
        this.timers.set(roomId, setTimeout(() => {
            this.timers.delete(roomId);
            void this.refresh(roomId);
        }, delay));
    }

    private async refresh(roomId: string, disconnectedId?: string) {
        if (this.closed) return;
        try {
            this.publish(await this.rooms.refresh(roomId, disconnectedId));
        } catch (error) {
            // The room has been deleted or has expired.
            if (error instanceof RequestError) {
                for (const request of this.waiting(roomId)) this.refuse(request, error);
                return;
            }
            logError('Автоматический шаг ' + roomId, error);
            this.schedule(roomId, RETRY_DELAY);
        }
    }
}
