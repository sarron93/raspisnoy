const crypto = require('node:crypto');
const { Deck, SUITS, TOTAL_CARDS } = require('../shared/cardsDeck');

const GameMode = {
    CLASSIC: { name: '🎯 Классика', hasBidding: true },
    NO_TRUMP: { name: '🃏 Бескозырка', hasBidding: true },
    MISER: { name: '😈 Мизер', hasBidding: false, autoBid: 0 },
    BLIND: { name: '👁️ Слепая', hasBidding: true },
    KHAPKI: { name: '🔥 Хапки', hasBidding: false, autoBid: null },
};
const MODE_KEYS = Object.keys(GameMode);
const JOKER_POWERS = ['high', 'low'];

class OnlineGame {
    constructor(roomId, maxPlayers, shuffleMode = 'uniform') {
        this.roomId = roomId;
        this.gameType = 'poker';
        this.maxPlayers = maxPlayers;
        this.shuffleMode = shuffleMode;
        this.playedCards = [];
        this.players = [];
        this.gameState = 'waiting';
        this.cardsPerRound = 1;
        this.dealerIdx = 0;
        this.modeRoundCount = 0;
        this.currentModeIdx = 0;
        this.actualRounds = 0;
        this.currentTrick = 0;
        this.currentPlayerIdx = 0;
        this.biddingOrder = [];
        this.trickLeaderIdx = 0;
        this.trumpCard = null;
        this.trumpSuit = null;
        this.deck = null;
        this.testMode = false;
        this.selectedModeKeys = [...MODE_KEYS];
        this.resetTrick();
    }

    resetTrick() {
        this.cardsPlayedThisTrick = [];
        this.trickCompleted = false;
        this.leadSuit = null;
        this.pendingJoker = null;
        this.jokerCondition = null;
        this.jokerPlayerIdx = null;
    }

    addPlayer(playerId, name) {
        if (this.gameState !== 'waiting') return { success: false, error: 'Игра уже началась' };
        if (this.players.length >= this.maxPlayers) return { success: false, error: 'Комната заполнена' };
        this.players.push({ playerId, name, hand: [], score: 0, bid: -1, tricks: 0, hasBid: false });
        return { success: true, playerIdx: this.players.length - 1 };
    }

    getCurrentMode() {
        return GameMode[this.selectedModeKeys[this.currentModeIdx]];
    }

    getAvailableModes() {
        return MODE_KEYS.map(key => ({ key, name: GameMode[key].name }));
    }

    setRoomModes(modeKeys) {
        if (this.gameState !== 'waiting') return { success: false, error: 'Нельзя менять режим после старта игры' };
        const keys = Array.isArray(modeKeys) ? modeKeys.filter(key => MODE_KEYS.includes(key)) : [];
        if (!keys.length) return { success: false, error: 'Выберите хотя бы один режим' };
        this.selectedModeKeys = [...new Set(keys)];
        return { success: true };
    }

    getMaxRounds() {
        const playerCount = this.players.length;
        if (this.getCurrentMode() !== GameMode.CLASSIC) return playerCount;
        if (playerCount < 2) return 13;
        if (playerCount === 2) return 11;
        const maxCards = Math.floor(TOTAL_CARDS / playerCount);
        return 2 * (maxCards - 1) + playerCount;
    }

    getCardsPerRound(roundNumber) {
        const playerCount = this.players.length;
        const maxCards = Math.floor(TOTAL_CARDS / playerCount);
        if (this.getCurrentMode() !== GameMode.CLASSIC) return maxCards;
        if (playerCount < 2) return 1;
        if (playerCount === 2) return Math.min(roundNumber + 1, 11 - roundNumber);
        // Classic grows to a full deal, stays there for one deal per player, then descends.
        return Math.min(roundNumber + 1, maxCards, this.getMaxRounds() - roundNumber);
    }

    startGame() {
        if (this.gameState !== 'waiting') return { success: false, error: 'Игра уже началась' };
        if (this.players.length < 2) return { success: false, error: 'Нужно минимум 2 игрока' };
        this.currentModeIdx = 0;
        this.modeRoundCount = 0;
        this.actualRounds = this.getMaxRounds();
        this.startRound();
        return { success: true };
    }

    startRound() {
        const mode = this.getCurrentMode();
        // Cleared tricks are in playedCards. The last trick is still on the table.
        this.deck = Deck.forRound(this.shuffleMode, this.deck,
            this.playedCards.concat(this.cardsPlayedThisTrick.map(play => play.card)));
        this.playedCards = [];
        this.resetTrick();
        this.currentTrick = 0;
        this.trickLeaderIdx = (this.dealerIdx + 1) % this.players.length;
        this.currentPlayerIdx = 0;
        this.biddingOrder = this.players.map((_, i) => (this.trickLeaderIdx + i) % this.players.length);
        this.cardsPerRound = this.getCardsPerRound(this.modeRoundCount);
        this.trumpCard = this.deck.drawTrump();
        if (mode === GameMode.NO_TRUMP || this.trumpCard.suit === '♠') this.trumpCard = null;
        this.trumpSuit = this.trumpCard?.suit ?? null;

        for (const player of this.players) {
            player.hand = [];
            player.bid = -1;
            player.tricks = 0;
            player.hasBid = false;
        }
        this.deck.dealHands(this.players, this.cardsPerRound, this.shuffleMode === 'home' ? this.trickLeaderIdx : 0);
        this.ensureJokerInDeal();

        this.gameState = mode.hasBidding ? 'bidding' : 'playing';
        if (!mode.hasBidding) this.autoAssignBids();
        return this.getGameState();
    }

    autoAssignBids() {
        for (const player of this.players) {
            player.bid = 0;
            player.hasBid = true;
        }
    }

    ensureJokerInDeal() {
        if (!this.testMode) return;
        const jokerIndex = this.deck.cards.findIndex(card => card.isSixSpades);
        if (jokerIndex === -1) return;
        const player = this.players[crypto.randomInt(this.players.length)];
        const swapIndex = crypto.randomInt(player.hand.length);
        const [joker] = this.deck.cards.splice(jokerIndex, 1);
        this.deck.cards.push(player.hand[swapIndex]);
        player.hand[swapIndex] = joker;
    }

    makeBid(playerIdx, bid) {
        if (this.gameState !== 'bidding') return { success: false, error: 'Торговля не активна' };
        if (playerIdx !== this.getCurrentPlayerIdx()) return { success: false, error: 'Сейчас не ваша заявка' };
        if (!Number.isInteger(bid) || bid < 0 || bid > this.cardsPerRound) {
            return { success: false, error: 'Недопустимая заявка' };
        }
        const player = this.players[playerIdx];
        if (player.hasBid) return { success: false, error: 'Заявка уже сделана' };
        if (playerIdx === this.dealerIdx) {
            const totalBid = this.players.reduce((sum, p) => sum + (p.hasBid ? p.bid : 0), 0);
            if (totalBid + bid === this.cardsPerRound) {
                return { success: false, error: 'Сумма не должна равняться количеству карт' };
            }
        }
        player.bid = bid;
        player.hasBid = true;
        if (this.players.every(p => p.hasBid)) this.gameState = 'playing';
        else this.currentPlayerIdx++;
        return { success: true, gameState: this.getGameState() };
    }

    getCurrentPlayerIdx() {
        if (this.gameState === 'bidding') return this.biddingOrder[this.currentPlayerIdx];
        if (this.gameState === 'playing') return (this.trickLeaderIdx + this.cardsPlayedThisTrick.length) % this.players.length;
        return 0;
    }

    getValidCards(player) {
        const hand = player.hand;
        const indices = hand.map((_, i) => i);
        if (!this.cardsPlayedThisTrick.length) return indices;
        const sameSuit = indices.filter(i => !hand[i].isSixSpades && hand[i].suit === this.leadSuit);
        const jokers = indices.filter(i => hand[i].isSixSpades);
        if (this.jokerCondition && this.jokerPlayerIdx !== this.players.indexOf(player)) {
            if (!sameSuit.length) return indices;
            const high = this.jokerCondition.cardType === 'high';
            const requested = sameSuit.reduce((best, i) => {
                const better = high ? hand[i].value > hand[best].value : hand[i].value < hand[best].value;
                return better ? i : best;
            });
            return [requested, ...jokers];
        }
        if (sameSuit.length) return [...sameSuit, ...jokers];
        const trumps = indices.filter(i => !hand[i].isSixSpades && hand[i].suit === this.trumpSuit);
        return trumps.length ? [...trumps, ...jokers] : indices;
    }

    playCard(playerIdx, cardIdx) {
        if (this.gameState !== 'playing') return { success: false, error: 'Розыгрыш не активен' };
        if (this.trickCompleted) return { success: false, error: 'Взятка уже завершена' };
        if (this.pendingJoker) return { success: false, error: 'Ожидается выбор джокера' };
        if (playerIdx !== this.getCurrentPlayerIdx()) return { success: false, error: 'Сейчас не ваш ход!' };
        const player = this.players[playerIdx];
        if (!Number.isInteger(cardIdx) || cardIdx < 0 || cardIdx >= player.hand.length) {
            return { success: false, error: 'Неверная карта' };
        }
        if (!this.getValidCards(player).includes(cardIdx)) {
            return { success: false, error: 'Недопустимый ход! Следуйте масти или бейте козырем.' };
        }

        const [card] = player.hand.splice(cardIdx, 1);
        const isFirstCard = !this.cardsPlayedThisTrick.length;
        if (card.isSixSpades) {
            this.pendingJoker = { playerIdx, card, isFirstCard, needsCondition: isFirstCard };
            return { success: true, gameState: this.getGameState(), waitingForJokerChoice: true };
        }
        if (isFirstCard) this.leadSuit = card.suit;
        return this.placeCard(playerIdx, card);
    }

    chooseJoker(playerIdx, choice, suit, cardType) {
        const pending = this.pendingJoker;
        if (this.gameState !== 'playing' || this.trickCompleted || !pending || pending.playerIdx !== playerIdx) {
            return { success: false, error: 'Сейчас нельзя выбрать джокера' };
        }
        if (!JOKER_POWERS.includes(choice)) return { success: false, error: 'Недопустимая сила джокера' };
        if (pending.isFirstCard) {
            if (!SUITS.includes(suit) || !JOKER_POWERS.includes(cardType)) {
                return { success: false, error: 'Выберите масть и тип карт для джокера' };
            }
            this.jokerCondition = { suit, cardType };
            this.jokerPlayerIdx = playerIdx;
            this.leadSuit = suit;
        }
        pending.card.jokerPower = choice;
        this.pendingJoker = null;
        return this.placeCard(playerIdx, pending.card);
    }

    placeCard(playerIdx, card) {
        this.cardsPlayedThisTrick.push({ playerIdx, card });
        if (this.cardsPlayedThisTrick.length === this.players.length) return this.completeTrick();
        return { success: true, gameState: this.getGameState() };
    }

    determineTrickWinner() {
        const plays = this.cardsPlayedThisTrick;
        const highJoker = plays.find(({ card }) => card.isSixSpades && card.jokerPower !== 'low');
        if (highJoker) return highJoker.playerIdx;
        const ordinary = plays.filter(({ card }) => !card.isSixSpades);
        if (!ordinary.length) return this.trickLeaderIdx;

        let contenders;
        let lowestWins = false;
        if (this.jokerCondition && this.jokerPlayerIdx !== null) {
            const { suit, cardType } = this.jokerCondition;
            lowestWins = cardType === 'low';
            contenders = ordinary.filter(({ card }) =>
                card.suit === suit && (lowestWins ? card.value < 10 : card.value >= 10)
            );
            if (!contenders.length) {
                // Only the declared suit or a trump can beat the opening low joker.
                const eligible = ordinary.find(({ card }) => card.suit === suit || card.suit === this.trumpSuit);
                return eligible?.playerIdx ?? this.jokerPlayerIdx;
            }
        } else {
            const hasTrump = this.leadSuit !== '♠' && ordinary.some(({ card }) => card.suit === this.trumpSuit);
            const winningSuit = hasTrump ? this.trumpSuit : this.leadSuit;
            contenders = ordinary.filter(({ card }) => card.suit === winningSuit);
            if (!contenders.length) return ordinary[0].playerIdx;
        }
        const winner = contenders.reduce((best, play) => {
            const better = lowestWins ? play.card.value < best.card.value : play.card.value > best.card.value;
            return better ? play : best;
        });
        return winner.playerIdx;
    }

    completeTrick() {
        if (this.gameState !== 'playing' || this.trickCompleted || this.cardsPlayedThisTrick.length !== this.players.length) {
            return { success: false, error: 'Нельзя завершить взятку' };
        }
        this.trickCompleted = true;
        this.trickLeaderIdx = this.determineTrickWinner();
        this.players[this.trickLeaderIdx].tricks++;
        this.currentTrick++;
        const gameState = this.getGameState();
        if (this.currentTrick === this.cardsPerRound) return { success: true, gameState, roundEnded: true };
        return { success: true, gameState, trickEnded: true };
    }

    clearTrick() {
        if (this.gameState !== 'playing' || !this.trickCompleted || this.currentTrick === this.cardsPerRound) {
            return { success: false, error: 'Нельзя очистить стол' };
        }
        if (this.shuffleMode === 'home') {
            for (const play of this.cardsPlayedThisTrick) this.playedCards.push(play.card);
        }
        this.resetTrick();
        return { success: true, gameState: this.getGameState() };
    }

    roundPointsFor({ tricks, bid }) {
        const mode = this.getCurrentMode();
        if (mode === GameMode.KHAPKI) return tricks * 20;
        if (mode === GameMode.MISER) return tricks === 0 ? 20 : -10 * tricks;
        let points;
        if (tricks === bid) points = bid === 0 ? 5 : bid * 10;
        else if (tricks > bid) points = tricks;
        else points = -10 * (bid - tricks);
        return mode === GameMode.BLIND ? points * 2 : points;
    }

    endRound() {
        if (this.gameState !== 'playing' || !this.trickCompleted || this.currentTrick !== this.cardsPerRound) {
            return { success: false, error: 'Раунд ещё не завершён' };
        }
        for (const player of this.players) player.score += this.roundPointsFor(player);

        this.modeRoundCount++;
        if (this.modeRoundCount >= this.actualRounds) {
            if (this.currentModeIdx === this.selectedModeKeys.length - 1) {
                this.gameState = 'finished';
                return { success: true, gameState: this.getGameState(), finished: true };
            }
            this.currentModeIdx++;
            this.modeRoundCount = 0;
            this.actualRounds = this.getMaxRounds();
        }
        this.dealerIdx = (this.dealerIdx + 1) % this.players.length;
        return { success: true, gameState: this.startRound() };
    }

    getGameState() {
        return {
            roomId: this.roomId,
            gameType: this.gameType,
            shuffleMode: this.shuffleMode,
            gameState: this.gameState,
            selectedModeKeys: this.selectedModeKeys,
            availableModes: this.getAvailableModes(),
            players: this.players.map((p, idx) => ({
                name: p.name,
                score: p.score,
                bid: p.hasBid ? p.bid : null,
                tricks: p.tricks,
                hasBid: p.hasBid,
                handLength: p.hasBid ? p.hand.length : 0,
                isDealer: idx === this.dealerIdx,
            })),
            currentPlayer: this.gameState === 'bidding' ? this.getCurrentPlayerIdx() : null,
            trickLeader: this.trickLeaderIdx,
            cardsPerRound: this.cardsPerRound,
            trumpSuit: this.trumpSuit,
            mode: this.getCurrentMode().name,
            roundNumber: this.gameState === 'finished' ? this.actualRounds : this.modeRoundCount + 1,
            maxRounds: this.actualRounds,
            modeIdx: this.currentModeIdx + 1,
            totalModes: this.selectedModeKeys.length,
            cardsOnTable: this.cardsPlayedThisTrick.map(({ playerIdx, card }) => ({ playerIdx, card: card.toJSON() })),
            leadSuit: this.leadSuit,
            currentTrick: this.currentTrick,
            testMode: this.testMode,
            jokerCondition: this.jokerCondition,
            jokerPlayerIdx: this.jokerPlayerIdx,
            trickCompleted: this.trickCompleted,
            waitingForJokerChoice: Boolean(this.pendingJoker),
        };
    }

    getGameStateWithHand(playerIdx) {
        const state = this.getGameState();
        const hidden = this.getCurrentMode() === GameMode.BLIND && !this.players[playerIdx]?.hasBid;
        state.hand = hidden ? [] : this.getPlayerHand(playerIdx);
        return state;
    }

    getPlayerHand(playerIdx) {
        return this.players[playerIdx]?.hand.map(card => card.toJSON()) ?? [];
    }
}

module.exports = OnlineGame;
