const test = require('node:test');
const assert = require('node:assert/strict');
const PokerGame = require('../games/poker/PokerGame');
const KozelGame = require('../games/kozel/KozelGame');
const { Card, Deck } = require('../games/shared/cardsDeck');
const { serializeGame, restoreGame } = require('../games/shared/gameSnapshot');

function seated(game) {
    game.addPlayer('first', 'A');
    game.addPlayer('second', 'B');
    return game;
}

function reload(game) {
    const snapshot = serializeGame(game);
    const stored = JSON.parse(JSON.stringify(snapshot));
    assert.deepEqual(stored, snapshot);
    const restored = restoreGame(stored);
    assert.deepEqual(restored.getGameState(), game.getGameState());
    assert.deepEqual(serializeGame(restored), stored);
    return restored;
}

test('unknown game types cannot be loaded as another engine', () => {
    assert.throws(() => restoreGame({ gameType: 'unknown', roomId: 'room' }), TypeError);
});

test('a saved lobby keeps the seat identity without credentials or references to live players', () => {
    for (const game of [new PokerGame('poker', 3), new KozelGame('kozel')]) {
        game.addPlayer('first', 'A');
        game.players[0].resumeToken = 'secret';
        const saved = serializeGame(game);
        assert.equal(Object.getPrototypeOf(saved), Object.prototype);
        assert.equal(saved.players[0].playerId, 'first');
        assert.ok(!JSON.stringify(saved).includes('secret'));

        game.players[0].name = 'B';
        const copy = restoreGame(saved);
        assert.equal(copy.players[0].name, 'A');
        assert.equal(copy.addPlayer('next', 'B').playerIdx, 1);
        assert.equal(copy.startGame().success, true);
        assert.equal(saved.players.length, 1);
        assert.equal(saved.deck, null);
    }
});

test('blind bidding and the selected mode order survive loading between poker actions', () => {
    let game = seated(new PokerGame('poker', 2));
    game.setRoomModes(['BLIND', 'KHAPKI']);
    game.testMode = true;
    game = reload(game);
    assert.equal(game.testMode, true);
    assert.equal(game.startGame().success, true);

    for (const dealer of [0, 1]) {
        const leader = 1 - dealer;
        game = reload(game);
        assert.deepEqual(game.getGameStateWithHand(leader).hand, []);
        assert.equal(game.makeBid(leader, 0).success, true);
        game = reload(game);
        assert.equal(game.getGameStateWithHand(leader).hand.length, 18);
        assert.deepEqual(game.getGameStateWithHand(dealer).hand, []);
        assert.equal(game.makeBid(dealer, 18).success, false);
        assert.equal(game.makeBid(dealer, 0).success, true);

        for (let trick = 0; trick < 18; trick++) {
            for (let turn = 0; turn < 2; turn++) {
                game = reload(game);
                const idx = game.getCurrentPlayerIdx();
                const [cardIdx] = game.getValidCards(game.players[idx]);
                const play = game.playCard(idx, cardIdx);
                assert.equal(play.success, true);
                if (play.waitingForJokerChoice) {
                    game = reload(game);
                    assert.equal(game.chooseJoker(idx, 'high', '♣', 'high').success, true);
                }
            }
            game = reload(game);
            assert.equal(game.currentTrick, trick + 1);
            if (trick < 17) assert.equal(game.clearTrick().success, true);
        }
        assert.equal(game.endRound().success, true);
    }
    game = reload(game);
    assert.equal(game.getGameState().modeIdx, 2);
    assert.equal(game.roundPointsFor({ tricks: 1 }), 20);
    assert.equal(game.gameState, 'playing');
    assert.deepEqual(game.players.map(p => p.hasBid), [true, true]);
});

test('a pending low joker can lead and win after reload, counting once in Khapki', () => {
    let game = seated(new PokerGame('table', 2));
    game.setRoomModes(['KHAPKI']);
    game.startGame();
    game.cardsPerRound = 1;
    game.trumpSuit = null;
    game.players[1].hand = [new Card('♠', '6', true)];
    game.players[0].hand = [new Card('♥', '7')];
    assert.equal(game.playCard(1, 0).waitingForJokerChoice, true);
    game = reload(game);
    assert.ok(game.pendingJoker.card instanceof Card);
    assert.equal(game.chooseJoker(0, 'low', '♦', 'high').success, false);
    assert.equal(game.chooseJoker(1, 'low', '♦', 'high').success, true);
    game = reload(game);
    assert.equal(game.cardsPlayedThisTrick[0].card.jokerPower, 'low');
    assert.equal(game.playCard(0, 0).roundEnded, true);
    game = reload(game);
    assert.equal(game.endRound().success, true);
    game = reload(game);
    assert.deepEqual(game.players.map(p => p.score), [0, 20]);
    assert.equal(game.endRound().success, false);
});

test('Kozel restores a multi-card defense, the previous trick and the original draw order', () => {
    let game = seated(new KozelGame('kozel'));
    game.startGame();
    game.players[0].hand = [new Card('♣', '7'), new Card('♣', '8')];
    game.players[1].hand = [new Card('♣', 'K'), new Card('♣', 'A')];
    const draws = game.deck.cards.slice(-8).reverse();
    assert.equal(game.playCard(0, [0, 1]).success, true);
    game = reload(game);
    assert.ok(game.trumpCard instanceof Card);
    assert.ok(game.deck instanceof Deck);
    assert.equal(game.kozelAttackSuit, '♣');
    assert.equal(game.playCard(1, [0, 1], 'beat').success, true);
    game = reload(game);
    assert.equal(game.lastTrick.winnerIdx, 1);
    assert.deepEqual(game.lastTrick.cards.map(entry => entry.isDefense), [false, false, true, true]);
    assert.deepEqual(game.players[1].hand, [draws[0], draws[2], draws[4], draws[6]]);
    assert.deepEqual(game.players[0].hand, [draws[1], draws[3], draws[5], draws[7]]);
    assert.ok(game.captured[1].every(card => card instanceof Card));
    assert.equal(game.captured[1].length, 4);
    assert.equal(game.playCard(1, 0).success, true);
    assert.equal(game.lastTrick, null);
});

test('Kozel counts all captured cards, carries penalties forward and finishes after reloading every turn', () => {
    let game = seated(new KozelGame('kozel'));
    game.startGame();
    for (let round = 1; round <= 2; round++) {
        for (let trick = 0; trick < 18; trick++) {
            assert.equal(game.playCard(0, 0).success, true);
            game = reload(game);
            assert.equal(game.playCard(1, 0, 'discard').success, true);
            game = reload(game);
            assert.equal(game.getGameState().cardsOnTable.length, 1);
        }
        assert.deepEqual(game.roundSummary.roundPoints, [120, 0]);
        assert.deepEqual(game.penalties, [0, 6 * round]);
        assert.equal(game.players[1].score, -6 * round);
        if (round === 1) {
            assert.equal(game.gameState, 'roundEnd');
            assert.equal(game.confirmRoundEnd().success, true);
            game = reload(game);
            assert.equal(game.roundNumber, 2);
            assert.equal(game.roundSummary, null);
        }
    }
    assert.equal(game.gameState, 'finished');
    assert.equal(game.confirmRoundEnd().success, false);
});
