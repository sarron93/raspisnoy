import { randomUUID } from 'node:crypto';
import PokerGame from '../games/poker/PokerGame';
import KozelGame from '../games/kozel/KozelGame';

export class RequestError extends Error {
    constructor(public status: number, public code: string, message: string) {
        super(message);
    }
}

export type Engine = PokerGame | KozelGame;
export type CommandData = Record<string, unknown>;
type Result = { success: boolean; error?: string };

export function checkResult(result: Result) {
    if (!result.success) throw new RequestError(422, 'invalid_move', result.error || 'Недопустимый ход');
}

export function invalidSession() {
    return new RequestError(401, 'invalid_session', 'Место в комнате больше недоступно.');
}

export function seatTaken() {
    return new RequestError(409, 'seat_taken', 'Это место уже занято');
}

const BOT_NAMES = ['Борис', 'Стасик', 'Мишаня'];
const TRICK_DELAY = 3000;
const ROUND_DELAY = 5000;
const BOT_DELAY = 1500;

export class Match {
    readonly offline = new Set<string>();

    constructor(public game: Engine, public version: number, public transitionAt: Date | null) {}

    get started() {
        return this.game.gameState !== 'waiting' && this.game.gameState !== 'finished';
    }

    get paused() {
        return this.started && (this.game.onPause || this.absentIdx >= 0);
    }

    // The first player the table waits for. A bot plays for an absent player without a pause.
    private get absentIdx() {
        return this.game.players.findIndex(player => this.offline.has(player.playerId) && !player.bot);
    }

    // The creator decides what to do without an absent player, or the next one at the table.
    private get deciderIdx() {
        return this.game.players.findIndex(player => !this.offline.has(player.playerId) && !player.bot);
    }

    // Every change of the table restarts the countdown to the next automatic step.
    touch(now: number) {
        const delay = this.stepDelay();
        this.transitionAt = delay === null ? null : new Date(now + delay);
        this.version++;
    }

    private stepDelay() {
        const game = this.game;
        if (this.paused || !['bidding', 'playing', 'roundEnd'].includes(game.gameState)) return null;
        if (game instanceof PokerGame && game.trickCompleted) {
            return game.currentTrick === game.cardsPerRound ? ROUND_DELAY : TRICK_DELAY;
        }
        const limit = game.turnLimit ? game.turnLimit * 1000 : null;
        // A bot may take a seat after the other player has already read the summary.
        if (game instanceof KozelGame && game.gameState === 'roundEnd') return game.allReady() ? BOT_DELAY : limit;
        if (!game.players[game.getCurrentPlayerIdx()].bot) return limit;
        // The previous trick of Kozel stays on the table until the next attack.
        return game instanceof KozelGame && game.lastTrick ? TRICK_DELAY : BOT_DELAY;
    }

    // A player who comes back takes the seat from the bot.
    setPresence(id: string, online: boolean) {
        if (!online) {
            this.offline.add(id);
            return;
        }
        const player = this.game.players.find(({ playerId }) => playerId === id);
        if (player) player.bot = false;
    }

    // The newcomer plays on with the cards and the score of the seat.
    takeSeat(seatId: string, playerId: string, name: string) {
        const player = this.game.players[this.playerIndex(seatId)];
        Object.assign(player, { playerId, name, bot: false });
        this.offline.delete(seatId);
    }

    private playerIndex(id: string) {
        const idx = this.game.players.findIndex(player => player.playerId === id);
        if (idx < 0) throw invalidSession();
        return idx;
    }

    private roundFinished() {
        const game = this.game;
        if (!(game instanceof PokerGame) || !this.transitionAt || game.currentTrick !== game.cardsPerRound) {
            return null;
        }
        return {
            roundNumber: game.modeRoundCount + 1,
            totalRounds: game.actualRounds,
            isLast: game.modeRoundCount + 1 >= game.actualRounds && game.currentModeIdx === game.selectedModeKeys.length - 1,
            modeKey: game.selectedModeKeys[game.currentModeIdx],
            playersScores: game.players.map(player => ({
                name: player.name, tricks: player.tricks, bid: player.bid, points: game.roundPointsFor(player),
            })),
        };
    }

    view(id: string) {
        const idx = this.playerIndex(id);
        const game = this.game;
        const state = game.getGameStateWithHand(idx);
        const pending = game instanceof PokerGame ? game.pendingJoker : null;
        return {
            ...state,
            playerIdx: idx,
            players: state.players.map((player, index) => ({
                ...player, isConnected: !this.offline.has(game.players[index].playerId), isBot: game.players[index].bot,
            })),
            gamePaused: this.paused,
            absence: this.paused && this.absentIdx >= 0 ? {
                playerIdx: this.absentIdx,
                canDecide: this.deciderIdx === idx,
                canRemove: game instanceof PokerGame && game.players.length > 2,
            } : null,
            turnLimit: game.turnLimit ?? null,
            maxPlayers: game.maxPlayers,
            version: this.version,
            transitionAt: this.transitionAt?.getTime() ?? null,
            roundFinished: this.roundFinished(),
            pendingJoker: pending?.playerIdx === idx
                ? { card: pending.card.toJSON(), isFirstCard: pending.isFirstCard }
                : undefined,
        };
    }

    // Called while the room row is locked. A restart or two simultaneous requests
    // must not deal the next round twice.
    advance(now: number) {
        if (this.paused || !this.transitionAt || this.transitionAt.getTime() > now) return;
        checkResult(this.step());
        this.touch(now);
    }

    private step(): Result {
        const game = this.game;
        if (game instanceof KozelGame) return game.gameState === 'roundEnd' ? game.confirmRoundEnd() : game.autoMove();
        if (!game.trickCompleted) return game.autoMove();
        return game.currentTrick === game.cardsPerRound ? game.endRound() : game.clearTrick();
    }

    private replaceAbsent(idx: number, data: CommandData): Result {
        const game = this.game;
        if (!this.paused || this.absentIdx < 0 || data.playerIdx !== this.absentIdx) return { success: false, error: 'Игрок уже вернулся' };
        if (idx !== this.deciderIdx) throw new RequestError(403, 'not_host', 'Доступно только создателю комнаты');
        const absent = game.players[this.absentIdx];
        if (data.choice === 'bot') {
            absent.bot = true;
            return { success: true };
        }
        if (data.choice !== 'remove' || !(game instanceof PokerGame)) return { success: false, error: 'Неизвестный выбор' };
        return game.removePlayer(this.absentIdx);
    }

    // The seat stays at the table and a bot plays on with its cards and score.
    // A new id cuts the person off from it.
    private giveSeatToBot(idx: number) {
        Object.assign(this.game.players[idx], { playerId: randomUUID(), bot: true });
    }

    private setPause(onPause: boolean): Result {
        if (!this.started) return { success: false, error: 'Сейчас паузу поставить нельзя' };
        this.game.onPause = onPause;
        return { success: true };
    }

    private addBot(): Result {
        const { players } = this.game;
        const name = BOT_NAMES.find(name => !players.some(player => player.bot && player.name === name))!;
        const result = this.game.addPlayer(randomUUID(), name);
        if (result.success) players[players.length - 1].bot = true;
        return result;
    }

    private removeBot(playerIdx: unknown): Result {
        const { players, gameState } = this.game;
        const idx = players.findIndex((player, index) => index === playerIdx && player.bot);
        if (gameState !== 'waiting' || idx < 0) return { success: false, error: 'Бота уже нет за столом' };
        players.splice(idx, 1);
        return { success: true };
    }

    command(id: string, kind: string, data: CommandData, now: number) {
        const idx = this.playerIndex(id);
        if (this.paused && !['absent', 'pause', 'unpause', 'leave'].includes(kind)) throw new RequestError(409, 'paused', 'Игра на паузе');
        if (['start', 'settings', 'addBot', 'removeBot'].includes(kind) && idx !== 0) {
            throw new RequestError(403, 'not_host', 'Доступно только создателю комнаты');
        }

        const game = this.game;
        if (kind === 'leave') {
            if (game.gameState === 'finished') throw new RequestError(422, 'finished', 'Партия уже закончилась');
            if (this.started) this.giveSeatToBot(idx);
            else this.leaveWaitingRoom(idx);
        } else {
            checkResult(kind === 'absent' ? this.replaceAbsent(idx, data) : this.play(idx, kind, data));
        }
        this.touch(now);
    }

    private leaveWaitingRoom(idx: number) {
        const { players } = this.game;
        players.splice(idx, 1);
        // The first player is the creator of the room, so it must be a person.
        const next = players.findIndex(player => !player.bot);
        if (next > 0) players.unshift(...players.splice(next, 1));
    }

    private play(idx: number, kind: string, data: CommandData): Result {
        const game = this.game;
        if (kind === 'start') return game.startGame();
        if (kind === 'pause' || kind === 'unpause') return this.setPause(kind === 'pause');
        if (kind === 'addBot') return this.addBot();
        if (kind === 'removeBot') return this.removeBot(data.playerIdx);
        if (game instanceof PokerGame) {
            switch (kind) {
                case 'settings': return game.setRoomModes(data.modeKeys);
                case 'bid': return game.makeBid(idx, data.bid);
                case 'play': return game.playCard(idx, data.cardIdx);
                case 'joker': return game.chooseJoker(idx, data.choice, data.suit);
            }
        } else {
            switch (kind) {
                case 'play': {
                    if (data.action != null && typeof data.action !== 'string') {
                        throw new RequestError(422, 'invalid_move', 'Неверное действие');
                    }
                    return game.playCard(idx, data.cardIdx, data.action);
                }
                case 'combo': return game.playCombo(idx, data.comboType);
                case 'continue': return game.setReady(idx);
            }
        }
        throw new RequestError(422, 'wrong_game', 'Команда другой игры');
    }
}
