const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const script = readFileSync(require.resolve('../public/game.js'), 'utf8');
const seat = { roomId: 'ABC123', resumeToken: 'seat-token', playerIdx: 1 };
const players = [{ name: 'Sasha' }, { name: 'Masha' }];
const hand = [{ rank: '8', suit: '♥', value: 8 }];

function state(gameState, changes = {}) {
    return {
        roomId: seat.roomId, gameType: 'poker', players, gameState, hand,
        currentPlayer: 1, trickLeader: 1, cardsOnTable: [], currentTrick: 0,
        gamePaused: false, waitingForJokerChoice: false, trickCompleted: false, ...changes,
    };
}

// Each VM is a fresh page. Only the supplied storage survives a page reload.
function page(storage = new Map(), url = 'https://table.test/') {
    const listeners = new Map();
    const sent = [];
    const socket = {
        connected: true,
        connect() { this.connected = true; listeners.get('connect')(); },
        on(name, callback) { listeners.set(name, callback); },
        emit(name, payload) { sent.push({ name, payload: JSON.parse(JSON.stringify(payload || {})) }); },
    };
    const nodes = new Map();
    for (const id of ['displayRoomId', 'connectionStatus', 'roomConnectionNotice', 'waitingScreen', 'gameScreen', 'menuScreen']) {
        nodes.set(id, { textContent: '', classList: { contains: () => false, toggle() {} } });
    }
    nodes.set('playerName', { value: '' });
    nodes.set('gameTypeSelect', { value: 'poker' });
    nodes.set('roomIdInput', { value: '' });
    nodes.set('shareRoomBtn', { hidden: true });
    const scripts = [];
    const document = {
        getElementById: id => nodes.get(id) || null,
        createElement: tag => ({ tag }), head: { append: script => scripts.push(script) },
        documentElement: { classList: new Set() },
    };
    const context = vm.createContext({
        io(options) { socket.connected = options?.autoConnect !== false; return socket; },
        document, location: new URL(url), URL, URLSearchParams,
        sessionStorage: {
            getItem: key => storage.get(key) || null,
            setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key),
        },
        console: { log() {}, warn() {}, error() {} },
        setInterval() {}, setTimeout() {}, clearTimeout() {}, alert() {},
    });
    const game = vm.runInContext(script + '\ngame', context);
    const screens = [];
    const jokerDialogs = [];
    game.showScreen = id => screens.push(id);
    game.updatePlayersList = () => {};
    game.updateGameDisplay = () => {};
    game.showResults = () => game.showScreen('resultsScreen');
    game.showJokerChoiceModal = (card, trick, first) => {
        jokerDialogs.push({ card, trick, first });
        nodes.set('jokerChoiceModal', { remove: () => nodes.delete('jokerChoiceModal') });
    };
    const receive = (name, data) => listeners.get(name)?.(data);
    if (socket.connected) receive('connect');
    return { game, receive, sent, storage, screens, socket, nodes, jokerDialogs, scripts, context };
}

test('a Telegram lobby shares a clean HTTPS invite that prefills the web menu without joining', () => {
    const tab = page(undefined, 'https://table.test/?tg=1&other=private#secret');
    assert.equal(tab.scripts[0]?.src, 'https://telegram.org/js/telegram-web-app.js');
    assert.equal(tab.socket.connected, false);
    const calls = [];
    tab.context.Telegram = { WebApp: {
        initData: 'signed-launch', initDataUnsafe: { user: { first_name: 'Fake' } },
        ready: () => calls.push('ready'), expand: () => calls.push('expand'),
        openTelegramLink: link => calls.push(link),
    } };
    tab.scripts[0].onload();
    assert.deepEqual(calls, ['ready', 'expand']);
    assert.equal(tab.socket.connected, true);
    assert.equal(tab.socket.auth.initData, 'signed-launch');
    assert.equal(tab.nodes.get('playerName').value, '');
    tab.receive('telegramName', 'Лев');
    assert.equal(tab.nodes.get('playerName').value, 'Лев');
    tab.receive('roomCreated', { ...seat, state: state('waiting', { gameType: 'kozel' }) });
    const button = tab.nodes.get('shareRoomBtn');
    assert.equal(button.hidden, false);
    button.onclick();
    const share = new URL(calls.pop());
    assert.equal(share.origin + share.pathname, 'https://t.me/share/url');
    const invite = share.searchParams.get('url');
    assert.equal(invite, 'https://table.test/?room=ABC123&game=kozel');
    tab.receive('gameState', state('playing', { gameType: 'kozel' }));
    button.onclick();
    assert.equal(calls.length, 2);

    const web = page(undefined, invite);
    assert.equal(web.scripts.length, 0);
    assert.equal(web.nodes.get('shareRoomBtn').hidden, true);
    assert.equal(web.nodes.get('roomIdInput').value, 'ABC123');
    assert.equal(web.nodes.get('gameTypeSelect').value, 'kozel');
    assert.deepEqual(web.sent, []);
    web.nodes.get('playerName').value = 'Guest';
    web.game.joinRoom();
    assert.deepEqual(web.sent[0], { name: 'joinRoom', payload: { roomId: 'ABC123', gameType: 'kozel', playerName: 'Guest' } });
});

test('bad invites are ignored and a failed Telegram SDK still permits guest play', () => {
    for (const query of ['room=ABC12Z&game=kozel', 'room=ABC123&game=other']) {
        const tab = page(undefined, 'https://table.test/?' + query);
        assert.equal(tab.nodes.get('roomIdInput').value, '');
        assert.equal(tab.nodes.get('gameTypeSelect').value, 'poker');
    }
    const tab = page(undefined, 'https://table.test/#tgWebAppData=launch');
    tab.scripts[0].onerror();
    assert.equal(tab.socket.auth, undefined);
    assert.equal(tab.nodes.get('shareRoomBtn').hidden, true);
    tab.nodes.get('playerName').value = 'Guest';
    tab.game.createRoom();
    assert.equal(tab.sent[0].name, 'createRoom');
});

test('a reload resumes the seat with its tab credential and restores a private hand', () => {
    const tab = page();
    tab.receive('roomJoined', { ...seat, state: state('waiting') });
    const reload = page(tab.storage);
    assert.deepEqual(reload.sent.filter(m => m.name === 'resumeRoom'), [
        { name: 'resumeRoom', payload: { roomId: 'ABC123', resumeToken: 'seat-token' } },
    ]);
    assert.equal(page().sent.some(m => m.name === 'resumeRoom'), false);
    reload.receive('roomResumed', { ...seat, state: state('bidding') });
    assert.equal(reload.screens.at(-1), 'gameScreen');
    assert.equal(reload.game.myHand[0].rank, '8');
    assert.equal(reload.game.playerIdx, 1);
    reload.game.makeBid(1);
    assert.deepEqual(reload.sent.at(-1), { name: 'makeBid', payload: { roomId: 'ABC123', bid: 1 } });
});

test('lobby seat updates transfer host controls and a closed room clears the tab once', () => {
    const tab = page();
    tab.receive('roomJoined', { ...seat, state: state('waiting') });
    tab.game.startGame();
    assert.equal(tab.sent.some(m => m.name === 'startGame'), false);
    tab.receive('playerLeft', state('waiting', { playerIdx: 0 }));
    tab.game.startGame();
    assert.equal(tab.sent.at(-1).name, 'startGame');
    tab.receive('roomClosed', { reason: 'Комната закрыта' });
    tab.receive('roomClosed', { reason: 'Комната закрыта' });
    assert.deepEqual(tab.screens.filter(id => id === 'menuScreen'), ['menuScreen']);
    assert.equal(tab.storage.size, 0);
    assert.equal(tab.game.gameState, null);
});

test('resume rejection forgets an expired room and leaves the menu ready to join', () => {
    const tab = page();
    tab.receive('roomCreated', { ...seat, state: state('waiting') });
    const reload = page(tab.storage);
    reload.receive('resumeFailed', { reason: 'Место освобождено' });
    assert.equal(reload.screens.at(-1), 'menuScreen');
    assert.equal(reload.storage.size, 0);
    assert.equal(page(reload.storage).sent.some(m => m.name === 'resumeRoom'), false);
});

test('only the current host can edit the lobby mode checkboxes', () => {
    const tab = page();
    const mode = { key: 'CLASSIC', name: 'Классика' };
    const input = { dataset: { modeKey: 'CLASSIC' }, parentElement: { style: {} } };
    const khapki = { dataset: { modeKey: 'KHAPKI' }, parentElement: { style: {} } };
    const container = {
        dataset: {},
        querySelectorAll: () => [input, khapki],
        addEventListener(event, handler) { this[event] = handler; },
    };
    tab.nodes.set('modeHelp', {});
    tab.nodes.set('modeCheckboxes', container);
    const settings = { availableModes: [mode, { key: 'KHAPKI', name: 'Хапки' }], selectedModeKeys: ['KHAPKI'] };
    tab.receive('roomJoined', { ...seat, state: state('waiting', settings) });
    tab.game.updateRoomSettings();
    assert.equal(input.disabled, true);
    container.change();
    assert.equal(tab.sent.some(m => m.name === 'setRoomModes'), false);
    tab.receive('playerLeft', state('waiting', { ...settings, playerIdx: 0 }));
    tab.game.updateRoomSettings();
    assert.equal(input.disabled, false);
    container.change();
    assert.deepEqual(tab.sent.at(-1), {
        name: 'setRoomModes', payload: { roomId: 'ABC123', modeKeys: ['KHAPKI'] },
    });
    khapki.checked = false;
    container.change();
    assert.equal(khapki.checked, true);
    assert.equal(input.checked, false);
});

test('a Kozel seat resumes at round end and its final results release the saved credential', () => {
    const tab = page();
    tab.receive('roomResumed', { ...seat, state: state('roundEnd', { gameType: 'kozel' }) });
    assert.equal(tab.screens.at(-1), 'gameScreen');
    assert.equal(tab.game.gameState.gameState, 'roundEnd');
    tab.receive('gameState', state('finished', { gameType: 'kozel' }));
    tab.receive('gameFinished', state('finished', { gameType: 'kozel' }));
    assert.deepEqual(tab.screens.filter(id => id === 'resultsScreen'), ['resultsScreen']);
    assert.equal(page(tab.storage).sent.some(m => m.name === 'resumeRoom'), false);
});

test('a paused table blocks stale controls until the seat and private hand are restored', () => {
    const tab = page();
    tab.receive('roomJoined', { ...seat, state: state('waiting') });
    tab.receive('gameStarted', state('playing'));
    tab.receive('gameState', state('playing', { gamePaused: true }));
    assert.equal(tab.screens.at(-1), 'gameScreen');
    assert.match(tab.nodes.get('roomConnectionNotice').textContent, /игрок|соединени/i);
    tab.game.playCard(0);
    assert.equal(tab.sent.some(m => m.name === 'playCard'), false);
    tab.socket.connected = false;
    tab.receive('disconnect');
    tab.socket.connected = true;
    tab.receive('connect');
    tab.game.playCard(0);
    assert.equal(tab.sent.some(m => m.name === 'playCard'), false);
    tab.receive('roomResumed', { ...seat, state: state('playing') });
    tab.game.playCard(0);
    tab.game.playCard(0);
    assert.deepEqual(tab.sent.filter(m => m.name === 'playCard'), [
        { name: 'playCard', payload: { roomId: 'ABC123', cardIdx: 0, action: null } },
    ]);
});

test('only the joker owner gets one choice dialog across repeated snapshots and submits once', () => {
    const tab = page();
    const pending = state('playing', {
        waitingForJokerChoice: true, pendingJoker: { card: hand[0], isFirstCard: true },
    });
    tab.receive('roomResumed', { ...seat, state: pending });
    tab.receive('gameState', pending);
    assert.deepEqual(tab.jokerDialogs, [{ card: hand[0], trick: 1, first: true }]);
    tab.game.playCard(0);
    tab.game.sendJokerChoice('high', '♠', 'low');
    tab.game.sendJokerChoice('high', '♠', 'low');
    assert.equal(tab.sent.filter(m => m.name === 'playCard').length, 0);
    assert.deepEqual(tab.sent.filter(m => m.name === 'jokerChoice'), [
        { name: 'jokerChoice', payload: { roomId: 'ABC123', choice: 'high', suit: '♠', cardType: 'low' } },
    ]);
    tab.receive('gameState', state('playing', { waitingForJokerChoice: true }));
    assert.equal(tab.nodes.has('jokerChoiceModal'), false);
    tab.game.sendJokerChoice('low');
    assert.equal(tab.sent.filter(m => m.name === 'jokerChoice').length, 1);
    tab.receive('gameState', state('playing', { trickCompleted: true }));
    tab.game.playCard(0);
    assert.equal(tab.sent.filter(m => m.name === 'playCard').length, 0);
});
