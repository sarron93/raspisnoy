const test = require('node:test');
const assert = require('node:assert/strict');
const openPage = require('./helpers/page');

const roomId = 'ABC123';
const lobby = { rooms: [], stats: { totalPlayersConnected: 3, activeRooms: 2 } };
const hand = [{ rank: '8', suit: '♥', value: 8 }, { rank: '9', suit: '♥', value: 9 }];

function table(changes = {}) {
    return {
        roomId, playerIdx: 1, gameType: 'poker', players: [{ name: 'Саша' }, { name: 'Маша' }], gameState: 'playing', hand,
        currentPlayer: 1, trickLeader: 1, cardsOnTable: [], currentTrick: 0, mode: '🎯 Классика', modeKey: 'CLASSIC',
        cardsPerRound: 2, validCards: [0, 1], forbiddenBid: null, gamePaused: false, waitingForJokerChoice: false,
        trickCompleted: false, version: 1, transitionIn: null, roundFinished: null, expiresAt: 200000, ...changes,
    };
}

const pausedTable = (changes = {}) => table({ gamePaused: true, absence: { playerIdx: 0, canDecide: false, canRemove: false }, ...changes });
const request = ({ resolve, reject, ...sent }) => sent;
const screen = ({ nodes }) => Object.keys(nodes).find(id => nodes[id].classList.contains('active'));
const buttons = node => node.find(child => child.tagName === 'button');
const notice = page => page.nodes.roomConnectionNotice;

// A tab that has joined the room and received the table.
async function seated(state = table(), storages = {}) {
    const page = openPage(storages);
    await page.connect();
    await page.reply({ lobby });
    page.nodes.playerName.value = ' Маша ';
    page.nodes.roomIdInput.value = roomId;
    page.nodes.joinRoomBtn.onclick();
    await page.reply({ state });
    return page;
}

function playCard(page, index = 0) {
    page.nodes.playerHand.byClass('in-hand')[index].onclick();
    const play = page.nodes.controlArea.byClass('action')[0];
    play.onclick();
    return play;
}

test('a room whose creation got no answer is requested again after a reload with the same seat', async () => {
    const page = openPage();
    await page.connect();
    assert.equal(page.last().event, 'lobby');
    await page.reply({ lobby });
    assert.equal(page.nodes.statPlayers.textContent, '3');
    page.nodes.playerName.value = ' Маша ';
    page.nodes.gameTypeSelect.value = 'kozel';
    page.nodes.shuffleMode.value = 'home';
    page.nodes.turnLimit.value = '30';
    page.nodes.createRoomBtn.onclick();
    const create = request(page.last());
    assert.match(create.token, /^[a-f0-9]{64}$/);
    assert.deepEqual(create, { event: 'enter', token: create.token, roomId: null, data: {
        playerName: 'Маша', maxPlayers: 2, testMode: false, gameType: 'kozel', shuffleMode: 'home', turnLimit: 30,
    } });

    const reloaded = openPage({ storage: page.storage, saved: page.saved });
    await reloaded.connect();
    assert.deepEqual(request(reloaded.last()), create);
    await reloaded.reply({ state: table({ gameState: 'waiting', playerIdx: 0 }) });
    assert.equal(screen(reloaded), 'waitingScreen');
    assert.equal(reloaded.socket.requests.length, 1);
});

test('a move whose answer is lost is sent again unchanged, and a double click sends it once', async () => {
    const page = await seated();
    const play = playCard(page);
    play.onclick();
    const move = request(page.last());
    assert.deepEqual([move.event, move.kind, move.version, move.data], ['act', 'play', 1, { cardIdx: 1, action: null }]);
    assert.equal(page.socket.requests.length, 3);

    await page.drop();
    assert.match(notice(page).textContent, /Восстанавливаем соединение/);
    assert.equal(page.nodes.gameScreen.inert, true);
    await page.connect();
    assert.deepEqual(request(page.last()), move);

    const reloaded = openPage({ storage: page.storage, saved: page.saved });
    await reloaded.connect();
    assert.deepEqual(request(reloaded.last()), move);
    await reloaded.reply({ state: table({ version: 2, hand: [hand[0]], currentPlayer: 0 }) });
    assert.equal(notice(reloaded).hidden, true);
    assert.equal(reloaded.nodes.gameScreen.inert, false);

    // The move is done. From now on only the seat is restored.
    await reloaded.drop();
    await reloaded.connect();
    assert.deepEqual(request(reloaded.last()), { event: 'resume', token: move.token, roomId });
});

test('leaving the game right after a move waits for the answer and is then sent', async () => {
    const page = await seated();
    playCard(page);
    page.nodes.quitDialog.close = () => {};
    page.nodes.confirmQuit.onclick();
    assert.equal(page.last().kind, 'play');
    await page.reply({ state: table({ version: 2, hand: [hand[0]], currentPlayer: 0 }) });
    assert.deepEqual([page.last().event, page.last().kind, page.last().version], ['act', 'leave', 2]);
    await page.reply({ left: true });
    assert.equal(screen(page), 'menuScreen');
});

test('a move for an outdated table is dropped, explained and not repeated on the new hand', async () => {
    const page = await seated();
    playCard(page);
    await page.reply({ error: { status: 409, code: 'stale_state', message: 'Состояние стола изменилось. Обновите ход.' } });
    assert.equal(page.last().event, 'resume');
    assert.deepEqual(page.alerts, ['⚠️ Состояние стола изменилось. Обновите ход.']);
    await page.reply({ state: table({ version: 2, hand: [hand[0]], validCards: [0] }) });
    assert.equal(page.socket.requests.filter(({ event }) => event === 'act').length, 1);
    assert.equal(page.nodes.playerHand.byClass('in-hand').length, 1);
    assert.equal(page.nodes.gameScreen.inert, false);
});

test('an older answer or a table of another room never replaces the current one', async () => {
    const page = await seated();
    playCard(page);
    await page.push(table({ version: 5, currentTrick: 1, hand: [hand[0]] }));
    await page.reply({ state: table({ version: 2 }) });
    assert.equal(page.game.gameState.version, 5);
    assert.equal(page.game.canAct(), true);
    await page.push(table({ version: 9, roomId: 'OTHER1' }));
    await page.push(table({ version: 4 }));
    assert.equal(page.game.gameState.version, 5);
    assert.equal(page.nodes.playerHand.byClass('in-hand').length, 1);
});

test('silence opens a new connection, and a server error is retried with growing pauses', async () => {
    const page = await seated();
    playCard(page);
    const move = request(page.last());
    page.last().reject(new Error('operation has timed out'));
    await page.pass(0);
    assert.equal(page.socket.opened, 1);
    await page.connect();
    assert.deepEqual(request(page.last()), move);
    for (const pause of [1000, 2000, 4000]) {
        const sent = page.socket.requests.length;
        await page.reply({ error: { status: 503, code: 'unavailable', message: 'Сервер временно недоступен' } });
        await page.pass(pause - 1);
        assert.equal(page.socket.requests.length, sent);
        await page.pass(1);
        assert.deepEqual(request(page.last()), move);
    }
    await page.reply({ state: table({ version: 2 }) });
    assert.equal(notice(page).hidden, true);
});

for (const status of [401, 404, 410]) {
    test('a seat refused with ' + status + ' is forgotten together with its cards', async () => {
        const page = await seated();
        assert.equal(page.saved.size, 1);
        await page.drop();
        await page.connect();
        await page.reply({ error: { status, code: 'gone', message: 'Место в комнате больше недоступно.' } });
        assert.equal(screen(page), 'menuScreen');
        assert.match(page.nodes.connectionStatus.textContent, /больше недоступно/);
        assert.equal(page.nodes.playerHand.children.length, 0);
        assert.equal(page.storage.size + page.saved.size, 0);
        assert.equal(page.last().event, 'lobby');
    });
}

test('the menu during a pause keeps the seat, and the token is sent only after «Продолжить»', async () => {
    const page = await seated(pausedTable());
    const { token } = page.socket.requests[1];
    const [menu, ...others] = buttons(notice(page));
    assert.deepEqual([menu.textContent, others.length], ['В меню', 0]);
    menu.onclick();
    assert.equal(screen(page), 'menuScreen');

    // The same happens after the tab has been closed.
    const later = openPage({ saved: page.saved });
    await later.connect();
    assert.deepEqual(request(later.last()), { event: 'lobby' });
    await later.reply({ lobby });
    assert.match(later.nodes.savedSeats.textContent, /Маша.*ABC123/);
    buttons(later.nodes.savedSeats)[0].onclick();
    assert.deepEqual(request(later.last()), { event: 'resume', token, roomId });
    await later.reply({ state: table({ version: 2 }) });
    assert.equal(screen(later), 'gameScreen');
});

test('only the deciding player can replace an absent one or continue without them', async () => {
    const absence = { playerIdx: 0, canDecide: true, canRemove: true };
    const page = await seated(pausedTable({ absence }));
    assert.match(notice(page).textContent, /Ждём возвращения игрока Саша/);
    assert.deepEqual(buttons(notice(page)).map(node => node.textContent), ['Заменить ботом', 'Играть без игрока', 'В меню']);
    buttons(notice(page))[1].onclick();
    const { kind, data } = page.last();
    assert.deepEqual([kind, data], ['absent', { playerIdx: 0, choice: 'remove' }]);
    assert.ok(buttons(notice(page))[0].disabled);

    const kozel = await seated(pausedTable({ absence: { ...absence, canRemove: false } }));
    assert.deepEqual(buttons(notice(kozel)).map(node => node.textContent), ['Заменить ботом', 'В меню']);
});

test('two tabs keep their own seats in one room, and an open menu follows the saved list', async () => {
    const saved = new Map();
    const first = await seated(table({ playerIdx: 0 }), { saved });
    const second = await seated(table({ expiresAt: 300000 }), { saved });
    assert.notEqual(first.socket.requests[1].token, second.socket.requests[1].token);
    const menu = openPage({ saved });
    assert.equal(buttons(menu.nodes.savedSeats).length, 2);

    // One game ends in its tab, the other seat expires.
    await second.push(table({ version: 2, gameState: 'finished', expiresAt: 300000 }));
    assert.equal(screen(second), 'resultsScreen');
    menu.listeners.storage({ key: null });
    assert.equal(buttons(menu.nodes.savedSeats).length, 1);
    assert.match(menu.nodes.savedSeats.textContent, /Саша/);
    await menu.pass(100000);
    assert.equal(menu.nodes.savedSeatsPanel.hidden, true);
    assert.equal(saved.size, 0);
});
