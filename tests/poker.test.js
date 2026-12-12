const test = require('node:test');
const assert = require('node:assert/strict');
const OnlineGame = require('../games/poker/PokerGame');
const { Card, Deck } = require('../games/shared/cardsDeck');

function room(mode = 'CLASSIC', seats = 2) {
    const game = new OnlineGame('test', 4);
    for (let idx = 0; idx < seats; idx++) game.addPlayer('seat-' + idx, 'Player ' + idx);
    assert.equal(game.setRoomModes([mode]).success, true);
    return game;
}

function card(suit, rank) {
    return new Card(suit, rank, suit === '♠' && rank === '6');
}

function deal(game, hands) {
    game.cardsPerRound = hands[0].length;
    hands.forEach((hand, idx) => { game.players[idx].hand = hand; });
}

test('only known modes can be selected in the lobby', () => {
    const game = room();
    assert.equal(game.setRoomModes(['constructor', '__proto__']).success, false);
    assert.deepEqual(game.selectedModeKeys, ['CLASSIC']);
});

test('poker keeps stable player IDs private even when sending a hand', () => {
    const game = room();
    assert.deepEqual(game.players.map(p => p.playerId), ['seat-0', 'seat-1']);
    for (const state of [game.getGameState(), game.getGameStateWithHand(0)]) {
        assert.ok(state.players.every(player => !('playerId' in player) && !('hand' in player)));
    }
});

test('poker deals shared cards and rejects starting or joining an active campaign', () => {
    const game = room();
    assert.equal(game.startGame().success, true);
    assert.equal(game.deck instanceof Deck, true);
    assert.equal(game.players[0].hand[0] instanceof Card, true);
    assert.equal(game.startGame().success, false);
    assert.equal(game.addPlayer('third', 'Third').success, false);
});

test('bids respect the phase, seat order, bid range and dealer restriction', () => {
    const game = room();
    assert.equal(game.makeBid(1, 0).success, false);
    game.startGame();
    assert.equal(game.playCard(1, 0).success, false);
    assert.equal(game.makeBid(0, 0).success, false);
    for (const bid of [-1, 2, '0', 0.5, null, NaN]) {
        assert.equal(game.makeBid(1, bid).success, false);
    }
    assert.equal(game.makeBid(1, 0).gameState.currentPlayer, 0);
    assert.equal(game.makeBid(0, 1).success, false);
    assert.equal(game.makeBid(0, 0).gameState.gameState, 'playing');
    assert.equal(game.makeBid(1, 0).success, false);
    assert.equal(game.playCard(0, 0).success, false);
    for (const index of [-1, 1, '0', 0.5, null, NaN]) {
        assert.equal(game.playCard(1, index).success, false);
    }
    assert.equal(game.players[1].hand.length, 1);
});

test('only a valid choice by the joker owner can complete their pending play', () => {
    const game = room('KHAPKI');
    game.startGame();
    const joker = card('♠', '6');
    deal(game, [[card('♦', '8'), card('♥', '7')], [joker, card('♥', '9')]]);
    game.trumpSuit = null;
    const pending = game.playCard(1, 0);
    assert.equal(pending.waitingForJokerChoice, true);
    assert.equal(pending.gameState.waitingForJokerChoice, true);
    assert.equal(game.pendingJoker.card, joker);
    assert.equal(game.pendingJoker.isFirstCard, true);
    assert.equal(game.playCard(1, 0).success, false);
    assert.equal(game.playCard(0, 0).success, false);
    for (const args of [[0, 'low', '♣', 'high'], [1, 'weak', '♣', 'high'],
        [1, 'low', 'x', 'high'], [1, 'low', '♣', null]]) {
        assert.equal(game.chooseJoker(...args).success, false);
    }
    assert.equal(game.pendingJoker.card, joker);
    assert.equal(game.players[1].hand.length, 1);
    assert.equal(game.cardsPlayedThisTrick.length, 0);
    const played = game.chooseJoker(1, 'low', '♣', 'high');
    assert.equal(played.gameState.waitingForJokerChoice, false);
    assert.equal(played.gameState.leadSuit, '♣');
    assert.equal(game.chooseJoker(1, 'high', '♣', 'low').success, false);
    assert.deepEqual(game.players.map(player => player.hand.length), [2, 1]);
});

test('an opening low joker wins on off-suit discards without trumps, leads again and scores in Khapki', () => {
    const game = room('KHAPKI');
    game.startGame();
    deal(game, [[card('♦', '8'), card('♥', '7')], [card('♠', '6'), card('♥', '9')]]);
    game.trumpSuit = null;
    game.playCard(1, 0);
    game.chooseJoker(1, 'low', '♣', 'high');
    const trick = game.playCard(0, 0);
    assert.equal(trick.trickEnded, true);
    assert.equal(trick.gameState.trickCompleted, true);
    assert.equal(trick.gameState.trickLeader, 1);
    assert.deepEqual(trick.gameState.players.map(p => p.tricks), [0, 1]);
    assert.equal(trick.gameState.cardsOnTable.length, 2);
    assert.equal(game.playCard(0, 0).success, false);
    assert.equal(game.endRound().success, false);
    assert.equal(game.clearTrick().success, true);
    assert.equal(game.clearTrick().success, false);
    assert.equal(game.getGameState().trickCompleted, false);
    assert.equal(game.getGameState().jokerCondition, null);
    assert.equal(game.getGameState().cardsOnTable.length, 0);
    assert.equal(game.playCard(0, 0).success, false);
    assert.equal(game.playCard(1, 0).success, true);
    assert.equal(game.playCard(0, 0).roundEnded, true);
    assert.equal(game.clearTrick().success, false);
    const next = game.endRound();
    assert.equal(next.gameState.roundNumber, 2);
    assert.equal(next.gameState.trickCompleted, false);
    assert.equal(next.gameState.waitingForJokerChoice, false);
    assert.deepEqual(next.gameState.players.map(p => p.score), [0, 40]);
    assert.equal(game.endRound().success, false);
    deal(game, [[card('♠', 'A')], [card('♣', 'A')]]);
    game.trumpSuit = '♣';
    game.playCard(0, 0);
    assert.equal(game.playCard(1, 0).roundEnded, true);
    const result = game.endRound();
    assert.equal(result.finished, true);
    assert.equal(result.gameState.gameState, 'finished');
    assert.deepEqual(result.gameState.players.map(p => p.score), [20, 40]);
    assert.equal(game.endRound().success, false);
});

test('a responding high joker wins and a responding low joker leaves the trick to the leader', () => {
    for (const [power, expectedLeader] of [['high', 0], ['low', 1]]) {
        const game = room('MISER');
        game.startGame();
        deal(game, [[card('♠', '6')], [card('♠', 'A')]]);
        game.playCard(1, 0);
        game.playCard(0, 0);
        assert.equal(game.pendingJoker.isFirstCard, false);
        const result = game.chooseJoker(0, power);
        assert.equal(result.roundEnded, true);
        assert.equal(result.gameState.trickLeader, expectedLeader);
        assert.equal(result.gameState.leadSuit, '♠');
        assert.equal(result.gameState.jokerCondition, null);
    }
});

test('an opening low joker keeps the trick until a declared suit card or trump is played', () => {
    const cases = [
        ['high', [card('♠', '7'), card('♦', 'A'), card('♦', '8')], 1],
        ['low', [card('♥', '7'), card('♥', '9'), card('♣', 'A')], 2],
        ['low', [card('♣', 'A'), card('♥', '9'), card('♥', '7')], 0],
        ['high', [card('♣', 'A'), card('♥', '9'), card('♥', '10')], 0],
        ['high', [card('♥', '10'), card('♣', 'A'), card('♥', 'J')], 0],
        ['low', [card('♣', 'A'), card('♥', '10'), card('♥', 'J')], 2],
        ['low', [card('♠', '9'), card('♥', 'K'), card('♥', 'A')], 3],
        ['high', [card('♥', '7'), card('♥', '8'), card('♦', 'A')], 2],
        ['low', [card('♦', '8'), card('♣', '7'), card('♣', 'A')], 3],
    ];
    for (const [demand, replies, expected] of cases) {
        const game = room('KHAPKI', 4);
        game.startGame();
        deal(game, [[replies[2]], [card('♠', '6')], [replies[0]], [replies[1]]]);
        game.trumpSuit = '♣';
        assert.equal(game.playCard(1, 0).waitingForJokerChoice, true);
        assert.equal(game.chooseJoker(1, 'low', '♥', demand).success, true);
        assert.equal(game.playCard(2, 0).success, true);
        assert.equal(game.playCard(3, 0).success, true);
        const result = game.playCard(0, 0);
        assert.equal(result.roundEnded, true);
        assert.equal(result.gameState.trickLeader, expected,
            demand + ' hearts, replies ' + replies.map(c => c.rank + c.suit).join(', '));
    }
});

test('the demanded card is the highest or lowest of the requested suit in each hand', () => {
    const game = room('KHAPKI');
    game.startGame();
    for (const [demand, index] of [['low', 1], ['high', 0]]) {
        const joker = card('♠', '6');
        game.cardsPlayedThisTrick = [{ playerIdx: 1, card: joker }];
        game.leadSuit = '♥';
        game.jokerCondition = { suit: '♥', cardType: demand };
        game.jokerPlayerIdx = 1;
        game.players[0].hand = [card('♥', 'A'), card('♥', 'J'), card('♣', '6')];
        assert.deepEqual(game.getValidCards(game.players[0]), [index]);
    }
});

test('blind hands are hidden until their owner bids', () => {
    const game = room('BLIND');
    game.startGame();
    assert.deepEqual(game.getGameStateWithHand(1).hand, []);
    assert.equal(game.makeBid(1, 0).success, true);
    assert.equal(game.getGameStateWithHand(1).hand.length, 18);
    assert.deepEqual(game.getGameStateWithHand(0).hand, []);
    assert.equal(game.getGameState().hand, undefined);
});

test('round point previews use the active mode and leave total scores alone', () => {
    const cases = [
        ['KHAPKI', 0, 3, 60], ['KHAPKI', 0, 0, 0],
        ['MISER', 0, 0, 20], ['MISER', 0, 2, -20],
        ['CLASSIC', 2, 2, 20], ['NO_TRUMP', 0, 0, 5],
        ['CLASSIC', 1, 3, 3], ['CLASSIC', 3, 1, -20],
        ['BLIND', 0, 0, 10], ['BLIND', 2, 0, -40], ['BLIND', 0, 3, 6],
    ];
    for (const [mode, bid, tricks, expected] of cases) {
        const game = room(mode);
        const player = game.players[0];
        Object.assign(player, { bid, tricks, score: 17 });
        assert.equal(game.roundPointsFor(player), expected);
        assert.equal(player.score, 17);
    }
});
