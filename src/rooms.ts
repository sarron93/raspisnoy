import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Prisma, PrismaClient } from '@prisma/client';
import PokerGame from '../games/poker/PokerGame';
import KozelGame from '../games/kozel/KozelGame';
import { restoreGame, serializeGame } from '../games/shared/gameSnapshot';
import { checkResult, invalidSession, Match, RequestError, seatTaken } from './match';

type Tx = Prisma.TransactionClient;
type Entry = {
    playerName: string;
    gameType: 'poker' | 'kozel';
    maxPlayers: number;
    testMode: boolean;
    shuffleMode: 'uniform' | 'home';
    turnLimit: number | null;
};
// A person enters by the room code or picks a room from the public list.
export type Door = { roomId?: string; publicId?: string };
export type FreeSeat = { playerIdx: number; name: string; isBot: boolean };
type Claim = { seatId: string; playerName: string };
export type Command = { kind: string; version: number; actionId: string; data: Prisma.InputJsonObject };

const ROOM_TTL = 24 * 60 * 60 * 1000;
const OFFLINE_AFTER = 90_000;
const RECOVERY_DELAY = 10_000;
const TURN_LIMIT = { min: 5, max: 3600 };
const LOBBY_SIZE = 50;
// How many versions back an answered command is remembered for a repeated request.
const ACTION_HISTORY = 100;
// Control and formatting characters, line separators and letters that look like an empty space.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u115f\u1160\u2800\u3164\uffa0]/gu;

const sameName = (a: string, b: string) => a.normalize('NFKC').toLowerCase() === b.normalize('NFKC').toLowerCase();

function cleanName(value: unknown) {
    const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').replace(INVISIBLE, '').trim() : '';
    if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(name) || name.length > 20) {
        throw new RequestError(400, 'invalid_name', 'Введите имя длиной от 1 до 20 символов');
    }
    // The table calls the player's own seat this way.
    if (sameName(name, 'Вы')) throw new RequestError(400, 'invalid_name', 'Выберите другое имя');
    return name;
}

function entry(data: Record<string, unknown>): Entry {
    const playerName = cleanName(data.playerName);
    const gameType = data.gameType ?? 'poker';
    if (gameType !== 'poker' && gameType !== 'kozel') {
        throw new RequestError(400, 'invalid_game', 'Неизвестная игра');
    }
    const maxPlayers = gameType === 'kozel' ? 2 : data.maxPlayers ?? 4;
    if (typeof maxPlayers !== 'number' || !Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 4) {
        throw new RequestError(400, 'invalid_limit', 'В покере от 2 до 4 игроков');
    }
    const { shuffleMode = 'uniform' } = data;
    if (shuffleMode !== 'uniform' && shuffleMode !== 'home') {
        throw new RequestError(400, 'invalid_shuffle', 'Неизвестный способ тасовки');
    }
    const turnLimit = data.turnLimit ?? null;
    if (turnLimit !== null && (typeof turnLimit !== 'number' || !Number.isInteger(turnLimit)
        || turnLimit < TURN_LIMIT.min || turnLimit > TURN_LIMIT.max)) {
        throw new RequestError(400, 'invalid_turn_limit', `Лимит на ход: от ${TURN_LIMIT.min} до ${TURN_LIMIT.max} секунд`);
    }
    // A test deal always contains the joker, so it is not for real games.
    const testMode = gameType === 'poker' && data.testMode === true && process.env.NODE_ENV !== 'production';
    return { playerName, gameType, maxPlayers, shuffleMode, turnLimit, testMode };
}

async function lockRoom(tx: Tx, roomId: string, now: number) {
    await tx.$queryRaw`SELECT id FROM rooms WHERE id = ${roomId} FOR UPDATE`;
    const room = await tx.room.findUnique({
        where: { id: roomId }, include: { players: true, game: true },
    });
    if (!room?.game) throw new RequestError(404, 'missing_room', 'Комната не найдена');
    if (room.expiresAt.getTime() <= now) throw new RequestError(410, 'expired', 'Срок хранения комнаты истёк');
    const { state, version, transitionAt } = room.game;
    const match = new Match(restoreGame(state), version, transitionAt);
    const { players, maxPlayers } = room;
    return { match, players, maxPlayers, roomId, version, expiresAt: room.expiresAt.getTime() };
}

function checkNameIsFree({ game }: Match, name: string, seatId?: string) {
    // A bot may have the same name: the table marks bots.
    if (game.players.some(player => !player.bot && player.playerId !== seatId && sameName(player.name, name))) {
        throw new RequestError(409, 'name_taken', 'За столом уже есть игрок с таким именем');
    }
}

type LockedRoom = Awaited<ReturnType<typeof lockRoom>>;
export type Table = Pick<LockedRoom, 'match' | 'players' | 'roomId' | 'expiresAt'> & { changed: boolean };

async function dropSeats(tx: Tx, room: LockedRoom, ids: string[]) {
    if (!ids.length) return;
    const { match } = room;
    await tx.roomPlayer.deleteMany({ where: { id: { in: ids } } });
    room.players = room.players.filter(seat => !ids.includes(seat.id));
    match.game.players = match.game.players.filter(player => !ids.includes(player.playerId));
    for (const id of ids) match.offline.delete(id);
    match.version++;
}

// A waiting room keeps the seats of absent guests until someone needs the place.
function absentGuests({ match, players }: LockedRoom) {
    const hostId = match.game.players[0]?.playerId;
    return players.filter(seat => match.offline.has(seat.id) && seat.id !== hostId)
        .sort((a, b) => a.lastSeenAt.getTime() - b.lastSeenAt.getTime())
        .map(seat => seat.id);
}

// The place of an absent guest goes to whoever joins a full waiting room.
async function makeRoom(tx: Tx, room: LockedRoom) {
    const { game } = room.match;
    if (game.gameState === 'waiting' && game.players.length >= room.maxPlayers) {
        await dropSeats(tx, room, absentGuests(room).slice(0, 1));
    }
}

async function save(tx: Tx, room: LockedRoom, now: number, activity: boolean): Promise<Table> {
    const { match, players, roomId } = room;
    const changed = match.version !== room.version;
    if (changed && players.length === 0) {
        await tx.room.delete({ where: { id: roomId } });
    } else if (changed) {
        await saveGame(tx, room, now, activity);
    }
    return { match, players, roomId, expiresAt: room.expiresAt, changed };
}

async function saveGame(tx: Tx, room: LockedRoom, now: number, activity: boolean) {
    const { match, roomId } = room;
    const phase = match.game.gameState;
    if (activity) room.expiresAt = now + ROOM_TTL;
    await tx.room.update({
        where: { id: roomId },
        data: {
            phase,
            bots: match.game.players.filter(player => player.bot).length,
            expiresAt: activity ? new Date(room.expiresAt) : undefined,
            game: {
                update: {
                    state: serializeGame(match.game), version: match.version,
                    transitionAt: match.transitionAt,
                    finishedAt: phase === 'finished' ? new Date(now) : null,
                },
            },
        },
    });
}

export class Rooms {
    // Tells whether a seat has an open connection. Set by the socket layer.
    isLive: (playerId: string) => boolean = () => false;

    constructor(private db: PrismaClient, private clock: () => number = Date.now) {}

    async lobby() {
        const active = { expiresAt: { gt: new Date(this.clock()) }, phase: { not: 'finished' } };
        const online = { connected: true };
        const [waiting, activeRooms, totalPlayersConnected] = await Promise.all([
            this.db.room.findMany({
                where: { ...active, phase: 'waiting', players: { some: online } },
                orderBy: { createdAt: 'desc' },
                take: LOBBY_SIZE,
                select: {
                    publicId: true, gameType: true, maxPlayers: true, testMode: true, shuffleMode: true, bots: true,
                    _count: { select: { players: { where: online } } },
                    game: { select: { state: true } },
                },
            }),
            this.db.room.count({ where: { ...active, OR: [{ phase: { not: 'waiting' } }, { players: { some: online } }] } }),
            this.db.roomPlayer.count({ where: { ...online, room: active } }),
        ]);
        const rooms = waiting.reverse().map(({ publicId, gameType, maxPlayers, testMode, shuffleMode, bots, _count, game }) => ({
            publicId, hostName: restoreGame(game!.state).players[0].name, gameType, maxPlayers, testMode, shuffleMode,
            playerCount: _count.players + bots, hasSpace: _count.players + bots < maxPlayers,
        })).sort((a, b) => b.playerCount - a.playerCount);
        return { rooms, stats: { activeRooms, totalPlayersConnected } };
    }

    view({ match, expiresAt }: Table, playerId: string) {
        const { transitionAt, ...state } = match.view(playerId);
        // A countdown, not a date: the clock on the player's device may be wrong.
        const transitionIn = transitionAt === null ? null : Math.max(0, transitionAt - this.clock());
        return { ...state, transitionIn, expiresAt };
    }

    // When the table next needs attention without a command from a player.
    nextDeadline({ match, players }: Table) {
        if (match.game.gameState === 'finished') return null;
        const deadlines = players.filter(seat => seat.connected && !this.isLive(seat.id))
            .map(seat => seat.lastSeenAt.getTime() + OFFLINE_AFTER);
        if (match.transitionAt && !match.paused) deadlines.push(match.transitionAt.getTime());
        return deadlines.length ? Math.max(0, Math.min(...deadlines) - this.clock()) : null;
    }

    private async refreshPresence(tx: Tx, room: LockedRoom, visitorId: string | null, now: number) {
        const { match, players } = room;
        let anyChanged = false;
        for (const seat of players) {
            const visiting = seat.id === visitorId;
            const live = this.isLive(seat.id);
            const online = visiting || live || now - seat.lastSeenAt.getTime() < OFFLINE_AFTER;
            match.setPresence(seat.id, online);
            const changed = seat.connected !== online;
            anyChanged ||= changed;
            if (!changed && (!visiting || live)) continue;
            seat.connected = online;
            if (visiting) seat.lastSeenAt = new Date(now);
            await tx.roomPlayer.update({
                where: { id: seat.id }, data: { connected: online, lastSeenAt: seat.lastSeenAt },
            });
        }
        if (anyChanged) match.touch(now);
        match.advance(now);
    }

    // Seats of a started game that a person may take: bots and players without an open connection.
    private freeSeats({ game }: Match): FreeSeat[] {
        return game.players
            .map(({ playerId, name, bot }, playerIdx) => ({ playerId, playerIdx, name, isBot: bot }))
            .filter(({ playerId, isBot }) => isBot || !this.isLive(playerId))
            .map(({ playerIdx, name, isBot }) => ({ playerIdx, name, isBot }));
    }

    private claim(match: Match, playerName: string, playerIdx: unknown): Claim | undefined {
        if (playerIdx === undefined) return undefined;
        if (!this.freeSeats(match).some(seat => seat.playerIdx === playerIdx)) throw seatTaken();
        const seatId = match.game.players[Number(playerIdx)].playerId;
        checkNameIsFree(match, playerName, seatId);
        return { seatId, playerName };
    }

    async enter(tokenHash: string, data: Record<string, unknown>, door: Door)
        : Promise<{ table: Table; playerId: string } | { table: Table; seats: FreeSeat[]; claim?: Claim }> {
        const options = entry(data);
        return this.db.$transaction(async tx => {
            // A retry after a lost response must not create another room or take a second seat.
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${tokenHash}, 0))`;
            const existing = await tx.roomPlayer.findUnique({ where: { tokenHash } });
            const listed = door.publicId && !existing
                ? await tx.room.findUnique({ where: { publicId: door.publicId }, select: { id: true } }) : null;
            if (door.publicId && !existing && !listed) throw new RequestError(404, 'missing_room', 'Комната не найдена');
            const id = door.roomId ?? listed?.id;
            const now = this.clock();
            const playerId = existing?.id ?? randomUUID();
            const roomId = existing?.roomId ?? id ?? randomBytes(3).toString('hex').toUpperCase();
            const seat = { id: playerId, tokenHash, lastSeenAt: new Date(now) };
            if (!existing && !id) {
                const game = options.gameType === 'kozel'
                    ? new KozelGame(roomId, options.shuffleMode)
                    : new PokerGame(roomId, options.maxPlayers, options.shuffleMode);
                if (game instanceof PokerGame) game.testMode = options.testMode;
                game.turnLimit = options.turnLimit;
                checkResult(game.addPlayer(playerId, options.playerName));
                const expiresAt = now + ROOM_TTL;
                const { players } = await tx.room.create({
                    data: {
                        id: roomId, gameType: options.gameType, maxPlayers: options.maxPlayers,
                        testMode: options.testMode, shuffleMode: options.shuffleMode, expiresAt: new Date(expiresAt),
                        players: { create: seat }, game: { create: { state: serializeGame(game) } },
                    },
                    include: { players: true },
                });
                const table: Table = { roomId, match: new Match(game, 1, null), players, expiresAt, changed: true };
                return { table, playerId };
            }
            if (id && id !== roomId) throw invalidSession();
            const room = await lockRoom(tx, roomId, now);
            const { match } = room;
            await this.refreshPresence(tx, room, playerId, now);
            // Only the code opens a started game. The public list is for the rooms that still wait.
            if (!existing && door.roomId && match.started) {
                const seats = this.freeSeats(match);
                if (!seats.length) throw new RequestError(409, 'no_seats', 'Свободных мест за столом нет');
                const claim = this.claim(match, options.playerName, data.playerIdx);
                return { table: await save(tx, room, now, false), seats, claim };
            }
            if (!existing) {
                await makeRoom(tx, room);
                checkNameIsFree(match, options.playerName);
                checkResult(match.game.addPlayer(playerId, options.playerName));
                room.players.push(await tx.roomPlayer.create({ data: { ...seat, roomId } }));
                match.version++;
            }
            return { table: await save(tx, room, now, !existing), playerId };
        });
    }

    // The seat gets a new id, so the previous key and connections no longer lead to it.
    async takeSeat(roomId: string, tokenHash: string, { seatId, playerName }: Claim) {
        return this.db.$transaction(async tx => {
            const now = this.clock();
            const room = await lockRoom(tx, roomId, now);
            await this.refreshPresence(tx, room, null, now);
            const { match } = room;
            const playerIdx = match.game.players.findIndex(player => player.playerId === seatId);
            if (!match.started || !this.claim(match, playerName, playerIdx)) throw seatTaken();
            const playerId = randomUUID();
            match.takeSeat(seatId, playerId, playerName);
            match.touch(now);
            await tx.roomPlayer.deleteMany({ where: { id: seatId } });
            const seat = await tx.roomPlayer.create({ data: { id: playerId, roomId, tokenHash, lastSeenAt: new Date(now) } });
            room.players = [...room.players.filter(({ id }) => id !== seatId), seat];
            return { table: await save(tx, room, now, true), playerId };
        });
    }

    async resume(roomId: string, hash: string) {
        return this.access(roomId, hash);
    }

    async act(roomId: string, hash: string, command: Command) {
        return this.access(roomId, hash, command);
    }

    private async access(roomId: string, hash: string, command?: Command) {
        return this.db.$transaction(async tx => {
            const now = this.clock();
            const room = await lockRoom(tx, roomId, now);
            const seat = room.players.find(player => player.tokenHash === hash);
            if (!seat) throw invalidSession();
            const playerId = seat.id;
            await this.refreshPresence(tx, room, playerId, now);
            const { match } = room;

            if (command) {
                const { kind, version, actionId, data } = command;
                const key = { roomId, playerId, actionId };
                const previous = await tx.gameAction.findUnique({ where: { roomId_playerId_actionId: key } });
                if (previous) {
                    if (kind !== previous.kind || !isDeepStrictEqual(data, previous.data)) {
                        throw new RequestError(409, 'action_conflict', 'Идентификатор команды уже использован');
                    }
                    return { table: await save(tx, room, now, false), playerId };
                }
                // Both players close the summary at about the same time. One must not cancel the other.
                const closing = kind === 'continue' && match.game.gameState === 'roundEnd';
                // These do not depend on the cards, and the table may change while the player opens the menu.
                const anytime = closing || ['pause', 'unpause', 'leave'].includes(kind);
                if (version !== match.version && !anytime) {
                    throw new RequestError(409, 'stale_state', 'Состояние стола изменилось. Обновите ход.');
                }
                if (kind === 'start') await dropSeats(tx, room, absentGuests(room));
                if (kind === 'addBot') await makeRoom(tx, room);
                match.command(playerId, kind, data, now);
                await tx.gameAction.create({ data: { ...key, kind, data, version: match.version } });
                await tx.gameAction.deleteMany({ where: { roomId, version: { lt: match.version - ACTION_HISTORY } } });
                // The player has left or the table goes on without an absent one.
                const gone = room.players.filter(({ id }) => !match.game.players.some(player => player.playerId === id));
                if (gone.length) {
                    await tx.roomPlayer.deleteMany({ where: { id: { in: gone.map(({ id }) => id) } } });
                    room.players = room.players.filter(player => !gone.includes(player));
                }
            }
            return { table: await save(tx, room, now, Boolean(command)), playerId };
        });
    }

    // Runs due transitions and notices absent players. A closed connection starts the countdown.
    async refresh(roomId: string, disconnectedId?: string): Promise<Table> {
        return this.db.$transaction(async tx => {
            const now = this.clock();
            const room = await lockRoom(tx, roomId, now);
            const seat = room.players.find(player => player.id === disconnectedId);
            if (seat && !this.isLive(seat.id)) {
                seat.lastSeenAt = new Date(now);
                await tx.roomPlayer.update({ where: { id: seat.id }, data: { lastSeenAt: seat.lastSeenAt } });
            }
            await this.refreshPresence(tx, room, null, now);
            return save(tx, room, now, false);
        });
    }

    // A restart closes every connection. Players get the usual time to come back.
    async recover() {
        const now = new Date(this.clock());
        const active = { expiresAt: { gt: now }, phase: { not: 'finished' } };
        await this.db.roomPlayer.updateMany({ where: { connected: true, room: active }, data: { lastSeenAt: now } });
        // Nobody could play while the server was down, so a turn must not run out at once.
        const soon = new Date(now.getTime() + RECOVERY_DELAY);
        await this.db.game.updateMany({ where: { transitionAt: { lt: soon }, room: active }, data: { transitionAt: soon } });
        const rooms = await this.db.room.findMany({
            where: { ...active, OR: [{ players: { some: { connected: true } } }, { game: { transitionAt: { not: null } } }] },
            select: { id: true },
        });
        return rooms.map(room => room.id);
    }

    async removeExpired() {
        await this.db.room.deleteMany({ where: { expiresAt: { lte: new Date(this.clock()) } } });
    }
}
