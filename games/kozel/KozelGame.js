const { Deck } = require('../shared/cardsDeck');

const KOZEL_CARD_POINTS = { 'A': 11, '10': 10, 'K': 4, 'Q': 3, 'J': 2, '9': 0, '8': 0, '7': 0, '6': 0 };

// Старшинство для перебивания в "Козле": 6 < 7 < 8 < 9 < В(=J) < Д(=Q) < К < 10 < Т(=A)
const KOZEL_RANK_ORDER = { '6': 0, '7': 1, '8': 2, '9': 3, 'J': 4, 'Q': 5, 'K': 6, '10': 7, 'A': 8 };

const KOZEL_PENALTY_TARGET = 12;

function getKozelPenalty(points) {
    // 0 очков → +6
    // меньше 31 → +4
    // меньше 60 → +2
    // 60+ → 0
    if (points === 0) return 6;
    if (points < 31) return 4;
    if (points < 60) return 2;
    return 0;
}

class KozelGame {
    constructor(roomId, shuffleMode = 'uniform') {
        this.roomId = roomId;
        this.gameType = 'kozel';
        this.maxPlayers = 2;
        this.shuffleMode = shuffleMode;
        this.turnLimit = null;

        this.players = [];
        this.roundNumber = 0;
        this.gameState = 'waiting';

        this.dealerIdx = 0;
        this.firstPlayerIdx = 0;
        this.currentPlayerIdx = 0;

        this.deck = null;
        this.trumpSuit = null;
        this.trumpCard = null;

        // Текущие карты на столе:
        // - tableAttack: массив атакующих карт
        // - tableDefense: массив отвечающих карт (в порядке защиты)
        this.tableAttack = [];
        this.tableDefense = [];

        // Считанная масть атаки для проверки "ходить по мастям".
        // Если атаковали 6♠, она заменяет любую карту, поэтому для отбоя
        // нужно знать, во что она "превращалась" атакующей мастью.
        this.kozelAttackSuit = null;

        // captured: какие карты взял игрок (для подсчета очков карты)
        this.captured = [[], []];

        this.roundPoints = [0, 0];
        this.penalties = [0, 0]; // накопленные штрафные очки
        this.eggsMultiplier = 1; // множитель "яиц" (60-60)
        this.lastTrick = null; // последняя взятка — хранится до начала следующей атаки
        this.roundSummary = null; // итоги кона — хранится, пока оба не нажмут "продолжить"
        this.readyPlayers = []; // кто уже готов к следующему кону
    }

    addPlayer(playerId, name) {
        if (this.gameState !== 'waiting') return { success: false, error: 'Игра уже началась' };
        if (this.players.length >= 2) return { success: false, error: 'В Козле только 2 игрока' };

        this.players.push({
            playerId,
            name,
            hand: [],
            score: 0,
            bid: 0,
            tricks: 0,
            hasBid: true,
            bot: false,
        });

        return { success: true, playerIdx: this.players.length - 1 };
    }

    startGame() {
        if (this.gameState !== 'waiting') return { success: false, error: 'Игра уже началась' };
        if (this.players.length !== 2) return { success: false, error: 'Для Козла нужно ровно 2 игрока' };

        this.penalties = [0, 0];
        this.eggsMultiplier = 1;
        this.dealerIdx = 0;
        this.firstPlayerIdx = 0;

        this.gameState = 'playing';
        this.startRound();
        return { success: true };
    }

    startRound() {
        this.roundNumber++;
        this.deck = Deck.forRound(this.shuffleMode, this.deck, this.captured.flat());

        this.tableAttack = [];
        this.tableDefense = [];
        this.kozelAttackSuit = null;
        this.lastTrick = null;
        this.captured = [[], []];
        this.roundPoints = [0, 0];

        this.players.forEach((p) => {
            p.hand = [];
            p.tricks = 0;
        });

        // В "Козле" козырь берём из колоды, но не вынимаем его:
        // чтобы 6♠ (джокер) точно участвовала в раздаче.
        this.trumpCard = this.deck.drawTrump();
        this.trumpSuit = this.trumpCard ? this.trumpCard.suit : null;

        // Правило: если козырем становится пика — играется бескозырка (козырей нет)
        if (this.trumpSuit === '♠') this.trumpSuit = null;

        // Раздача: по 4 карты каждому
        const firstSeat = this.shuffleMode === 'home' ? (this.dealerIdx + 1) % this.players.length : 0;
        this.deck.dealHands(this.players, 4, firstSeat);

        this.currentPlayerIdx = this.firstPlayerIdx;
    }

    getCurrentPlayerIdx() {
        return this.currentPlayerIdx;
    }

    // Made for a bot and when the time is up: the lowest card, or the cheapest cards
    // that beat the attack. Combinations are never declared.
    autoMove() {
        const { hand } = this.players[this.currentPlayerIdx];
        const strength = i => hand[i].isSixSpades ? 100
            : KOZEL_RANK_ORDER[hand[i].rank] + (hand[i].suit === this.trumpSuit ? 0.5 : 0);
        const total = set => set.reduce((sum, i) => sum + strength(i), 0);
        const order = hand.map((_, i) => i).sort((a, b) => strength(a) - strength(b));
        const attack = this.tableAttack;
        if (!attack.length) return this.playCard(this.currentPlayerIdx, order.slice(0, 1), 'attack');

        const beating = this.getMoves(this.currentPlayerIdx).sort((a, b) => total(a) - total(b))[0];
        return this.playCard(this.currentPlayerIdx, beating ?? order.slice(0, attack.length), beating ? 'beat' : 'discard');
    }

    // Every set of cards that may attack an empty table or beat the cards on it,
    // as positions in the hand. Any other answer to an attack is a discard.
    getMoves(playerIdx) {
        if (this.gameState !== 'playing' || playerIdx !== this.currentPlayerIdx) return [];
        const { hand } = this.players[playerIdx];
        const attack = this.tableAttack;
        /** @type {number[][]} */
        const none = [[]];
        return hand.reduce((sets, _, i) => sets.concat(sets.map(set => [...set, i])), none).filter(set => {
            const cards = set.map(i => hand[i]);
            if (!attack.length) return cards.length > 0 && this.isOneSuit(cards);
            return cards.length === attack.length && this.canBeatAll(attack, cards);
        });
    }

    // 6♠ goes with any suit.
    isOneSuit(cards) {
        return new Set(cards.filter(card => !card.isSixSpades).map(card => card.suit)).size <= 1;
    }

    canBeat(attackCard, defendCard) {
        // 6♠ (джокер) бьёт всё
        if (defendCard.isSixSpades) return true;

        // Если атаковали пиками — перебить можно ТОЛЬКО пиками
        if (attackCard.suit === '♠') {
            return defendCard.suit === '♠' &&
                KOZEL_RANK_ORDER[defendCard.rank] > KOZEL_RANK_ORDER[attackCard.rank];
        }

        // Перебивание картой той же масти старшего достоинства
        if (defendCard.suit === attackCard.suit) {
            return KOZEL_RANK_ORDER[defendCard.rank] > KOZEL_RANK_ORDER[attackCard.rank];
        }

        // Перебивание козырем
        if (this.trumpSuit && defendCard.suit === this.trumpSuit) {
            // Если атаковали козырем — нужно старше (по старшинству козырей)
            if (attackCard.suit === this.trumpSuit) {
                return KOZEL_RANK_ORDER[defendCard.rank] > KOZEL_RANK_ORDER[attackCard.rank];
            }
            // Если атаковали не козырем — любой козырь бьёт
            return true;
        }

        return false;
    }

    // cardIdx can be a single card index or an array of indices.
    /** @param {string | null} [action] */
    playCard(playerIdx, cardIdx, action = null) {
        if (this.gameState !== 'playing') return { success: false, error: 'Игра не активна' };
        if (playerIdx !== this.currentPlayerIdx) return { success: false, error: 'Сейчас не ваш ход!' };

        const player = this.players[playerIdx];
        if (!player) return { success: false, error: 'Игрок не найден' };

        const cardIdxs = Array.isArray(cardIdx) ? cardIdx : [cardIdx];
        if (cardIdxs.length === 0) return { success: false, error: 'Нужно выбрать карту' };
        const selected = new Set(cardIdxs);
        if (selected.size !== cardIdxs.length || cardIdxs.some(i => !Number.isInteger(i) || i < 0 || i >= player.hand.length)) {
            return { success: false, error: 'Неверные карты' };
        }
        const sortedIdxs = [...cardIdxs].sort((a, b) => b - a);
        const pickedCards = sortedIdxs.map(i => player.hand[i]);

        // --- АТАКА ---
        if (this.tableAttack.length === 0) {
            // Ход в Козле: не-Joker карты атаки должны быть одной масти.
            if (!this.isOneSuit(pickedCards)) {
                return { success: false, error: 'В Козле ходить надо картами одной масти' };
            }
            const attackSuit = pickedCards.find(card => !card.isSixSpades)?.suit ?? '♠';

            player.hand = player.hand.filter((_, idx) => !selected.has(idx));
            this.kozelAttackSuit = attackSuit;
            this.lastTrick = null; // новая атака — скрываем предыдущую взятку
            this.tableAttack = pickedCards.map((card) => ({ playerIdx, card }));

            // Второй игрок отвечает
            this.currentPlayerIdx = (playerIdx + 1) % 2;
            return { success: true, gameState: this.getGameState() };
        }

        // --- ЗАЩИТА ---
        // В этой версии защитник делает ход одним сообщением:
        // выбирает ровно столько карт, сколько атаковали.
        if (this.tableDefense.length !== 0) {
            return { success: false, error: 'Защита уже сделана' };
        }

        if (pickedCards.length !== this.tableAttack.length) {
            return { success: false, error: 'Нужно отбить ровно столько карт, сколько атаковали' };
        }

        const attackerIdx = this.tableAttack[0]?.playerIdx ?? ((playerIdx + 1) % 2);
        const defenseCards = pickedCards;
        const actionNorm = action || 'discard';
        if (!['beat', 'discard'].includes(actionNorm)) return { success: false, error: 'Неверное действие защиты' };

        const beatPossible = actionNorm === 'beat' ? this.canBeatAll(this.tableAttack, defenseCards) : false;

        if (actionNorm === 'beat' && !beatPossible) {
            return { success: false, error: 'Отбить выбранными картами нельзя' };
        }

        player.hand = player.hand.filter((_, idx) => !selected.has(idx));
        this.tableDefense = defenseCards.map((card) => ({ playerIdx, card }));

        const isDefenseBeat = beatPossible && actionNorm === 'beat';
        const winnerIdx = isDefenseBeat ? playerIdx : attackerIdx;
        const pile = [...this.tableAttack, ...this.tableDefense].map((x) => x.card);

        this.captured[winnerIdx].push(...pile);
        this.players[winnerIdx].tricks += 1;

        this.finishTrick(winnerIdx, isDefenseBeat);
        return { success: true, gameState: this.getGameState(), trickEnded: true };
    }

    // Проверка: есть ли у игрока молотка (4 карты одной масти, 6♠ — джокер любой масти)
    hasHammer(playerIdx) {
        const hand = this.players[playerIdx]?.hand || [];
        if (hand.length < 4) return false;
        const jokerCount = hand.filter(c => c.isSixSpades).length;
        const nonJokers = hand.filter(c => !c.isSixSpades);
        for (const suit of ['♠', '♥', '♦', '♣']) {
            if (nonJokers.filter(c => c.suit === suit).length + jokerCount >= 4) return true;
        }
        return false;
    }

    // Проверка: есть ли у игрока москва (сумма очков ≥ 41, 6♠ считается как туз = 11)
    hasMoscow(playerIdx) {
        const hand = this.players[playerIdx]?.hand || [];
        if (hand.length < 4) return false;
        const total = hand.reduce((sum, c) => sum + (c.isSixSpades ? 11 : (KOZEL_CARD_POINTS[c.rank] || 0)), 0);
        return total >= 41;
    }

    comboBlocked(playerIdx) {
        if (this.gameState !== 'playing' || this.tableAttack.length || playerIdx === this.currentPlayerIdx) return false;
        if (!this.hasHammer(playerIdx) && !this.hasMoscow(playerIdx)) return false;
        return this.hasHammer(this.currentPlayerIdx) || this.hasMoscow(this.currentPlayerIdx);
    }

    // Комбинации, которые игрок может объявить сейчас
    getCombos(playerIdx) {
        if (this.gameState !== 'playing' || this.comboBlocked(playerIdx)) return [];
        return [
            ...(this.hasHammer(playerIdx) ? ['hammer'] : []),
            ...(this.hasMoscow(playerIdx) ? ['moscow'] : []),
        ];
    }

    // Играть комбинацию (молотка или москва) — можно вне очереди
    playCombo(playerIdx, comboType) {
        if (this.gameState !== 'playing') return { success: false, error: 'Игра не активна' };
        if (!['hammer', 'moscow'].includes(comboType)) return { success: false, error: 'Неизвестная комбинация' };
        const player = this.players[playerIdx];
        if (!player) return { success: false, error: 'Игрок не найден' };

        const hasCombo = comboType === 'hammer' ? this.hasHammer(playerIdx) : this.hasMoscow(playerIdx);
        if (!hasCombo) {
            const name = comboType === 'hammer' ? 'молотки' : 'москвы';
            return { success: false, error: `У вас нет ${name}` };
        }

        const opponentIdx = (playerIdx + 1) % 2;

        // Если стол пустой и сейчас не мой ход — проверяем приоритет
        if (this.comboBlocked(playerIdx)) {
            return { success: false, error: 'У соперника приоритет: его ход и у него тоже есть комбинация' };
        }

        // Возвращаем все карты со стола владельцам
        this.tableAttack.forEach(({ playerIdx: pIdx, card }) => {
            this.players[pIdx].hand.push(card);
        });
        this.tableDefense.forEach(({ playerIdx: pIdx, card }) => {
            this.players[pIdx].hand.push(card);
        });
        this.tableAttack = [];
        this.tableDefense = [];

        // Все карты игрока идут на стол как атака
        const comboCards = [...player.hand];
        player.hand = [];

        // Определяем масть атаки (для логики джокера в защите)
        if (comboType === 'hammer') {
            const nonJokers = comboCards.filter(c => !c.isSixSpades);
            this.kozelAttackSuit = nonJokers.length > 0 ? nonJokers[0].suit : '♠';
        } else {
            this.kozelAttackSuit = null; // москва — смешанные масти
        }

        this.lastTrick = null; // новая атака комбо — скрываем предыдущую взятку
        this.tableAttack = comboCards.map(card => ({ playerIdx, card }));
        this.currentPlayerIdx = opponentIdx;

        return { success: true, gameState: this.getGameState(), comboPlayed: comboType };
    }

    canBeatAll(attackEntries, defenseCards) {
        // Нормализуем карты атаки:
        // - если атаковали 6♠, считаем её подменой на старшую карту 'A' атакующей масти.
        const attackSuit = this.kozelAttackSuit || '♠';
        const attackCardsNorm = attackEntries.map(({ card }) => {
            if (card.isSixSpades) {
                return { suit: attackSuit, rank: 'A', isSixSpades: false };
            }
            return { suit: card.suit, rank: card.rank, isSixSpades: false };
        });

        if (attackCardsNorm.length !== defenseCards.length) return false;

        const n = attackCardsNorm.length;
        const used = Array(n).fill(false);

        // Бэктрекинг: ищем перестановку защитных карт, которая бьёт все атакующие.
        const dfs = (attackIdx) => {
            if (attackIdx >= n) return true;
            for (let defendIdx = 0; defendIdx < n; defendIdx++) {
                if (used[defendIdx]) continue;
                const defendCard = defenseCards[defendIdx];
                if (this.canBeat(attackCardsNorm[attackIdx], defendCard)) {
                    used[defendIdx] = true;
                    if (dfs(attackIdx + 1)) return true;
                    used[defendIdx] = false;
                }
            }
            return false;
        };

        return dfs(0);
    }

    finishTrick(winnerIdx, isDefenseBeat = false) {
        // Сохраняем последнюю взятку: защитные карты только если отбились (не скинули)
        this.lastTrick = {
            cards: [
                ...this.tableAttack.map(e => ({ ...e, isDefense: false })),
                ...(isDefenseBeat ? this.tableDefense.map(e => ({ ...e, isDefense: true })) : []),
            ],
            winnerIdx,
            winnerName: this.players[winnerIdx]?.name || '',
        };
        this.tableAttack = [];
        this.tableDefense = [];
        this.kozelAttackSuit = null;

        // Добор после взятки: по очереди (по одной карте), начиная со взявшего
        // Это гарантирует, что у обоих будет одинаковое количество карт
        const loserIdx = (winnerIdx + 1) % 2;
        const needed = [
            Math.max(0, 4 - this.players[winnerIdx].hand.length),
            Math.max(0, 4 - this.players[loserIdx].hand.length),
        ];
        for (let i = 0; i < Math.max(needed[0], needed[1]); i++) {
            if (i < needed[0] && this.deck.cards.length > 0) {
                this.players[winnerIdx].hand.push(this.deck.deal());
            }
            if (i < needed[1] && this.deck.cards.length > 0) {
                this.players[loserIdx].hand.push(this.deck.deal());
            }
        }

        this.currentPlayerIdx = winnerIdx;
        this.firstPlayerIdx = winnerIdx;

        // Если рука пустая и в колоде нет карт — конец кона
        if (this.players.every((p) => p.hand.length === 0) && this.deck.cards.length === 0) {
            this.endRound();
        }
    }

    endRound() {
        // Подсчет очков карт по правилам козла
        this.roundPoints = this.captured.map((cards) =>
            cards.reduce((sum, c) => sum + (KOZEL_CARD_POINTS[c.rank] || 0), 0)
        );

        const p0Penalty = getKozelPenalty(this.roundPoints[0]) * this.eggsMultiplier;
        const p1Penalty = getKozelPenalty(this.roundPoints[1]) * this.eggsMultiplier;

        this.penalties[0] += p0Penalty;
        this.penalties[1] += p1Penalty;

        this.players.forEach((player, idx) => {
            // JSON не различает 0 и -0, поэтому нулевой счёт сразу записываем как 0.
            player.score = 0 - this.penalties[idx];
        });

        const isEggs = this.roundPoints[0] === 60 && this.roundPoints[1] === 60;
        if (isEggs) {
            this.eggsMultiplier = 2;
        } else {
            this.eggsMultiplier = 1;
        }

        const isFinished = this.penalties[0] >= KOZEL_PENALTY_TARGET || this.penalties[1] >= KOZEL_PENALTY_TARGET;

        // Сохраняем итоги кона для отображения
        this.roundSummary = {
            roundPoints: [...this.roundPoints],
            penalties: [p0Penalty, p1Penalty],
            totalPenalties: [...this.penalties],
            playerNames: this.players.map(p => p.name),
            isEggs,
            isFinished,
            eggsMultiplier: this.eggsMultiplier,
        };

        if (isFinished) {
            this.gameState = 'finished';
            return;
        }

        // Ждём подтверждения игрока перед запуском нового кона
        this.gameState = 'roundEnd';
    }

    // Nobody closes the summary for the other player. A bot is always ready.
    allReady() {
        return this.players.every((player, idx) => player.bot || this.readyPlayers.includes(idx));
    }

    setReady(playerIdx) {
        if (this.gameState !== 'roundEnd') return { success: false, error: 'Не время' };
        if (!this.readyPlayers.includes(playerIdx)) this.readyPlayers.push(playerIdx);
        return this.allReady() ? this.confirmRoundEnd() : { success: true };
    }

    confirmRoundEnd() {
        if (this.gameState !== 'roundEnd') return { success: false, error: 'Не время' };

        const loserIdx = this.roundSummary.roundPoints[0] >= this.roundSummary.roundPoints[1] ? 1 : 0;
        this.dealerIdx = loserIdx;
        this.roundSummary = null;
        this.readyPlayers = [];
        this.gameState = 'playing';
        this.startRound();
        return { success: true, gameState: this.getGameState() };
    }

    getGameState() {
        const p0Tricks = this.players[0]?.tricks || 0;
        const p1Tricks = this.players[1]?.tricks || 0;

        return {
            roomId: this.roomId,
            gameType: 'kozel',
            shuffleMode: this.shuffleMode,
            gameState: this.gameState,
            selectedModeKeys: [],
            availableModes: [],
            players: this.players.map((p, idx) => ({
                name: p.name,
                score: p.score,
                bid: null,
                tricks: p.tricks,
                hasBid: true,
                handLength: p.hand.length,
                isDealer: idx === this.dealerIdx,
                penalties: this.penalties[idx],
            })),
            currentPlayer: this.currentPlayerIdx,
            trickLeader: this.currentPlayerIdx,
            cardsPerRound: 4,
            trumpSuit: this.trumpSuit,
            mode: '🐐 Козел 1×1',
            roundNumber: this.roundNumber,
            maxRounds: 1,
            modeIdx: 1,
            totalModes: 1,
            cardsOnTable: (() => {
                if (this.tableAttack.length > 0 || this.tableDefense.length > 0) {
                    return [
                        ...this.tableAttack.map(({ playerIdx, card }) => ({ playerIdx, card: card.toJSON(), isDefense: false })),
                        ...this.tableDefense.map(({ playerIdx, card }) => ({ playerIdx, card: card.toJSON(), isDefense: true })),
                    ];
                }
                if (this.lastTrick) {
                    return this.lastTrick.cards.map(({ playerIdx, card, isDefense }) => ({
                        playerIdx,
                        card: card.toJSON(),
                        isDefense,
                        trickComplete: true,
                    }));
                }
                return [];
            })(),
            lastTrickWinner: this.lastTrick ? { idx: this.lastTrick.winnerIdx, name: this.lastTrick.winnerName } : null,
            leadSuit: this.tableAttack[0]?.card?.suit || null,
            currentTrick: p0Tricks + p1Tricks,
            testMode: false,
            jokerCondition: null,
            kozel: {
                penalties: this.penalties,
                roundPoints: this.roundPoints,
                eggsMultiplier: this.eggsMultiplier,
                deckCount: this.deck?.cards?.length || 0,
            },
            roundSummary: this.roundSummary || null,
        };
    }

    getGameStateWithHand(playerIdx) {
        const state = this.getGameState();
        state.moves = this.getMoves(playerIdx);
        state.combos = this.getCombos(playerIdx);
        state.isReady = this.readyPlayers.includes(playerIdx);
        state.hand = this.players[playerIdx]?.hand?.map((c) => c.toJSON()) || [];
        return state;
    }
}

module.exports = KozelGame;

