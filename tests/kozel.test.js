const test = require('node:test');
const assert = require('node:assert/strict');
const KozelGame = require('../games/kozel/KozelGame');
const { Card } = require('../games/shared/cardsDeck');

function startGame() {
    const game = new KozelGame('table');
    game.addPlayer('first', 'A');
    game.addPlayer('second', 'B');
    game.startGame();
    return game;
}

test('Kozel keeps stable player IDs private even when sending a hand', () => {
    const game = startGame();
    assert.deepEqual(game.players.map(p => p.playerId), ['first', 'second']);
    for (const state of [game.getGameState(), game.getGameStateWithHand(0)]) {
        assert.ok(state.players.every(player => !('playerId' in player) && !('hand' in player)));
    }
});

test('a rejected multi-card move leaves the same cards at the same hand positions', () => {
    const game = startGame();
    const hand = [
        new Card('♥', '7'), new Card('♦', '8'), new Card('♣', '9'), new Card('♠', '10'),
    ];
    game.players[0].hand = [...hand];
    assert.equal(game.playCard(0, [0, 2], 'attack').success, false);
    assert.deepEqual(game.players[0].hand, hand);
});

test('retrying start cannot reset a Kozel game in progress', () => {
    const game = startGame();
    assert.ok(game.playCard(0, [0], 'attack').success);
    assert.equal(game.startGame().success, false);
    assert.equal(game.getGameState().cardsOnTable.length, 1);
});

test('when both seats hold a combination, only the one to move may declare it', () => {
    const game = startGame();
    game.players[0].hand = ['7', '8', '9', 'J'].map(rank => new Card('♥', rank));
    game.players[1].hand = ['7', '8', '9', 'J'].map(rank => new Card('♦', rank));
    assert.equal('combos' in game.getGameState(), false);
    assert.deepEqual(game.getGameStateWithHand(0).combos, ['hammer']);
    assert.deepEqual(game.getGameStateWithHand(1).combos, []);
    assert.equal(game.playCombo(1, 'hammer').success, false);
    game.players[0].hand[0] = new Card('♣', '7');
    assert.deepEqual(game.getGameStateWithHand(0).combos, []);
    assert.deepEqual(game.getGameStateWithHand(1).combos, ['hammer']);
});

test('the table receives the actual deal number after continuing a Kozel game', () => {
    const game = startGame();
    assert.equal(game.getGameState().roundNumber, 1);
    game.gameState = 'roundEnd';
    game.roundSummary = { roundPoints: [80, 40] };
    assert.ok(game.confirmRoundEnd().success);
    assert.equal(game.getGameStateWithHand(1).roundNumber, 2);
});
