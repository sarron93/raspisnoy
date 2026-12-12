import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Prisma, PrismaClient } from '@prisma/client';
import PokerGame from '../games/poker/PokerGame';
import KozelGame from '../games/kozel/KozelGame';
import { restoreGame, serializeGame } from '../games/shared/gameSnapshot';
import { checkResult, invalidSession, Match, RequestError } from './match';

type Tx = Prisma.TransactionClient;
type Entry = {
    playerName: string;
    gameType: 'poker' | 'kozel';
    maxPlayers: number;
    testMode: boolean;
    shuffleMode: 'uniform' | 'home';
};
export type Command = { kind: string; version: number; actionId: string; data: Prisma.InputJsonObject };

const ROOM_TTL = 24 * 60 * 60 * 1000;
const OFFLINE_AFTER = 90_000;
const HEARTBEAT = 15_000;

function entry(data: Record<string, unknown>): Entry {
    const playerName = typeof data.playerName === 'string' ? data.playerName.trim() : '';
    if (!playerName || playerName.length > 20) {
        throw new RequestError(400, 'invalid_name', 'Введите имя длиной от 1 до 20 символов');
    }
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
    return { playerName, gameType, maxPlayers, shuffleMode, testMode: gameType === 'poker' && data.testMode === true };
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
    return { match, players: room.players, roomId, version, expiresAt: room.expiresAt.getTime() };
}

type LockedRoom = Awaited<ReturnType<typeof lockRoom>>;

async function refreshPresence(tx: Tx, room: LockedRoom, visitorId: string, now: number) {
    const { match, players } = room;
    const waiting = match.game.gameState === 'waiting';
    const expired: string[] = [];
    for (const seat of players) {
        const visiting = seat.id === visitorId;
        const age = now - seat.lastSeenAt.getTime();
        const online = visiting || age < OFFLINE_AFTER;
        if (!online && waiting) {
            expired.push(seat.id);
            continue;
        }
        if (!online) match.offline.add(seat.id);
        const changed = seat.connected !== online;
        if (changed || (visiting && age >= HEARTBEAT)) {
            await tx.roomPlayer.update({
                where: { id: seat.id },
                data: { connected: online, lastSeenAt: visiting ? new Date(now) : undefined },
            });
            if (changed) match.version++;
        }
    }
    if (expired.length) {
        await tx.roomPlayer.deleteMany({ where: { id: { in: expired } } });
        match.game.players = match.game.players.filter(player => !expired.includes(player.playerId));
        match.version++;
    }
    match.advance(now);
}

async function save(tx: Tx, room: LockedRoom, now: number, activity: boolean) {
    const { match, roomId } = room;
    if (match.version === room.version) return;
    if (match.game.players.length === 0) {
        await tx.room.delete({ where: { id: roomId } });
        return;
    }
    const phase = match.game.gameState;
    if (activity) room.expiresAt = now + ROOM_TTL;
    await tx.room.update({
        where: { id: roomId },
        data: {
            phase,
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
    constructor(private db: PrismaClient, private clock: () => number = Date.now) {}

    async lobby() {
        const now = this.clock();
        const live = new Date(now - OFFLINE_AFTER);
        const active = { expiresAt: { gt: new Date(now) }, phase: { not: 'finished' } };
        const online = { lastSeenAt: { gt: live } };
        const [waiting, activeRooms, totalPlayersConnected] = await Promise.all([
            this.db.room.findMany({
                where: { ...active, phase: 'waiting', players: { some: online } },
                orderBy: { createdAt: 'asc' },
                select: {
                    id: true, gameType: true, maxPlayers: true, testMode: true, shuffleMode: true,
                    _count: { select: { players: { where: online } } },
                },
            }),
            this.db.room.count({ where: { ...active, OR: [{ phase: { not: 'waiting' } }, { players: { some: online } }] } }),
            this.db.roomPlayer.count({ where: { ...online, room: active } }),
        ]);
        const rooms = waiting.map(({ id, gameType, maxPlayers, testMode, shuffleMode, _count }) => ({
            roomId: id, gameType, maxPlayers, testMode, shuffleMode,
            playerCount: _count.players, hasSpace: _count.players < maxPlayers,
        })).sort((a, b) => b.playerCount - a.playerCount);
        return { rooms, stats: { activeRooms, totalPlayersConnected } };
    }

    async enter(tokenHash: string, data: Record<string, unknown>, id?: string) {
        const options = entry(data);
        return this.db.$transaction(async tx => {
            // A retry after a lost response must not create another room or take a second seat.
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${tokenHash}, 0))`;
            const existing = await tx.roomPlayer.findUnique({ where: { tokenHash } });
            const now = this.clock();
            const playerId = existing?.id ?? randomUUID();
            const roomId = existing?.roomId ?? id ?? randomBytes(3).toString('hex').toUpperCase();
            const seat = { id: playerId, tokenHash, lastSeenAt: new Date(now) };
            let match: Match;
            let expiresAt = now + ROOM_TTL;
            if (!existing && !id) {
                const game = options.gameType === 'kozel'
                    ? new KozelGame(roomId, options.shuffleMode)
                    : new PokerGame(roomId, options.maxPlayers, options.shuffleMode);
                if (game instanceof PokerGame) game.testMode = options.testMode;
                checkResult(game.addPlayer(playerId, options.playerName));
                match = new Match(game, 1, null);
                await tx.room.create({ data: {
                    id: roomId, gameType: options.gameType, maxPlayers: options.maxPlayers,
                    testMode: options.testMode, shuffleMode: options.shuffleMode, expiresAt: new Date(expiresAt),
                    players: { create: seat }, game: { create: { state: serializeGame(game) } },
                } });
            } else {
                if (id && id !== roomId) throw invalidSession();
                const room = await lockRoom(tx, roomId, now);
                match = room.match;
                if (match.game.gameType !== options.gameType) {
                    throw new RequestError(422, 'wrong_game', 'Эта комната создана для другой игры');
                }
                await refreshPresence(tx, room, playerId, now);
                if (!existing) {
                    checkResult(match.game.addPlayer(playerId, options.playerName));
                    await tx.roomPlayer.create({ data: { ...seat, roomId } });
                    match.version++;
                }
                await save(tx, room, now, !existing);
                expiresAt = room.expiresAt;
            }
            const state = { ...match.view(playerId), expiresAt };
            return { roomId, playerIdx: state.playerIdx, state };
        });
    }

    // Most polls require one indexed query and no snapshot decoding, locks or writes.
    private async unchanged(roomId: string, hash: string, version: number, now: number) {
        const rows = await this.db.$queryRaw`
            SELECT 1 FROM games g
            JOIN rooms r ON r.id = g.room_id
            JOIN room_players p ON p.room_id = g.room_id
            WHERE g.room_id = ${roomId} AND g.version = ${version}
              AND r.expires_at > ${new Date(now)}
              AND p.token_hash = ${hash} AND p.connected AND p.last_seen_at > ${new Date(now - HEARTBEAT)}
              AND (g.transition_at IS NULL OR g.transition_at > ${new Date(now)} OR EXISTS (
                  SELECT 1 FROM room_players away WHERE away.room_id = g.room_id AND NOT away.connected
              ))
              AND NOT EXISTS (
                  SELECT 1 FROM room_players other WHERE other.room_id = g.room_id
                  AND other.connected AND other.last_seen_at <= ${new Date(now - OFFLINE_AFTER)}
              )`;
        return Array.isArray(rows) && rows.length === 1;
    }

    async state(roomId: string, hash: string, version?: number) {
        if (version !== undefined && await this.unchanged(roomId, hash, version, this.clock())) return null;
        return this.access(roomId, hash, version);
    }

    async act(roomId: string, hash: string, command: Command) {
        return this.access(roomId, hash, undefined, command);
    }

    private async access(roomId: string, hash: string, knownVersion?: number, command?: Command) {
        return this.db.$transaction(async tx => {
            const now = this.clock();
            const room = await lockRoom(tx, roomId, now);
            const seat = room.players.find(player => player.tokenHash === hash);
            if (!seat) throw invalidSession();
            await refreshPresence(tx, room, seat.id, now);
            const { match } = room;

            if (command) {
                const { kind, version, actionId, data } = command;
                const key = { roomId, playerId: seat.id, actionId };
                const previous = await tx.gameAction.findUnique({ where: { roomId_playerId_actionId: key } });
                if (previous) {
                    if (kind !== previous.kind || !isDeepStrictEqual(data, previous.data)) {
                        throw new RequestError(409, 'action_conflict', 'Идентификатор команды уже использован');
                    }
                    await save(tx, room, now, false);
                    return { ...match.view(seat.id), expiresAt: room.expiresAt };
                }
                if (version !== match.version) {
                    throw new RequestError(409, 'stale_state', 'Состояние стола изменилось. Обновите ход.');
                }
                match.command(seat.id, kind, data, now);
                await tx.gameAction.create({ data: { ...key, kind, data, version: match.version } });
                if (kind === 'leave') await tx.roomPlayer.delete({ where: { id: seat.id } });
            }
            await save(tx, room, now, Boolean(command));
            if (command?.kind === 'leave' || knownVersion === match.version) return null;
            return { ...match.view(seat.id), expiresAt: room.expiresAt };
        });
    }

    async removeExpired() {
        await this.db.room.deleteMany({ where: { expiresAt: { lte: new Date(this.clock()) } } });
    }
}
