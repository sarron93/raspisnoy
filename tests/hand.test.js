const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const Element = require('./helpers/element');

function page(hand, changes = {}) {
    const ids = ['playersArea', 'playerHand', 'controlArea', 'cardsOnTable', 'menuScreen', 'gameScreen', 'waitingScreen', 'roomConnectionNotice'];
    const elements = Object.fromEntries(ids.map(id => [id, new Element()]));
    const sent = [];
    const session = vm.createContext({
        document: { createElement: tag => new Element(tag), getElementById: id => elements[id], addEventListener() {} },
        fetch(url, { body }) {
            const { actionId, ...data } = JSON.parse(body);
            sent.push({ url, ...data });
            return new Promise(() => {});
        },
        crypto, AbortController, console: { log() {} }, setTimeout() {}, clearTimeout() {},
    });
    for (const file of ['card-face.js', 'transport.js', 'motion.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../public', file), 'utf8'), session);
    }
    const game = vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/game.js'), 'utf8') + '\ngame', session);
    game.roomId = 'ABC123';
    game.playerIdx = 0;
    game.transport.session = { roomId: game.roomId, resumeToken: 'a'.repeat(64) };
    game.gameState = {
        gameType: 'poker', version: 3, gameState: 'playing', roundNumber: 1, currentTrick: 0, modeIdx: 1,
        currentPlayer: 0, trickLeader: 0, cardsOnTable: [], players: [{ name: 'Лев' }, { name: 'Ира' }], ...changes,
    };
    game.myHand = game.prepareCards(hand);
    const render = () => { game.updatePlayerHand(); game.updateControlArea(); };
    return { game, ...elements, sent, render };
}

const card = (rank, suit) => ({ rank, suit, value: ({ J: 11, Q: 12, K: 13, A: 14 })[rank] || Number(rank), isSixSpades: rank === '6' && suit === '♠' });
const fullHand = () => ['♠', '♦'].flatMap(suit => ['6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'].map(rank => card(rank, suit)));
const cards = hand => hand.find(node => node.classList.contains('in-hand'));
const buttonWith = (area, text) => area.find(node => node.tagName === 'button' && node.textContent.includes(text))[0];
const pressed = node => node.getAttribute('aria-pressed') === 'true';

test('selection follows sorted cards and sends the original hand index exactly once on confirmation', () => {
    const { game, playerHand, controlArea, render, sent } = page([card('7', '♦'), card('A', '♥')]);
    render();
    const [ace] = cards(playerHand);
    assert.ok(ace.textContent.includes('A♥'));
    assert.equal(buttonWith(controlArea, 'Сыграть').disabled, true);
    ace.onclick();
    assert.equal(sent.length, 0);
    assert.ok(pressed(cards(playerHand)[0]));
    const play = buttonWith(controlArea, 'Сыграть A♥');
    play.onclick();
    play.onclick();
    assert.deepEqual(sent, [{ url: '/api/rooms/ABC123/play', cardIdx: 1, action: null, version: 3 }]);
    assert.equal(game.myHand.length, 2);
});

test('one legal follower is preselected, a stale confirmation cannot play in the next trick', () => {
    const { game, playerHand, controlArea, render, sent } = page([card('7', '♥'), card('A', '♦')], {
        cardsOnTable: [{ card: card('K', '♦'), playerIdx: 1 }], leadSuit: '♦', trickLeader: 1,
    });
    render();
    const [seven, ace] = cards(playerHand);
    assert.ok(seven.disabled);
    assert.ok(pressed(ace));
    const oldAction = buttonWith(controlArea, 'Сыграть A♦');
    game.gameState = { ...game.gameState, cardsOnTable: [], leadSuit: null, currentTrick: 1, trickLeader: 0 };
    render();
    assert.ok(!cards(playerHand).some(pressed));
    oldAction.onclick();
    assert.equal(sent.length, 0);
});

test('the 18-card hand retains every card, both rank corners and a distinct joker', () => {
    const { playerHand, render } = page(fullHand());
    render();
    const buttons = cards(playerHand);
    assert.equal(buttons.length, 18);
    assert.ok(playerHand.classList.contains('hand-full'));
    assert.match(buttons[0].getAttribute('aria-label'), /джокер/i);
    assert.equal(buttons[0].find(node => node.classList.contains('corner'))[0].textContent, '6♠');
    const ten = buttons.find(button => button.textContent.includes('10♦'));
    assert.equal(ten.find(node => node.classList.contains('pip')).length, 10);
    for (const rank of ['J', 'Q', 'K', 'A']) {
        assert.ok(buttons.some(button => button.textContent.includes(rank + '♠')));
    }
});

test('the layout follows the remaining hand and returns to a single row and then a fan', () => {
    const { game, playerHand, render } = page(fullHand());
    for (const size of [18, 17, 10, 9, 7, 6]) {
        game.myHand = game.myHand.slice(0, size);
        render();
        assert.equal(playerHand.style['--hand-size'], String(size));
        assert.equal(playerHand.classList.contains('hand-full'), size > 9);
        assert.equal(playerHand.classList.contains('hand-long'), size > 6);
        assert.deepEqual(cards(playerHand).map(button => button.dataset.cardId), game.myHand.map(card => String(card.id)));
    }
});

test('blind bidding hides even a previously visible hand and retains legal bids for a dealer', () => {
    const { game, controlArea, playerHand, render, sent } = page([card('A', '♥')], {
        mode: '👁️ Слепая', gameState: 'bidding', cardsPerRound: 2,
        players: [{ name: 'Лев', isDealer: true, hasBid: false, bid: null }, { name: 'Ира', hasBid: true, bid: 1 }],
    });
    render();
    assert.equal(cards(playerHand).length, 0);
    assert.doesNotMatch(playerHand.textContent, /A♥/);
    const bids = controlArea.find(node => node.classList.contains('bid-option'));
    assert.deepEqual(bids.map(b => b.tagName), ['button', 'button', 'button']);
    assert.ok(bids[1].disabled);
    bids[2].onclick();
    assert.equal(sent[0].bid, 2);
    game.gameState.players[0].hasBid = true;
    game.gameState.gameState = 'playing';
    delete game.transport.session.pending;
    render();
    assert.equal(cards(playerHand).length, 1);
    assert.doesNotMatch(controlArea.textContent, /карты скрыты/i);
});

test('Kozel multi-card attacks lock the suit and preserve server indices alongside the joker', () => {
    const { playerHand, controlArea, render, sent } = page([card('7', '♥'), card('6', '♠'), card('8', '♦')], { gameType: 'kozel' });
    render();
    const [joker, seven] = cards(playerHand);
    assert.ok(joker.textContent.includes('6♠'));
    seven.onclick();
    assert.ok(cards(playerHand)[2].disabled);
    cards(playerHand)[0].onclick();
    assert.equal(cards(playerHand).filter(pressed).length, 2);
    buttonWith(controlArea, 'Ходить').onclick();
    assert.deepEqual(sent, [{ url: '/api/rooms/ABC123/play', cardIdx: [0, 1], action: 'attack', version: 3 }]);
});

for (const [command, label] of [['beat', 'Отбить'], ['discard', 'Скинуть']]) {
    test('Kozel defense submits ' + command + ' for selected cards', () => {
        const { playerHand, controlArea, render, sent } = page([card('8', '♣'), card('A', '♥')], {
            gameType: 'kozel', cardsOnTable: [{ playerIdx: 1, card: card('7', '♣') }],
        });
        render();
        cards(playerHand)[1].onclick();
        assert.ok(cards(playerHand)[0].disabled);
        buttonWith(controlArea, label).onclick();
        assert.deepEqual(sent, [{ url: '/api/rooms/ABC123/play', cardIdx: [0], action: command, version: 3 }]);
    });
}

test('Kozel combinations remain available to the player outside their ordinary turn', () => {
    const { playerHand, controlArea, render, sent } = page(['7', '8', '9', '10'].map(rank => card(rank, '♥')), {
        gameType: 'kozel', currentPlayer: 1,
    });
    render();
    assert.ok(cards(playerHand).every(node => node.disabled));
    buttonWith(controlArea, 'Молотка').onclick();
    assert.deepEqual(sent, [{ url: '/api/rooms/ABC123/combo', comboType: 'hammer', version: 3 }]);
});

test('a joker request allows a free discard when void, while an ordinary lead requires trump', () => {
    const { game, playerHand, controlArea, render } = page([card('A', '♥'), card('7', '♦')], {
        cardsOnTable: [{ card: card('6', '♠'), playerIdx: 1 }],
        leadSuit: '♣', trumpSuit: '♥', trickLeader: 1, jokerPlayerIdx: 1,
        jokerCondition: { suit: '♣', cardType: 'high' },
    });
    render();
    assert.ok(cards(playerHand).every(node => !node.disabled));
    assert.match(controlArea.byClass('move-hint')[0].textContent, /любую карту/);
    game.gameState = { ...game.gameState, jokerCondition: null, jokerPlayerIdx: null,
        cardsOnTable: [{ card: card('7', '♣'), playerIdx: 1 }] };
    render();
    assert.ok(cards(playerHand)[1].disabled);
    assert.ok(pressed(cards(playerHand)[0]));
    assert.match(controlArea.byClass('move-hint')[0].textContent, /козырем.*червы/);
});

test('a replacement hand cannot submit a different card at the old selected index', () => {
    const { game, playerHand, controlArea, render, sent } = page([card('A', '♥'), card('7', '♦')]);
    render();
    cards(playerHand)[0].onclick();
    const oldAction = buttonWith(controlArea, 'Сыграть A♥');
    game.gameState = { ...game.gameState, roundNumber: 2 };
    game.myHand = game.prepareCards([card('10', '♣'), card('7', '♦')]);
    render();
    oldAction.onclick();
    assert.ok(!cards(playerHand).some(pressed));
    assert.equal(sent.length, 0);
});

test('the last Kozel trick retains both piles, winner and each card owner', () => {
    const { game, cardsOnTable } = page([], {
        gameType: 'kozel', lastTrickWinner: { name: 'Ира' },
        cardsOnTable: [
            { card: card('7', '♦'), playerIdx: 0, trickComplete: true, isDefense: false },
            { card: card('A', '♦'), playerIdx: 1, trickComplete: true, isDefense: true },
        ],
    });
    game.updateCardsOnTable();
    const [attack, defense] = cardsOnTable.byClass('kozel-pile');
    assert.match(attack.byClass('kozel-played')[0].title, /Лев.*Семёрка бубен.*Атака.*Порядок 1/);
    assert.match(defense.byClass('kozel-played')[0].title, /Ира.*Туз бубен.*Защита.*Порядок 2/);
    assert.match(cardsOnTable.byClass('kozel-trick-winner')[0].textContent, /Ира/);
});
