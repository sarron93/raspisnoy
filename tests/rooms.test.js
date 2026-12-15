const test = require('node:test');
const assert = require('node:assert/strict');
const { Match } = require('../dist/src/match');
const PokerGame = require('../dist/games/poker/PokerGame');
const KozelGame = require('../dist/games/kozel/KozelGame');
const { Card } = require('../dist/games/shared/cardsDeck');

function setup(type = 'poker') {
    const game = type === 'poker' ? new PokerGame('ABC123', 4) : new KozelGame('ABC123');
    game.addPlayer('host', 'Миша');
    game.addPlayer('friend', 'Оля');
    return new Match(game, 1, null);
}

test('the lobby host can leave and the remaining player acquires host controls', () => {
    const match = setup();
    match.game.addPlayer('third', 'Маша');
    assert.throws(() => match.command('friend', 'start', {}, 0), /создателю/);
    match.command('host', 'leave', {}, 0);
    assert.equal(match.view('friend').playerIdx, 0);
    assert.equal(match.view('third').playerIdx, 1);
    match.command('friend', 'start', {}, 0);
    assert.equal(match.view('third').gameState, 'bidding');
});

test('a player can stop a started game, and a bot plays on for the one who leaves it', () => {
    const match = setup();
    match.command('host', 'start', {}, 0);
    match.command('friend', 'pause', {}, 0);
    assert.deepEqual([match.view('host').gamePaused, match.view('host').absence, match.transitionAt], [true, null, null]);
    assert.throws(() => match.command('friend', 'bid', { bid: 0 }, 0), /на паузе/);
    match.command('host', 'unpause', {}, 0);
    match.command('friend', 'bid', { bid: 1 }, 0);

    const { hand } = match.view('friend');
    match.command('friend', 'leave', {}, 0);
    assert.throws(() => match.view('friend'), /место/i);
    const { name, bid, isBot } = match.view('host').players[1];
    assert.deepEqual([name, bid, isBot], ['Оля', 1, true]);
    assert.equal(match.game.players[1].hand.length, hand.length);
});

test('each seat gets only its own cards including during blind bidding', () => {
    const match = setup();
    match.command('host', 'settings', { modeKeys: ['BLIND'] }, 0);
    match.command('host', 'start', {}, 0);
    assert.deepEqual(match.view('friend').hand, []);
    match.command('friend', 'bid', { bid: 2 }, 0);
    assert.equal(match.view('friend').hand.length, 18);
    assert.deepEqual(match.view('host').hand, []);
    assert.ok(match.view('host').players.every(p => !('playerId' in p || 'hand' in p || 'tokenHash' in p)));
    assert.throws(() => match.view('stranger'), /место/i);
});

test('a pending joker is private and a stored deadline advances the round exactly once', () => {
    const match = setup();
    match.command('host', 'start', {}, 0);
    match.command('friend', 'bid', { bid: 0 }, 0);
    match.command('host', 'bid', { bid: 0 }, 0);
    match.game.players[1].hand = [new Card('♠', '6', true)];
    match.game.players[0].hand = [new Card('♥', '7')];
    match.game.trumpSuit = null;
    match.command('friend', 'play', { cardIdx: 0 }, 0);
    assert.equal(match.view('friend').pendingJoker.isFirstCard, true);
    assert.equal(match.view('host').pendingJoker, undefined);
    match.command('friend', 'joker', { choice: 'low', suit: '♦' }, 0);
    match.command('host', 'play', { cardIdx: 0 }, 1000);
    const state = match.view('host');
    assert.equal(state.transitionAt, 6000);
    assert.equal(state.roundFinished.playersScores[1].tricks, 1);
    match.advance(5999);
    assert.equal(match.view('host').roundNumber, 1);
    match.offline.add('friend');
    match.advance(6100);
    assert.equal(match.view('host').gamePaused, true);
    assert.equal(match.view('host').roundNumber, 1);
    match.offline.clear();
    match.advance(6200);
    match.advance(6300);
    assert.equal(match.view('host').roundNumber, 2);
    assert.equal(match.view('host').hand.length, 2);
    assert.equal(match.view('host').roundFinished, null);
});

test('Kozel preserves seats, penalties and scores across the round break', () => {
    const match = setup('kozel');
    match.command('host', 'start', {}, 0);
    assert.throws(() => match.command('host', 'bid', { bid: 0 }, 0), /другой игры/);
    for (let round = 1; round <= 2; round++) {
        for (let i = 0; i < 36; i++) {
            match.command(i % 2 ? 'friend' : 'host', 'play',
                { action: i % 2 ? 'discard' : 'attack', cardIdx: [0] }, 0);
        }
        const state = match.view('friend');
        assert.equal(state.players[1].penalties, 6 * round);
        if (round === 1) {
            assert.equal(state.gameState, 'roundEnd');
            match.command('friend', 'continue', {}, 0);
            assert.equal(match.view('friend').isReady, true);
            assert.equal(match.view('host').gameState, 'roundEnd');
            match.command('host', 'continue', {}, 0);
        } else {
            assert.equal(state.gameState, 'finished');
        }
    }
});

test('the final poker snapshot keeps the last round number and clears the countdown', () => {
    const match = setup();
    match.command('host', 'settings', { modeKeys: ['KHAPKI'] }, 0);
    match.command('host', 'start', {}, 0);
    const game = match.game;
    game.modeRoundCount = 1;
    game.currentTrick = game.cardsPerRound;
    game.trickCompleted = true;
    match.transitionAt = new Date(5000);
    match.advance(5000);
    const end = match.view('host');
    assert.equal(end.gameState, 'finished');
    assert.equal(end.roundNumber, end.maxRounds);
    assert.equal(end.transitionAt, null);
    assert.equal(end.roundFinished, null);
});
