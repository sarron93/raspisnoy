const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Card, Deck } = require('../games/shared/cardsDeck');
const PokerGame = require('../games/poker/PokerGame');
const KozelGame = require('../games/kozel/KozelGame');
const { serializeGame, restoreGame } = require('../games/shared/gameSnapshot');

function start(game) {
    game.addPlayer('a', 'Анна');
    game.addPlayer('b', 'Борис');
    assert.ok(game.startGame().success);
    return game;
}

function reload(game) {
    return restoreGame(JSON.parse(JSON.stringify(serializeGame(game))));
}

function checkPack(game) {
    const cards = [...game.deck.cards, ...game.players.flatMap(p => p.hand)];
    assert.equal(cards.length, 36);
    assert.equal(new Set(cards.map(card => card.rank + card.suit)).size, 36);
    assert.equal(cards.filter(card => card.isSixSpades).length, 1);
    assert.ok(cards.every(card => card instanceof Card && card.jokerPower === null));
}

test('default shuffle draws once per remaining position and permits a card to stay in place', t => {
    const calls = [];
    t.mock.method(crypto, 'randomInt', limit => { calls.push(limit); return limit - 1; });
    const deck = new Deck();
    assert.deepEqual(calls, Array.from({ length: 35 }, (_, i) => 36 - i));
    assert.deepEqual(deck.deal(), new Card('♣', 'A'));
    assert.deepEqual(deck.deal(), new Card('♣', 'K'));
});

test('home shuffle preserves packet order and interleaves both halves before cutting', t => {
    let bit = 0;
    t.mock.method(crypto, 'randomInt', limit => {
        if (limit === 6) return 5; // Take six cards per packet.
        if (limit === 2 && bit < 36) return ++bit % 2; // Interleave on the first riffle.
        return 0; // Subsequent riffles keep the order, then cut one card.
    });
    const game = start(new KozelGame('k', 'home'));
    const [dealer, next] = game.players;
    assert.deepEqual(next.hand.slice(0, 2), [new Card('♣', '9'), new Card('♦', 'J')]);
    assert.deepEqual(dealer.hand.slice(0, 2), [new Card('♠', 'J'), new Card('♠', '10')]);
});

test('home shuffle cuts the deck and deals to the seat after the dealer in both games', t => {
    // Single-card packets reverse the order. The riffles leave it alone, then one card is cut.
    t.mock.method(crypto, 'randomInt', () => 0);
    for (const game of [new PokerGame('p', 2, 'home'), new KozelGame('k', 'home')]) {
        start(game);
        assert.equal(game.getGameStateWithHand(0).shuffleMode, 'home');
        assert.deepEqual(game.players[1].hand[0], new Card('♣', 'A'));
        assert.deepEqual(game.players[0].hand[0], new Card('♠', '6', true));
        checkPack(game);
    }
});

test('home poker returns each trick exactly once, clears joker power and preserves the stock after a reload', () => {
    let game = new PokerGame('p', 2, 'home');
    game.testMode = true;
    start(game);
    for (let round = 1; round <= 3; round++) {
        checkPack(game);
        assert.ok(game.players.some(player => player.hand.some(c => c.isSixSpades)));
        for (let i = 0; i < 2; i++) assert.ok(game.makeBid(game.getCurrentPlayerIdx(), 0).success);
        for (let trick = 0; trick < round; trick++) {
            for (let i = 0; i < 2; i++) {
                const idx = game.getCurrentPlayerIdx();
                const played = game.playCard(idx, game.getValidCards(game.players[idx])[0]);
                assert.ok(played.success);
                if (played.waitingForJokerChoice) {
                    game = reload(game);
                    assert.ok(game.chooseJoker(idx, 'low', '♥', 'high').success);
                }
            }
            if (trick < round - 1) assert.ok(game.clearTrick().success);
            game = reload(game);
            assert.equal(game.getGameState().shuffleMode, 'home');
            assert.ok(!('playedCards' in game.getGameStateWithHand(0)));
        }
        const stock = [...game.deck.cards];
        const lastTrick = game.cardsPlayedThisTrick.map(play => play.card);
        assert.ok(game.endRound().success);
        const next = [...game.deck.cards, ...game.players.flatMap(p => p.hand)];
        assert.ok(stock.every(card => next.includes(card)));
        assert.ok(lastTrick.every(card => next.includes(card)));
        checkPack(game);
    }
});

test('home Kozel recycles the captured cards, including discarded cards hidden from the table', () => {
    const game = start(new KozelGame('k', 'home'));
    for (let trick = 0; trick < 18; trick++) {
        assert.ok(game.playCard(0, 0).success);
        assert.ok(game.playCard(1, 0, 'discard').success);
    }
    const saved = reload(game);
    const captured = saved.captured.flat();
    assert.equal(captured.length, 36);
    assert.ok(saved.confirmRoundEnd().success);
    checkPack(saved);
    const next = [...saved.deck.cards, ...saved.players.flatMap(p => p.hand)];
    assert.ok(captured.every(card => next.includes(card)));
});

test('old snapshots keep their exact hands and draw order and default to uniform next round', () => {
    for (const game of [start(new PokerGame('p', 2)), start(new KozelGame('k'))]) {
        const old = serializeGame(game);
        delete old.shuffleMode;
        delete old.playedCards;
        const restored = restoreGame(old);
        assert.equal(restored.getGameState().shuffleMode, 'uniform');
        assert.deepEqual(restored.deck.cards, game.deck.cards);
        assert.deepEqual(restored.players, game.players);
    }
});
