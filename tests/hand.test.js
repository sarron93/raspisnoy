const test = require('node:test');
const assert = require('node:assert/strict');
const openPage = require('./helpers/page');

// The server sends the allowed moves with the hand. A test names them when some cards are not allowed.
function page(hand, changes = {}) {
    const { game, nodes, socket } = openPage();
    socket.connected = true;
    game.roomId = 'ABC123';
    game.playerIdx = 0;
    game.transport.session = { roomId: game.roomId, resumeToken: 'a'.repeat(64) };
    game.gameState = {
        gameType: 'poker', version: 3, gameState: 'playing', roundNumber: 1, currentTrick: 0, modeIdx: 1,
        currentPlayer: 0, trickLeader: 0, cardsOnTable: [], players: [{ name: 'Лев' }, { name: 'Ира' }],
        validCards: hand.map((_, index) => index), forbiddenBid: null, moves: [], combos: [], ...changes,
    };
    game.myHand = game.prepareCards(hand);
    const render = () => { game.updatePlayerHand(); game.updateControlArea(); };
    const sent = () => socket.requests.map(({ event, roomId, kind, version, data }) => ({ event, roomId, kind, version, data }));
    return { game, ...nodes, sent, render };
}

const command = (kind, data) => [{ event: 'act', roomId: 'ABC123', kind, version: 3, data }];
const card = (rank, suit) => ({ rank, suit, value: ({ J: 11, Q: 12, K: 13, A: 14 })[rank] || Number(rank), isSixSpades: rank === '6' && suit === '♠' });
const fullHand = () => ['♠', '♦'].flatMap(suit => ['6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'].map(rank => card(rank, suit)));
const cards = hand => hand.find(node => node.classList.contains('in-hand'));
const buttonWith = (area, text) => area.find(node => node.tagName === 'button' && node.textContent.includes(text))[0];
const shows = (node, name) => node.dataset.card === name;
const pressed = node => node.getAttribute('aria-pressed') === 'true';

test('selection follows sorted cards and sends the original hand index exactly once on confirmation', () => {
    const { game, playerHand, controlArea, render, sent } = page([card('7', '♦'), card('A', '♥')]);
    render();
    const [ace] = cards(playerHand);
    assert.ok(shows(ace, 'A♥'));
    assert.equal(buttonWith(controlArea, 'Сыграть').disabled, true);
    ace.onclick();
    assert.equal(sent().length, 0);
    assert.ok(pressed(cards(playerHand)[0]));
    const play = buttonWith(controlArea, 'Сыграть A♥');
    play.onclick();
    play.onclick();
    assert.deepEqual(sent(), command('play', { cardIdx: 1, action: null }));
    assert.equal(game.myHand.length, 2);
});

test('one legal follower is preselected, a stale confirmation cannot play in the next trick', () => {
    const { game, playerHand, controlArea, render, sent } = page([card('7', '♥'), card('A', '♦')], {
        cardsOnTable: [{ card: card('K', '♦'), playerIdx: 1 }], leadSuit: '♦', trickLeader: 1, validCards: [1],
    });
    render();
    const [seven, ace] = cards(playerHand);
    assert.ok(seven.disabled);
    assert.ok(pressed(ace));
    const oldAction = buttonWith(controlArea, 'Сыграть A♦');
    game.gameState = { ...game.gameState, cardsOnTable: [], leadSuit: null, currentTrick: 1, trickLeader: 0, validCards: [0, 1] };
    render();
    assert.ok(!cards(playerHand).some(pressed));
    oldAction.onclick();
    assert.equal(sent().length, 0);
});

test('the 18-card hand retains every card, its rank and suit, and a distinct joker', () => {
    const { playerHand, render } = page(fullHand());
    render();
    const buttons = cards(playerHand);
    assert.equal(buttons.length, 18);
    assert.ok(playerHand.classList.contains('hand-full'));
    assert.match(buttons[0].getAttribute('aria-label'), /джокер/i);
    assert.equal(buttons[0].byClass('cap').length, 1);
    assert.equal(buttons.slice(1).flatMap(button => button.byClass('cap')).length, 0);
    for (const button of buttons) {
        assert.equal(button.byClass('index')[0].textContent + button.dataset.card.slice(-1), button.dataset.card);
        assert.equal(button.byClass('big-suit').length, 1);
    }
    assert.equal(new Set(buttons.map(button => button.dataset.card)).size, 18);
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
        modeKey: 'BLIND', gameState: 'bidding', cardsPerRound: 2, forbiddenBid: 1, validCards: [],
        players: [{ name: 'Лев', isDealer: true, hasBid: false, bid: null }, { name: 'Ира', hasBid: true, bid: 1 }],
    });
    render();
    assert.equal(cards(playerHand).length, 0);
    assert.match(playerHand.textContent, /после вашей заявки/);
    const bids = controlArea.find(node => node.classList.contains('bid-option'));
    assert.deepEqual(bids.map(b => b.tagName), ['button', 'button', 'button']);
    assert.ok(bids[1].disabled);
    bids[2].onclick();
    assert.deepEqual(sent(), command('bid', { bid: 2 }));
    game.gameState.players[0].hasBid = true;
    game.gameState.gameState = 'playing';
    delete game.transport.session.pending;
    render();
    assert.equal(cards(playerHand).length, 1);
});

test('Kozel multi-card attacks lock the suit and preserve server indices alongside the joker', () => {
    const { playerHand, controlArea, render, sent } = page([card('7', '♥'), card('6', '♠'), card('8', '♦')], {
        gameType: 'kozel', moves: [[0], [1], [2], [0, 1], [1, 2]],
    });
    render();
    const [joker, seven] = cards(playerHand);
    assert.ok(shows(joker, '6♠'));
    seven.onclick();
    assert.ok(cards(playerHand)[2].disabled);
    cards(playerHand)[0].onclick();
    assert.equal(cards(playerHand).filter(pressed).length, 2);
    buttonWith(controlArea, 'Ходить').onclick();
    assert.deepEqual(sent(), command('play', { cardIdx: [0, 1], action: 'attack' }));
});

for (const [action, label] of [['beat', 'Отбить'], ['discard', 'Скинуть']]) {
    test('Kozel defense submits ' + action + ' for selected cards', () => {
        const { playerHand, controlArea, render, sent } = page([card('8', '♣'), card('A', '♥')], {
            gameType: 'kozel', moves: [[0]], cardsOnTable: [{ playerIdx: 1, card: card('7', '♣') }],
        });
        render();
        cards(playerHand)[1].onclick();
        assert.ok(cards(playerHand)[0].disabled);
        buttonWith(controlArea, label).onclick();
        assert.deepEqual(sent(), command('play', { cardIdx: [0], action }));
    });
}

test('Kozel combinations remain available to the player outside their ordinary turn', () => {
    const { playerHand, controlArea, render, sent } = page(['7', '8', '9', '10'].map(rank => card(rank, '♥')), {
        gameType: 'kozel', currentPlayer: 1, combos: ['hammer'],
    });
    render();
    assert.ok(cards(playerHand).every(node => node.disabled));
    buttonWith(controlArea, 'Молотка').onclick();
    assert.deepEqual(sent(), command('combo', { comboType: 'hammer' }));
    assert.equal(buttonWith(controlArea, 'Москва'), undefined);
});

test('the hint follows the cards the server allows: the lead suit, a trump or anything', () => {
    const { game, playerHand, controlArea, render } = page([card('A', '♥'), card('7', '♦'), card('8', '♦')], {
        cardsOnTable: [{ card: card('7', '♣'), playerIdx: 1 }], leadSuit: '♣', trumpSuit: '♥', trickLeader: 1, validCards: [0],
    });
    const hint = () => controlArea.byClass('move-hint')[0].textContent;
    render();
    assert.deepEqual(cards(playerHand).map(node => node.disabled), [false, true, true]);
    assert.ok(pressed(cards(playerHand)[0]));
    assert.match(hint(), /козырем.*червы/);
    game.gameState = { ...game.gameState, trumpSuit: '♠', validCards: [0, 1, 2] };
    render();
    assert.ok(cards(playerHand).every(node => !node.disabled));
    assert.match(hint(), /любую карту/);
    game.gameState = { ...game.gameState, leadSuit: '♦', validCards: [1, 2], jokerCondition: { suit: '♦', cardType: 'high' } };
    render();
    assert.match(hint(), /Масть хода.*бубны/);
    assert.match(controlArea.byClass('message')[0].textContent, /старшую карту ♦/);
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
    assert.equal(sent().length, 0);
});

test('the last Kozel trick retains both piles, winner and each card owner', () => {
    const { game, cardsOnTable } = page([], {
        gameType: 'kozel', lastTrickWinner: { idx: 1 },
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
