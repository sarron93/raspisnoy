const test = require('node:test');
const assert = require('node:assert/strict');
const { Match } = require('../dist/src/match');
const PokerGame = require('../dist/games/poker/PokerGame');
const KozelGame = require('../dist/games/kozel/KozelGame');
const { restoreGame, serializeGame } = require('../dist/games/shared/gameSnapshot');
const { pokerWinner, pokerPoints, kozelBeaten, kozelPenalty, checkCards, sum } = require('./helpers/referee');

const MODES = ['CLASSIC', 'MISER', 'NO_TRUMP', 'BLIND', 'KHAPKI'];
const CLASSIC_CARDS = {
    2: [1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1],
    3: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 12, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    4: [1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 9, 8, 7, 6, 5, 4, 3, 2, 1],
};
const pick = list => list[Math.floor(Math.random() * list.length)];
const upTo = count => Array.from({ length: count }, (_, index) => index);

// Like the server, loads the saved game anew for every command and every step of the clock.
class Table {
    constructor(type, seats, shuffle = 'uniform') {
        const game = type === 'kozel' ? new KozelGame('ABC123', shuffle) : new PokerGame('ABC123', seats, shuffle);
        this.ids = upTo(seats).map(idx => 'player-' + idx);
        this.ids.forEach((id, idx) => game.addPlayer(id, 'Игрок ' + idx));
        this.match = new Match(game, 1, null);
        this.offline = new Set();
        this.now = 0;
        this.act(this.ids[0], 'start');
    }

    get game() { return this.match.game; }
    get finished() { return this.game.gameState === 'finished'; }
    // Seats change when a player is removed.
    get seated() { return this.game.players.map(player => player.playerId); }
    views() { return this.seated.map(id => this.match.view(id)); }
    act(id, kind, data = {}) {
        this.load();
        this.match.command(id, kind, data, this.now);
    }

    load() {
        const { game, version, transitionAt } = this.match;
        this.match = new Match(restoreGame(JSON.parse(JSON.stringify(serializeGame(game)))), version, transitionAt);
        for (const id of this.seated) this.match.setPresence(id, !this.offline.has(id));
    }

    // Moves the clock to the next automatic step.
    wait() {
        assert.ok(this.match.transitionAt, 'the table is stuck');
        this.now = this.match.transitionAt.getTime();
        this.load();
        this.match.advance(this.now);
    }

    // One step: a move of somebody at the table, or the pause before the next trick, round or bot move.
    step() {
        for (const id of this.seated) {
            if (this.offline.has(id)) continue;
            const move = chooseMove(this.match.view(id));
            if (move) return this.act(id, ...move);
        }
        this.wait();
    }

    playUntil(condition, watch = () => {}) {
        for (let steps = 0; !condition(); steps++) {
            assert.ok(steps < 20000, 'the game does not end');
            this.step();
            watch();
        }
    }

    disconnect(idx) {
        this.offline.add(this.ids[idx]);
        this.load();
        this.match.touch(this.now);
    }

    connect(idx) {
        this.offline.delete(this.ids[idx]);
        this.load();
        this.match.touch(this.now);
    }
}

// Plays any move the server allows, knowing only what a player sees.
function chooseMove(view) {
    const { gameState, hand, playerIdx, currentPlayer } = view;
    if (view.gamePaused) return null;
    if (view.gameType === 'kozel') {
        if (gameState === 'roundEnd') return view.isReady ? null : ['continue'];
        if (gameState !== 'playing') return null;
        // Two combinations can be declared over each other without end, so a player sometimes lets one pass.
        if (view.combos.length && Math.random() < 0.5) return ['combo', { comboType: pick(view.combos) }];
        if (currentPlayer !== playerIdx) return null;
        const attack = view.cardsOnTable.filter(entry => !entry.trickComplete).length;
        if (view.moves.length) return ['play', { cardIdx: pick(view.moves), action: attack ? 'beat' : 'attack' }];
        return ['play', { cardIdx: upTo(hand.length).slice(0, attack), action: 'discard' }];
    }
    if (view.pendingJoker) return ['joker', { choice: pick(['high', 'low']), suit: pick(['♠', '♥', '♦', '♣']) }];
    if (gameState === 'bidding') {
        return currentPlayer === playerIdx
            ? ['bid', { bid: pick(upTo(view.cardsPerRound + 1).filter(bid => bid !== view.forbiddenBid)) }] : null;
    }
    if (gameState !== 'playing' || view.trickCompleted || view.waitingForJokerChoice) return null;
    const turn = (view.trickLeader + view.cardsOnTable.length) % view.players.length;
    return turn === playerIdx ? ['play', { cardIdx: pick(view.validCards) }] : null;
}

// Checks every trick and counts the points of every round apart from the game.
function pokerReferee(table) {
    const rounds = [];
    let totals = table.views()[0].players.map(player => player.score);
    let version = 0;
    return {
        rounds,
        watch() {
            if (table.match.version === version) return;
            version = table.match.version;
            const views = table.views();
            const [view] = views;
            checkCards(views);
            for (const { modeKey, gameState, players, playerIdx, hand } of views) {
                if (modeKey === 'BLIND' && gameState === 'bidding' && !players[playerIdx].hasBid) assert.deepEqual(hand, []);
            }
            assert.deepEqual(view.players.map(player => player.score), totals);
            if (view.gameState !== 'playing' || !view.trickCompleted) return;
            assert.equal(view.trickLeader, pokerWinner(view), JSON.stringify(view.cardsOnTable));
            if (!view.roundFinished) return;
            const { modeKey, cardsPerRound, players } = view;
            assert.equal(sum(players.map(player => player.tricks)), cardsPerRound);
            if (!['MISER', 'KHAPKI'].includes(modeKey)) assert.notEqual(sum(players.map(player => player.bid)), cardsPerRound);
            const points = players.map(player => pokerPoints(modeKey, player));
            assert.deepEqual(view.roundFinished.playersScores.map(player => player.points), points);
            totals = totals.map((total, idx) => total + points[idx]);
            rounds.push({ modeKey, cards: cardsPerRound, dealer: players.findIndex(player => player.isDealer) });
        },
        total: () => totals,
    };
}

for (const seats of [2, 3, 4]) {
    for (const shuffle of ['uniform', 'home']) {
        test(`poker for ${seats} with the ${shuffle} shuffle is played through all five modes`, () => {
            const table = new Table('poker', seats, shuffle);
            const referee = pokerReferee(table);
            table.playUntil(() => table.finished, referee.watch);
            assert.deepEqual(table.game.players.map(player => player.score), referee.total());
            const full = upTo(seats).map(() => 36 / seats);
            assert.deepEqual(MODES.map(mode => referee.rounds.filter(round => round.modeKey === mode).map(round => round.cards)),
                [CLASSIC_CARDS[seats], full, full, full, full]);
            referee.rounds.slice(1).forEach(({ dealer }, idx) => assert.equal(dealer, (referee.rounds[idx].dealer + 1) % seats));
        });
    }
}

for (const shuffle of ['uniform', 'home']) {
    test(`Kozel with the ${shuffle} shuffle is played to 12 penalty points`, () => {
        for (let game = 0; game < 10; game++) {
            const table = new Table('kozel', 2, shuffle);
            const penalties = [0, 0];
            let doubled = false;
            let round = 0;
            let trick = '';
            table.playUntil(() => table.finished, () => {
                const views = table.views();
                const [view] = views;
                checkCards(views);
                const done = view.cardsOnTable.filter(entry => entry.trickComplete);
                const defense = done.filter(entry => entry.isDefense);
                const key = JSON.stringify(done);
                if (defense.length && key !== trick) {
                    const attack = done.filter(entry => !entry.isDefense);
                    assert.ok(kozelBeaten(attack.map(entry => entry.card), defense.map(entry => entry.card), view.trumpSuit), key);
                    assert.equal(view.lastTrickWinner.idx, defense[0].playerIdx);
                }
                trick = key;
                if (!view.roundSummary || view.roundNumber === round) return;
                round = view.roundNumber;
                const { roundPoints } = view.roundSummary;
                assert.equal(sum(roundPoints), 120);
                roundPoints.forEach((points, idx) => { penalties[idx] += kozelPenalty(points, doubled); });
                assert.deepEqual(view.players.map(player => player.penalties), penalties);
                doubled = roundPoints[0] === 60;
                assert.equal(table.finished, Math.max(...penalties) >= 12);
            });
            assert.ok(Math.max(...penalties) >= 12);
        }
    });
}

const PHASES = {
    'while bidding': view => view.gameState === 'bidding' && view.roundNumber > 2,
    'in the middle of a trick': view => view.gameState === 'playing' && view.cardsOnTable.length === 1 && view.roundNumber > 2,
    'while the joker is being chosen': view => view.waitingForJokerChoice,
    'at the end of a round': view => Boolean(view.roundFinished) && view.roundNumber > 2,
};

for (const [phase, reached] of Object.entries(PHASES)) {
    // The player whose turn it is leaves, so that nothing can go on without a decision.
    const leave = seats => {
        const table = new Table('poker', seats);
        table.playUntil(() => reached(table.views()[0]));
        const view = table.views()[0];
        const idx = view.gameState === 'bidding' ? view.currentPlayer : (view.trickLeader + view.cardsOnTable.length) % seats;
        // A round played to the end counts even though its points are not added yet.
        const earned = view.roundFinished?.playersScores.map(player => player.points) ?? upTo(seats).fill(0);
        const scores = view.players.map((player, seat) => player.score + earned[seat]);
        table.disconnect(idx);
        const host = idx === 0 ? 1 : 0;
        const paused = table.match.view(table.ids[host]);
        assert.deepEqual(paused.absence, { playerIdx: idx, canDecide: true, canRemove: seats > 2 });
        assert.equal(table.match.transitionAt, null);
        return { table, idx, host, paused, scores };
    };

    test('a player lost ' + phase + ' stops the game until they return', () => {
        const { table, idx, host, paused } = leave(3);
        const other = table.ids.find((_, seat) => seat !== idx && seat !== host);
        assert.throws(() => table.act(table.ids[host], 'bid', { bid: 0 }), { code: 'paused' });
        assert.throws(() => table.act(other, 'absent', { playerIdx: idx, choice: 'bot' }), { code: 'not_host' });
        table.match.advance(table.now + 3600000);
        assert.equal(table.match.version, paused.version);
        table.connect(idx);
        assert.equal(table.match.paused, false);
        assert.deepEqual(table.match.view(table.ids[host]).hand, paused.hand);
        table.playUntil(() => table.finished);
    });

    test('a bot takes the place of a player lost ' + phase + ' and gives it back', () => {
        const { table, idx, host } = leave(2);
        assert.throws(() => table.act(table.ids[host], 'absent', { playerIdx: idx, choice: 'remove' }), { code: 'invalid_move' });
        table.act(table.ids[host], 'absent', { playerIdx: idx, choice: 'bot' });
        const { modeKey } = table.views()[0];
        table.playUntil(() => table.views()[0].modeKey !== modeKey);
        assert.ok(table.views()[0].players[idx].isBot);
        table.connect(idx);
        assert.ok(!table.views()[0].players[idx].isBot);
        table.playUntil(() => table.finished);
    });

    test('the game goes on without a player lost ' + phase + ' and keeps the scores of the others', () => {
        const { table, idx, host, scores } = leave(3);
        table.act(table.ids[host], 'absent', { playerIdx: idx, choice: 'remove' });
        assert.deepEqual(table.seated, table.ids.toSpliced(idx, 1));
        assert.throws(() => table.match.view(table.ids[idx]), { code: 'invalid_session' });
        assert.deepEqual(table.views()[0].players.map(player => player.score), scores.toSpliced(idx, 1));
        const referee = pokerReferee(table);
        table.playUntil(() => table.finished, referee.watch);
        assert.deepEqual(table.game.players.map(player => player.score), referee.total());
    });
}

test('after the creator the next player decides, and two absent players are settled one by one', () => {
    const table = new Table('poker', 4);
    table.disconnect(0);
    table.disconnect(2);
    assert.deepEqual(table.match.view('player-1').absence, { playerIdx: 0, canDecide: true, canRemove: true });
    table.act('player-1', 'absent', { playerIdx: 0, choice: 'remove' });
    assert.equal(table.match.view('player-1').absence.playerIdx, 1);
    table.act('player-1', 'absent', { playerIdx: 1, choice: 'bot' });
    assert.equal(table.match.paused, false);
    table.playUntil(() => table.finished);
    assert.equal(table.game.players.length, 3);
});

test('Kozel with a lost player can only continue with a bot', () => {
    const table = new Table('kozel', 2);
    table.disconnect(1);
    assert.throws(() => table.act('player-0', 'absent', { playerIdx: 1, choice: 'remove' }), { code: 'invalid_move' });
    table.act('player-0', 'absent', { playerIdx: 1, choice: 'bot' });
    table.playUntil(() => table.finished);
    assert.ok(Math.max(...table.game.penalties) >= 12);
});

for (const type of ['poker', 'kozel']) {
    test(`the turn limit plays ${type} to the end when nobody makes a move`, () => {
        const table = new Table(type, 2);
        table.game.turnLimit = 30;
        table.match.touch(table.now);
        for (let steps = 0; !table.finished; steps++) {
            assert.ok(steps < 5000, 'the game does not end');
            const { trickCompleted, currentTrick, cardsPerRound } = table.game;
            const pause = !trickCompleted ? 30000 : currentTrick === cardsPerRound ? 5000 : 3000;
            assert.equal(table.match.transitionAt.getTime() - table.now, pause);
            table.wait();
        }
    });
}
