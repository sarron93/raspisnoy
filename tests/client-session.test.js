const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { webcrypto } = require('node:crypto');
const vm = require('node:vm');
const Element = require('./helpers/element');

const html = readFileSync(require.resolve('../public/index.html'), 'utf8');
const source = [...html.matchAll(/<script src="([^"/]+)"/g)]
    .map(([, file]) => readFileSync(require.resolve('../public/' + file), 'utf8')).join('\n');
const roomId = 'ABC123';
const roomPath = '/api/rooms/' + roomId;
const hand = [{ rank: '8', suit: '♥', value: 8 }];
const lobby = { rooms: [], stats: { totalPlayersConnected: 3, activeRooms: 2 } };

function state(gameState, changes = {}) {
    return {
        roomId, playerIdx: 1, gameType: 'poker', players: [{ name: 'Sasha' }, { name: 'Masha' }], gameState, hand,
        currentPlayer: 1, trickLeader: 1, cardsOnTable: [], currentTrick: 0, mode: '🎯 Классика', cardsPerRound: 1,
        gamePaused: false, waitingForJokerChoice: false, trickCompleted: false,
        version: 1, transitionAt: null, roundFinished: null, expiresAt: 200000, ...changes,
    };
}

// A fresh VM represents a tab. Only storage survives a reload. Requests remain
// pending until the test supplies a response, even if a stale fetch is aborted.
function page(storage = new Map(), saved = new Map()) {
    const listeners = {};
    const requests = [];
    const timers = new Map();
    const nodes = Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([, id]) => [id, new Element()]));
    const screens = ['menuScreen', 'waitingScreen', 'gameScreen', 'resultsScreen'].map(id => nodes[id]);
    nodes.menuScreen.className = 'screen active';
    nodes.playerName.value = ' Masha ';
    nodes.roomIdInput.value = 'abc123';
    nodes.modeCheckboxes.querySelectorAll = () => nodes.modeCheckboxes.find(el => el.type === 'checkbox');
    nodes.modeCheckboxes.addEventListener = (name, fn) => { nodes.modeCheckboxes[name] = fn; };
    const document = {
        body: new Element(),
        getElementById: id => nodes[id] || document.body.find(el => el.id === id)[0],
        querySelectorAll: () => screens,
        addEventListener(name, callback) { listeners[name] = callback; },
        createElement(tag) {
            const node = new Element(tag);
            node.showModal = () => { node.open = true; };
            node.remove = () => { document.body.children = document.body.children.filter(child => child !== node); };
            const append = node.appendChild.bind(node);
            node.appendChild = child => { child.parentElement = node; return append(child); };
            return node;
        },
    };
    let now = 100000;
    const context = vm.createContext({
        document, window: { addEventListener: document.addEventListener }, AbortController,
        // Plain HTTP on a LAN exposes getRandomValues, but not randomUUID.
        crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) },
        Date: { now: () => now },
        setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
        clearTimeout(fn) { timers.delete(fn); },
        sessionStorage: {
            getItem: key => storage.get(key) || null,
            setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key),
        },
        localStorage: {
            get length() { return saved.size; },
            key: index => [...saved.keys()][index],
            getItem: key => saved.get(key) || null,
            setItem: (key, value) => saved.set(key, value),
            removeItem: key => saved.delete(key),
        },
        fetch(url, { method, headers, body, signal }) {
            return new Promise((resolve, reject) => {
                requests.push({
                    url, method, auth: headers.Authorization, body: body && JSON.parse(body), signal, reject,
                    respond(data, status) { resolve(data ? Response.json(data, { status }) : new Response(null, { status })); },
                });
            });
        },
        console, alert() {},
    });
    const game = vm.runInContext(source + '\ngame', context);
    listeners.DOMContentLoaded?.();
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const last = () => requests.at(-1);
    async function reply(data, status = 200) {
        last().respond(data, status);
        await flush();
    }
    function delay() { return Math.min(...timers.values()) - now; }
    async function tick() {
        assert.ok(timers.size, 'no scheduled update');
        now += delay();
        for (const [fn, time] of timers) {
            if (time > now) continue;
            timers.delete(fn);
            fn();
        }
        await flush();
    }
    async function join(snapshot) {
        await reply(lobby);
        game.joinRoom();
        await reply({ roomId, playerIdx: snapshot.playerIdx, state: snapshot });
    }
    return { game, document, requests, storage, saved, nodes, listeners, last, reply, join, tick, delay, flush };
}

test('the lobby reads room stats and polls only once per interval, including on foreground return', async () => {
    const tab = page();
    assert.equal(tab.last()?.url, '/api/rooms');
    assert.equal(tab.last().auth, undefined);
    await tab.reply(lobby);
    assert.equal(tab.nodes.statPlayers.textContent, '3');
    assert.equal(tab.nodes.statRooms.textContent, '2');
    assert.equal(tab.delay(), 15000);
    tab.document.hidden = true;
    tab.listeners.visibilitychange();
    assert.equal(tab.delay(), 30000);
    tab.document.hidden = false;
    tab.listeners.visibilitychange();
    tab.listeners.online();
    assert.equal(tab.requests.length, 2);
});

test('a lost create response survives a reload with the same bearer and no duplicate seat', async () => {
    const tab = page();
    await tab.reply(lobby);
    tab.game.createRoom(true);
    tab.game.createRoom(true);
    assert.equal(tab.requests.length, 2);
    assert.equal(tab.saved.size, 0);
    const create = tab.last();
    assert.equal(create.url, '/api/rooms');
    assert.equal(create.method, 'POST');
    assert.match(create.auth, /^Bearer [a-f0-9]{64}$/);
    assert.deepEqual(create.body, { playerName: 'Masha', gameType: 'poker', maxPlayers: 4, testMode: true, shuffleMode: 'uniform' });
    const reload = page(tab.storage);
    assert.equal(reload.last().auth, create.auth);
    assert.deepEqual(reload.last().body, create.body);
    await reload.reply({ roomId, playerIdx: 0, state: state('waiting', { playerIdx: 0 }) });
    assert.equal(reload.game.playerIdx, 0);
    assert.equal(reload.delay(), 3000);
    assert.doesNotMatch([...tab.storage.values()].join(''), /hand|Masha/);
});

test('the shuffle selector applies to new rooms, while guests see the host choice', async () => {
    const host = page();
    await host.reply(lobby);
    host.nodes.shuffleMode.value = 'home';
    host.game.createRoom();
    assert.equal(host.last().body.shuffleMode, 'home');
    const guest = page();
    await guest.reply({ ...lobby, rooms: [{ roomId, gameType: 'poker', shuffleMode: 'home', playerCount: 1, maxPlayers: 4, hasSpace: true }] });
    assert.match(guest.nodes.roomsList.textContent, /Домашняя/);
    guest.nodes.shuffleMode.value = 'uniform';
    guest.game.joinRoom();
    assert.ok(!('shuffleMode' in guest.last().body));
    await guest.reply({ roomId, state: state('waiting', { shuffleMode: 'home' }) });
    assert.match(guest.nodes.roomShuffle.textContent, /Домашняя/);
});

test('a reload resumes the private seat and sends a bid with the current version', async () => {
    const tab = page();
    await tab.join(state('waiting'));
    const join = tab.last();
    assert.equal(join.url, roomPath + '/join');
    assert.deepEqual(join.body, { playerName: 'Masha', gameType: 'poker' });
    const reload = page(tab.storage);
    assert.equal(reload.last().url, roomPath + '/state');
    assert.equal(reload.last().auth, join.auth);
    assert.equal(page().last().url, '/api/rooms');
    await reload.reply(state('bidding', { version: 7 }));
    assert.equal(reload.nodes.displayRoomId.textContent, roomId);
    assert.equal(reload.game.myHand[0].rank, '8');
    assert.equal(reload.game.playerIdx, 1);
    assert.equal(reload.delay(), 5000);
    reload.game.makeBid(1);
    assert.equal(reload.last().url, roomPath + '/bid');
    assert.equal(reload.last().auth, join.auth);
    assert.equal(reload.last().body.bid, 1);
    assert.equal(reload.last().body.version, 7);
    assert.match(reload.last().body.actionId, /^[a-f0-9]{32,64}$/);
});

test('a timed-out play retries the same action and ignores double clicks', async () => {
    const tab = page();
    await tab.join(state('playing'));
    tab.game.playCard(0);
    tab.game.playCard(0);
    assert.equal(tab.requests.length, 3);
    const play = tab.last();
    assert.equal(play.url, roomPath + '/play');
    assert.equal(play.body.cardIdx, 0);
    play.signal.addEventListener('abort', () => play.reject(play.signal.reason));
    await tab.tick();
    assert.equal(play.signal.aborted, true);
    assert.ok(tab.nodes.gameScreen.inert);
    await tab.tick();
    assert.equal(tab.requests.length, 4);
    assert.deepEqual(tab.last().body, play.body);
    assert.equal(tab.last().auth, play.auth);
    await tab.reply(state('playing', { version: 2, trickLeader: 0, hand: [] }));
    assert.equal(tab.game.myHand.length, 0);
    assert.equal(tab.delay(), 1000);
    assert.equal(tab.nodes.gameScreen.inert, false);
});

test('a command takes precedence over a stale in-flight poll and 204 keeps hand selection intact', async () => {
    const tab = page();
    await tab.join(state('playing'));
    await tab.tick();
    assert.equal(tab.last().url, roomPath + '/state?version=1');
    const card = tab.nodes.playerHand.children[0];
    await tab.reply(null, 204);
    assert.equal(tab.nodes.playerHand.children[0], card);
    await tab.tick();
    const old = tab.last();
    tab.game.playCard(0);
    await tab.reply(state('playing', { version: 2, trickLeader: 0, hand: [] }));
    old.respond(state('playing'), 200);
    await tab.flush();
    assert.equal(tab.game.gameState.version, 2);
    assert.equal(tab.game.myHand.length, 0);
    await tab.tick();
    await tab.reply(state('playing'));
    assert.equal(tab.game.gameState.version, 2);
});

test('a stale action triggers a full refresh without silently replaying it on a different hand', async () => {
    const tab = page();
    await tab.join(state('playing'));
    tab.game.playCard(0);
    await tab.reply({ code: 'STALE_VERSION', error: 'Устаревший ход' }, 409);
    assert.equal(tab.last().url, roomPath + '/state');
    tab.game.playCard(0);
    assert.equal(tab.last().method, 'GET');
    await tab.reply(state('playing', { version: 3, hand: [] }));
    assert.equal(tab.game.myHand.length, 0);
    assert.equal(tab.requests.length, 4);
});

test('a failed poll blocks play and recovers a paused game with a full snapshot', async () => {
    const tab = page();
    await tab.join(state('playing', { gamePaused: true }));
    assert.equal(tab.delay(), 1000);
    assert.match(tab.nodes.roomConnectionNotice.textContent, /игрок/);
    tab.game.playCard(0);
    assert.equal(tab.requests.length, 2);
    await tab.tick();
    tab.last().reject(new TypeError('offline'));
    await tab.flush();
    assert.match(tab.nodes.roomConnectionNotice.textContent, /соединени/);
    tab.listeners.online();
    assert.equal(tab.last().url, roomPath + '/state');
    tab.game.playCard(0);
    assert.equal(tab.requests.length, 4);
    await tab.reply(state('playing', { version: 2 }));
    assert.ok(tab.game.canPlay());
});

test('only the current host can edit settings or start, and rejected settings are restored', async () => {
    const tab = page();
    const settings = { availableModes: [{ key: 'CLASSIC', name: 'Классика' }, { key: 'KHAPKI', name: 'Хапки' }],
        selectedModeKeys: ['KHAPKI'] };
    await tab.join(state('waiting', settings));
    const modes = tab.nodes.modeCheckboxes;
    const [classic, khapki] = modes.querySelectorAll();
    assert.equal(classic.disabled, true);
    modes.change();
    tab.game.startGame();
    assert.equal(tab.requests.length, 2);
    await tab.tick();
    await tab.reply(state('waiting', { ...settings, version: 2, playerIdx: 0 }));
    assert.equal(classic.disabled, false);
    khapki.checked = false;
    modes.change();
    assert.equal(khapki.checked, true);
    classic.checked = true;
    modes.change();
    assert.equal(tab.last().method, 'PATCH');
    assert.equal(tab.last().url, roomPath + '/settings');
    assert.deepEqual(tab.last().body.modeKeys, ['CLASSIC', 'KHAPKI']);
    await tab.reply({ code: 'BAD_SETTING', error: 'Ошибка режима' }, 400);
    assert.equal(classic.checked, false);
    tab.game.startGame();
    assert.equal(tab.last().url, roomPath + '/start');
});

test('leaving the waiting room forgets the credential and refreshes the menu', async () => {
    const tab = page();
    await tab.join(state('waiting'));
    tab.game.leaveRoom();
    assert.equal(tab.last().url, roomPath + '/leave');
    assert.equal(tab.last().method, 'POST');
    assert.equal(tab.last().body.version, 1);
    await tab.reply(null, 204);
    assert.equal(tab.storage.size, 0);
    assert.equal(tab.saved.size, 0);
    assert.equal(tab.game.gameState, null);
    assert.ok(tab.nodes.menuScreen.classList.contains('active'));
    assert.equal(tab.last().url, '/api/rooms');
});

for (const status of [401, 404, 410]) {
    test('resume HTTP ' + status + ' forgets the expired seat and permits a fresh join', async () => {
        const tab = page();
        await tab.join(state('playing'));
        const reload = page(tab.storage, tab.saved);
        await reload.reply({ code: 'GONE', error: 'Место освобождено' }, status);
        assert.equal(reload.storage.size, 0);
        assert.equal(reload.saved.size, 0);
        assert.ok(reload.nodes.menuScreen.classList.contains('active'));
        reload.game.joinRoom(roomId);
        assert.equal(reload.last().url, roomPath + '/join');
        assert.notEqual(reload.last().auth, tab.last().auth);
    });
}

test('only the joker owner gets one choice dialog across snapshots and submits once', async () => {
    const tab = page();
    const pending = { waitingForJokerChoice: true, pendingJoker: { card: hand[0], isFirstCard: true } };
    await tab.join(state('playing', pending));
    const modal = tab.document.getElementById('jokerChoiceModal');
    assert.ok(modal.open);
    await tab.tick();
    await tab.reply(state('playing', { version: 2, ...pending }));
    assert.equal(tab.document.getElementById('jokerChoiceModal'), modal);
    tab.game.playCard(0);
    tab.game.sendJokerChoice('high', '♠', 'low');
    tab.game.sendJokerChoice('high', '♠', 'low');
    assert.equal(tab.requests.length, 4);
    assert.equal(tab.last().url, roomPath + '/joker');
    assert.deepEqual(tab.last().body, { choice: 'high', suit: '♠', cardType: 'low', version: 2, actionId: tab.last().body.actionId });
    await tab.reply(state('playing', { version: 3, waitingForJokerChoice: true }));
    assert.equal(tab.document.getElementById('jokerChoiceModal'), undefined);
    tab.game.sendJokerChoice('low');
    assert.equal(tab.requests.length, 4);
});

test('restoring an ending round uses the server deadline for the countdown and transition poll', async () => {
    const tab = page();
    await tab.join(state('playing', { trickCompleted: true, transitionAt: 100650,
        roundFinished: { roundNumber: 1, totalRounds: 2, playersScores: [{ name: 'Masha', bid: 1, tricks: 1 }] } }));
    assert.equal(tab.document.getElementById('countdownTimer').textContent, '1');
    tab.game.playCard(0);
    assert.equal(tab.requests.length, 2);
    const firstDelay = tab.delay();
    assert.ok(firstDelay <= 700);
    await tab.tick();
    if (tab.requests.length === 2) {
        assert.ok(firstDelay + tab.delay() <= 700);
        await tab.tick();
    }
    assert.equal(tab.last().url, roomPath + '/state?version=1');
    await tab.reply(state('playing', { version: 2 }));
    assert.equal(tab.document.getElementById('roundFinishedNotification'), undefined);
});

test('a Kozel round can continue, then final results stop polling and release the saved credential', async () => {
    const tab = page();
    const kozel = { gameType: 'kozel', kozel: { deckCount: 0 },
        roundSummary: { playerNames: ['Sasha', 'Masha'], roundPoints: [40, 80], penalties: [1, 0], totalPenalties: [1, 0] } };
    await tab.join(state('roundEnd', kozel));
    tab.nodes.controlArea.byClass('btn-primary')[0].onclick();
    assert.equal(tab.last().url, roomPath + '/continue');
    await tab.reply(state('finished', { ...kozel, version: 2 }));
    assert.ok(tab.nodes.resultsScreen.classList.contains('active'));
    assert.equal(tab.storage.size, 0);
    assert.equal(tab.saved.size, 0);
    assert.equal(tab.delay(), Infinity);
    tab.listeners.online();
    assert.equal(tab.requests.length, 3);
});

test('a reload during a joker submission resends the original choice and identifier after a server interruption', async () => {
    const tab = page();
    await tab.join(state('playing', { waitingForJokerChoice: true, pendingJoker: { card: hand[0], isFirstCard: false } }));
    tab.game.sendJokerChoice('low');
    const sent = tab.last();
    await tab.reply({ error: 'Сервер перезапускается' }, 503);
    assert.ok(tab.nodes.gameScreen.inert);
    const reload = page(tab.storage);
    assert.equal(reload.last().url, roomPath + '/joker');
    assert.equal(reload.last().auth, sent.auth);
    assert.deepEqual(reload.last().body, sent.body);
    await reload.reply(state('playing', { version: 2, trickLeader: 0 }));
    assert.equal(reload.document.getElementById('jokerChoiceModal'), undefined);
    assert.equal(reload.delay(), 1000);
});

test('a mismatched snapshot cannot replace the private hand, and a fresh poll restores the correct room', async () => {
    const tab = page();
    await tab.join(state('playing'));
    await tab.tick();
    await tab.reply(state('playing', { version: 2, hand: [], roomId: 'DEFA98' }));
    assert.equal(tab.game.roomId, roomId);
    assert.equal(tab.game.myHand[0].rank, '8');
    assert.ok(tab.nodes.gameScreen.inert);
    await tab.tick();
    assert.equal(tab.last().url, roomPath + '/state');
    await tab.reply(state('playing', { version: 3, hand: [] }));
    assert.equal(tab.game.myHand.length, 0);
    assert.ok(!tab.nodes.gameScreen.inert);
});

test('losing a seat clears the displayed cards as well as the saved token', async () => {
    const tab = page();
    await tab.join(state('playing'));
    assert.equal(tab.nodes.playerHand.children.length, 1);
    await tab.tick();
    await tab.reply({ error: 'Комната закрыта' }, 410);
    assert.equal(tab.nodes.playerHand.children.length, 0);
    assert.equal(tab.game.myHand.length, 0);
    assert.equal(tab.storage.size, 0);
    assert.equal(tab.saved.size, 0);
    assert.equal(tab.last().url, '/api/rooms');
    await tab.reply(lobby);
    assert.match(tab.nodes.connectionStatus.textContent, /закрыта/);
});

test('a rejected full state refresh backs off rather than starting an immediate request loop', async () => {
    const tab = page();
    await tab.join(state('playing'));
    const reload = page(tab.storage);
    await reload.reply({ error: 'Нет доступа' }, 403);
    assert.equal(reload.requests.length, 1);
    assert.ok(reload.nodes.menuScreen.inert);
    await reload.tick();
    assert.equal(reload.last().url, roomPath + '/state');
});

test('a page with disabled tab storage can still resume after a failed poll', async () => {
    const tab = page(null);
    await tab.join(state('playing'));
    const token = tab.last().auth;
    await tab.tick();
    tab.last().reject(new TypeError('offline'));
    await tab.flush();
    await tab.tick();
    assert.equal(tab.last().url, roomPath + '/state');
    assert.equal(tab.last().auth, token);
    await tab.reply(state('playing', { version: 2 }));
    assert.ok(tab.game.canPlay());
});

test('after closing a tab, the menu offers a named seat without sending its token before a click', async () => {
    const first = page();
    await first.join(state('playing'));
    const token = first.last().auth;
    assert.ok(first.saved.size);
    assert.doesNotMatch([...first.saved.values()].join(''), /hand|cardsOnTable|pendingJoker/);
    const fresh = page(new Map(), first.saved);
    assert.equal(fresh.last().url, '/api/rooms');
    assert.equal(fresh.last().auth, undefined);
    await fresh.reply(lobby);
    assert.equal(fresh.storage.size, 0);
    const list = fresh.nodes.savedSeats;
    assert.match(list.textContent, /Masha/);
    assert.match(list.textContent, /ABC123/);
    assert.match(list.textContent, /Покер/);
    assert.doesNotMatch(list.textContent, /[a-f0-9]{64}/);
    list.byClass('room-join-btn')[0].onclick();
    assert.equal(fresh.last().auth, token);
    assert.equal(fresh.last().url, roomPath + '/state');
    await fresh.reply(state('playing'));
    assert.equal(fresh.game.myHand[0].rank, '8');
    assert.equal(page(fresh.storage, fresh.saved).last().auth, token);
});

test('each tab keeps its own seat even with two seats in one room, and a stale one is removed independently', async () => {
    const host = page();
    await host.join(state('waiting', { playerIdx: 0 }));
    const guest = page(new Map(), host.saved);
    await guest.join(state('waiting'));
    assert.notEqual(host.last().auth, guest.last().auth);
    assert.equal(page(host.storage, host.saved).last().auth, host.last().auth);
    assert.equal(page(guest.storage, host.saved).last().auth, guest.last().auth);
    const fresh = page(new Map(), host.saved);
    const seats = fresh.nodes.savedSeats;
    assert.equal(seats.byClass('room-item').length, 2);
    seats.byClass('room-item').find(row => row.textContent.includes('Sasha')).byClass('room-join-btn')[0].onclick();
    assert.equal(fresh.last().auth, host.last().auth);
    await fresh.reply({ error: 'Место освобождено' }, 401);
    assert.equal(seats.byClass('room-item').length, 1);
    assert.match(seats.textContent, /Masha/);
    seats.byClass('room-join-btn')[0].onclick();
    assert.equal(fresh.last().auth, guest.last().auth);
});

test('a later snapshot extends a saved seat, and the menu drops it at the server deadline', async () => {
    const first = page();
    await first.join(state('playing', { expiresAt: 106000 }));
    await first.tick();
    await first.reply(state('playing', { expiresAt: 108000, version: 2 }));
    const fresh = page(new Map(), first.saved);
    await fresh.reply(lobby);
    assert.ok(!fresh.nodes.savedSeatsPanel.hidden);
    assert.equal(fresh.delay(), 8000);
    await fresh.tick();
    assert.equal(fresh.saved.size, 0);
    assert.equal(fresh.nodes.savedSeatsPanel.hidden, true);
});

test('returning to the menu on pause keeps the seat and cancels an in-flight poll without leaving', async () => {
    const tab = page();
    await tab.join(state('playing', { gamePaused: true }));
    const auth = tab.last().auth;
    await tab.tick();
    const poll = tab.last();
    const button = tab.nodes.roomConnectionNotice.byClass('room-join-btn')[0];
    assert.match(button.textContent, /В меню/);
    button.onclick();
    assert.equal(tab.last().url, '/api/rooms');
    assert.equal(tab.storage.size, 0);
    assert.equal(tab.requests.some(({ url }) => url.endsWith('/leave')), false);
    poll.respond(state('playing', { version: 2 }), 200);
    await tab.flush();
    assert.ok(tab.nodes.menuScreen.classList.contains('active'));
    tab.nodes.savedSeats.byClass('room-join-btn')[0].onclick();
    assert.equal(tab.last().auth, auth);
    assert.equal(tab.last().url, roomPath + '/state');
});

test('a blocked localStorage still permits tab reload and continuing a paused game on this page', async () => {
    const tab = page(new Map(), null);
    await tab.join(state('playing', { gamePaused: true }));
    const token = tab.last().auth;
    assert.equal(page(tab.storage, null).last().auth, token);
    tab.nodes.roomConnectionNotice.byClass('room-join-btn')[0].onclick();
    tab.nodes.savedSeats.byClass('room-join-btn')[0].onclick();
    assert.equal(tab.last().auth, token);
});

test('another tab leaving a room removes its saved row from an open menu without a network request', async () => {
    const room = page();
    await room.join(state('waiting'));
    const menu = page(new Map(), room.saved);
    await menu.reply(lobby);
    assert.ok(!menu.nodes.savedSeatsPanel.hidden);
    const [key] = room.saved.keys();
    room.game.leaveRoom();
    await room.reply(null, 204);
    menu.listeners.storage({ key });
    assert.ok(menu.nodes.savedSeatsPanel.hidden);
    assert.equal(menu.requests.length, 1);
});
