import PokerGame from '../games/poker/PokerGame';
import KozelGame from '../games/kozel/KozelGame';

export class RequestError extends Error {
    constructor(public status: number, public code: string, message: string) {
        super(message);
    }
}

export type Engine = PokerGame | KozelGame;
export type CommandData = Record<string, unknown>;
type Result = { success: boolean; error?: string; trickEnded?: boolean; roundEnded?: boolean };

export function checkResult(result: Result) {
    if (!result.success) throw new RequestError(422, 'invalid_move', result.error || 'Недопустимый ход');
}

export function invalidSession() {
    return new RequestError(401, 'invalid_session', 'Место в комнате больше недоступно.');
}

export class Match {
    readonly offline = new Set<string>();

    constructor(public game: Engine, public version: number, public transitionAt: Date | null) {}

    get paused() {
        return this.offline.size > 0 && this.game.gameState !== 'waiting' && this.game.gameState !== 'finished';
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
                ...player, isConnected: !this.offline.has(game.players[index].playerId),
            })),
            gamePaused: this.paused,
            version: this.version,
            transitionAt: this.transitionAt?.getTime() ?? null,
            roundFinished: this.roundFinished(),
            pendingJoker: pending?.playerIdx === idx
                ? { card: pending.card.toJSON(), isFirstCard: pending.isFirstCard }
                : undefined,
        };
    }

    // Called while the room row is locked. A restart or two simultaneous polls
    // must not deal the next round twice.
    advance(now: number) {
        if (this.paused || !this.transitionAt || this.transitionAt.getTime() > now) return;
        const game = this.game;
        if (!(game instanceof PokerGame)) throw new Error('Unexpected timed transition');
        checkResult(game.currentTrick === game.cardsPerRound ? game.endRound() : game.clearTrick());
        this.transitionAt = null;
        this.version++;
    }

    command(id: string, kind: string, data: CommandData, now: number) {
        const idx = this.playerIndex(id);
        if (this.paused) throw new RequestError(409, 'paused', 'Ждём возвращения игрока');
        if ((kind === 'start' || kind === 'settings') && idx !== 0) {
            throw new RequestError(403, 'not_host', 'Доступно только создателю комнаты');
        }

        const game = this.game;
        if (kind === 'leave') {
            if (game.gameState !== 'waiting') {
                throw new RequestError(422, 'already_started', 'Игра уже началась');
            }
            game.players.splice(idx, 1);
            this.version++;
            return;
        }

        const result = this.play(idx, kind, data);
        checkResult(result);
        if (game instanceof PokerGame) {
            if (result.roundEnded) this.transitionAt = new Date(now + 5000);
            else if (result.trickEnded) this.transitionAt = new Date(now + 3000);
        }
        this.version++;
    }

    private play(idx: number, kind: string, data: CommandData): Result {
        const game = this.game;
        if (kind === 'start') return game.startGame();
        if (game instanceof PokerGame) {
            switch (kind) {
                case 'settings': return game.setRoomModes(data.modeKeys);
                case 'bid': return game.makeBid(idx, data.bid);
                case 'play': return game.playCard(idx, data.cardIdx);
                case 'joker': return game.chooseJoker(idx, data.choice, data.suit, data.cardType);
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
                case 'continue': return game.confirmRoundEnd();
            }
        }
        throw new RequestError(422, 'wrong_game', 'Команда другой игры');
    }
}
