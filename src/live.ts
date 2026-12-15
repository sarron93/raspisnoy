import { createHash } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { Server, Socket } from 'socket.io';
import { invalidSession, RequestError } from './match';
import { Command, Rooms, Table } from './rooms';

type Payload = Record<string, unknown>;
type Seat = { roomId: string; playerId: string };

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

function readCommand({ kind, version, actionId, data }: Payload): Command {
    if (typeof kind !== 'string' || !Number.isSafeInteger(version) || Number(version) < 1
        || typeof actionId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(actionId) || !isObject(data)) {
        throw new RequestError(400, 'invalid_command', 'Укажите версию партии и идентификатор команды');
    }
    return { kind, version: Number(version), actionId, data: data as Command['data'] };
}

function describe(error: unknown) {
    if (error instanceof RequestError) {
        return { status: error.status, code: error.code, message: error.message };
    }
    console.error('Ошибка обработки команды', error instanceof Error ? error.name : 'Unknown');
    return { status: 503, code: 'unavailable', message: 'Сервер временно недоступен' };
}

// Keeps open connections. The database stays the only source of the game state,
// so a lost connection or a restart never loses a table.
export class LiveTables {
    private io: Server;
    private timers = new Map<string, NodeJS.Timeout>();
    private lobbyTimer?: NodeJS.Timeout;
    private recoverTimer?: NodeJS.Timeout;
    private closed = false;

    constructor(server: HttpServer, private rooms: Rooms) {
        this.io = new Server(server, { maxHttpBufferSize: 8 * 1024 });
        rooms.isLive = playerId => this.hasListeners(seatChannel(playerId));
        this.io.on('connection', socket => this.listen(socket));
    }

    async recover() {
        try {
            for (const roomId of await this.rooms.recover()) this.schedule(roomId, 0);
        } catch {
            if (this.closed) return;
            console.error('Не удалось восстановить партии, повторяем');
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
        const on = (event: string, handler: (payload: Payload) => Promise<unknown>) => {
            socket.on(event, async (payload: unknown, reply: unknown) => {
                if (typeof reply !== 'function') return;
                try {
                    reply(await handler(isObject(payload) ? payload : {}));
                } catch (error) {
                    reply({ error: describe(error) });
                }
            });
        };

        on('lobby', async () => {
            this.sit(socket, null);
            socket.join(LOBBY);
            return { lobby: await this.rooms.lobby() };
        });
        on('enter', async payload => {
            const roomId = payload.roomId == null ? undefined : roomCode(payload);
            const data = isObject(payload.data) ? payload.data : {};
            return this.answer(socket, await this.rooms.enter(sessionHash(payload), data, roomId));
        });
        on('resume', async payload => {
            return this.answer(socket, await this.rooms.resume(roomCode(payload), sessionHash(payload)));
        });
        on('act', async payload => {
            const command = readCommand(payload);
            return this.answer(socket, await this.rooms.act(roomCode(payload), sessionHash(payload), command));
        });
        socket.on('disconnect', () => this.release(socket.data.seat));
    }

    private answer(socket: Socket, { table, playerId }: { table: Table; playerId: string }) {
        const seated = table.match.game.players.some(player => player.playerId === playerId);
        // A connection may close while the database is busy. Then its seat stays unattended.
        if (socket.connected) this.sit(socket, seated ? { roomId: table.roomId, playerId } : null);
        this.publish(table, socket);
        return seated ? { state: this.rooms.view(table, playerId) } : { left: true };
    }

    private sit(socket: Socket, seat: Seat | null) {
        const previous: Seat | undefined = socket.data.seat;
        if (seat) socket.leave(LOBBY);
        if (previous?.playerId === seat?.playerId) return;
        socket.data.seat = seat ?? undefined;
        if (seat) socket.join(seatChannel(seat.playerId));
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
        this.schedule(roomId, match.game.players.length ? this.rooms.nextDeadline(table) : null);
    }

    private publishLobby() {
        if (this.lobbyTimer || this.closed) return;
        this.lobbyTimer = setTimeout(async () => {
            this.lobbyTimer = undefined;
            if (!this.hasListeners(LOBBY)) return;
            try {
                this.io.to(LOBBY).emit('lobby', await this.rooms.lobby());
            } catch (error) {
                describe(error);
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
            if (error instanceof RequestError) return;
            describe(error);
            this.schedule(roomId, RETRY_DELAY);
        }
    }
}
