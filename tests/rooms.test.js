const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const registerRooms = require('../rooms');

function setup(botToken = '') {
    const sockets = new Map();
    const timers = new Map();
    let onConnection;
    let nextId = 0;
    function broadcast(group, event, data) {
        for (const socket of sockets.values()) {
            if (!group || socket.groups.has(group)) socket.emit(event, data);
        }
    }
    const io = {
        on(event, handler) { if (event === 'connection') onConnection = handler; },
        emit(event, data) { broadcast(null, event, data); },
        to(group) { return { emit: (event, data) => broadcast(group, event, data) }; },
        in(group) {
            return {
                socketsLeave(roomId) {
                    for (const socket of sockets.values()) {
                        if (socket.groups.has(group)) socket.groups.delete(roomId);
                    }
                },
            };
        },
    };
    const clock = {
        setTimeout(handler, ms) {
            const id = ++nextId;
            timers.set(id, { handler, ms });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    };
    registerRooms(io, clock, botToken);
    function connect(auth) {
        const id = 'client-' + ++nextId;
        const handlers = new Map();
        const messages = [];
        const socket = {
            id, groups: new Set([id]), messages, handshake: { auth },
            on(event, handler) { handlers.set(event, handler); },
            emit(event, data) { messages.push({ event, data: JSON.parse(JSON.stringify(data)) }); },
            send(event, data) { handlers.get(event)(data); },
            last(event) { return messages.filter(m => m.event === event).at(-1)?.data; },
            join(group) { this.groups.add(group); },
            disconnect() { sockets.delete(id); this.send('disconnect', 'transport close'); },
        };
        sockets.set(id, socket);
        onConnection(socket);
        return socket;
    }
    function lobby(type, count) {
        const players = Array.from({ length: count }, connect);
        players[0].send('createRoom', { playerName: 'A', gameType: type });
        const roomId = players[0].last('roomCreated').roomId;
        for (let i = 1; i < count; i++) players[i].send('joinRoom', { roomId, playerName: 'Friend ' + i, gameType: type });
        return { roomId, players };
    }
    function advance(ms) {
        for (const [id, timer] of [...timers]) {
            if (timer.ms === ms && timers.delete(id)) timer.handler();
        }
    }
    return { connect, lobby, advance };
}

function signedLaunch(firstName, date = Math.floor(Date.now() / 1000)) {
    const user = JSON.stringify({ id: 123456789, first_name: firstName });
    const key = createHmac('sha256', 'WebAppData').update('test-only').digest();
    const hash = createHmac('sha256', key).update(`auth_date=${date}\nquery_id=a+b\nuser=${user}`).digest('hex');
    return new URLSearchParams({ user, hash, query_id: 'a+b', auth_date: date }).toString();
}

test('signed Telegram names override create/join payloads at the same table as web guests', () => {
    const { connect } = setup('test-only');
    const host = connect({ initData: signedLaunch('  Лев & К  ') });
    assert.equal(host.last('telegramName'), 'Лев & К');
    host.send('createRoom', { playerName: 'Fake' });
    const { roomId } = host.last('roomCreated');
    const friend = connect({ initData: signedLaunch('Ира') });
    friend.send('joinRoom', { roomId, playerName: 'Fake' });
    const guest = connect({ telegramId: 123456789, first_name: 'Fake' });
    guest.send('joinRoom', { roomId, playerName: ' Web ' });
    assert.deepEqual(guest.last('roomJoined').state.players.map(p => p.name), ['Лев & К', 'Ира', 'Web']);
    assert.doesNotMatch(JSON.stringify(guest.messages), /telegramName|123456789|initData|query_id/);
});

test('bad signatures, duplicate fields and expired or future Telegram claims cannot create a seat', () => {
    const { connect } = setup('test-only');
    const now = Math.floor(Date.now() / 1000);
    const valid = signedLaunch('Alice');
    for (const initData of [valid.replace('Alice', 'Bob'), valid + '&user=x', 'hash=ff',
        signedLaunch('Alice', now - 86401), signedLaunch('Alice', now + 3600), signedLaunch('Alice', 'bad')]) {
        const client = connect({ initData });
        assert.equal(client.last('telegramName'), undefined);
        client.send('createRoom', { playerName: 'Fake' });
        assert.equal(client.last('roomCreated'), undefined);
        assert.ok(client.last('error'));
    }
});

test('without a bot token a Telegram launch uses the usual guest name checks', () => {
    const guest = setup().connect({ initData: signedLaunch('Alice') });
    assert.equal(guest.last('telegramName'), undefined);
    guest.send('createRoom', { telegramId: 123456789 });
    assert.ok(guest.last('error'));
    guest.send('createRoom', { playerName: 'Guest' });
    assert.equal(guest.last('roomCreated').state.players[0].name, 'Guest');
});

test('the remaining lobby player becomes host and can start with the correct seat', () => {
    const { players: [host, next, guest], roomId } = setup().lobby('poker', 3);
    host.disconnect();
    assert.equal(next.last('playerLeft').playerIdx, 0);
    assert.equal(guest.last('playerLeft').playerIdx, 1);
    next.send('startGame', { roomId });
    assert.equal(guest.last('gameState').gameState, 'bidding');
    assert.equal(guest.last('gameState').hand.length, 1);
});

test('a late arrival is kept out of a running poker round', () => {
    const env = setup();
    const { players, roomId } = env.lobby('poker', 2);
    players[0].send('startGame', { roomId });
    const late = env.connect();
    late.send('joinRoom', { roomId, playerName: 'Late', gameType: 'poker' });
    assert.equal(late.last('roomJoined'), undefined);
    assert.ok(late.last('error'));
    assert.equal(players[0].last('gameState').players.length, 2);
});

test('a disconnected bidder can recover the same hand and the timeout is cancelled', () => {
    const env = setup();
    const { players: [host, guest], roomId } = env.lobby('poker', 2);
    const { resumeToken } = guest.last('roomJoined');
    host.send('startGame', { roomId });
    const oldHand = guest.last('gameState').hand;
    guest.disconnect();
    assert.equal(host.last('gameState').gamePaused, true);
    const back = env.connect();
    back.send('resumeRoom', { roomId, resumeToken });
    assert.deepEqual(back.last('roomResumed').state.hand, oldHand);
    assert.equal(back.last('gameState'), undefined);
    env.advance(60000);
    assert.equal(host.last('roomClosed'), undefined);
    back.send('makeBid', { roomId, bid: 0 });
    assert.equal(host.last('bidMade').players[1].bid, 0);
});

test('active rooms survive both sockets going offline and expire if one player stays away', () => {
    const env = setup();
    const { players: [host, guest], roomId } = env.lobby('kozel', 2);
    host.send('startGame', { roomId });
    const { resumeToken } = host.last('roomCreated');
    host.disconnect();
    guest.disconnect();
    const back = env.connect();
    back.send('resumeRoom', { roomId, resumeToken });
    assert.equal(back.last('roomResumed').state.gamePaused, true);
    env.advance(60000);
    assert.ok(back.last('roomClosed'));
    back.send('createRoom', { playerName: 'Again', gameType: 'poker' });
    assert.notEqual(back.last('roomCreated').roomId, roomId);
});

test('Kozel preserves seats at the round break and publishes final results once', () => {
    const env = setup();
    const { players, roomId } = env.lobby('kozel', 2);
    players[0].send('startGame', { roomId });
    function playRound() {
        for (let turn = 0; turn < 36; turn++) {
            const state = players[0].last('gameState');
            const defense = state.cardsOnTable.some(entry => !entry.trickComplete);
            players[state.currentPlayer].send('playCard', { roomId, cardIdx: [0], action: defense ? 'discard' : 'attack' });
        }
    }
    playRound();
    assert.equal(players[0].last('gameState').gameState, 'roundEnd');
    const { resumeToken } = players[1].last('roomJoined');
    players[1].disconnect();
    players[0].send('kozelContinue', { roomId });
    assert.equal(players[0].last('gameState').gameState, 'roundEnd');
    assert.equal(players[0].last('gameState').players.length, 2);
    players[1] = env.connect();
    players[1].send('resumeRoom', { roomId, resumeToken });
    players[0].send('kozelContinue', { roomId });
    playRound();
    for (const player of players) {
        assert.equal(player.last('gameFinished').gameState, 'finished');
        assert.equal(player.messages.filter(m => m.event === 'gameFinished').length, 1);
    }
});

test('poker announces a completed trick once and starts the next deal when all seats return', () => {
    const env = setup();
    const { players: [host, guest], roomId } = env.lobby('poker', 2);
    host.send('startGame', { roomId });
    guest.send('makeBid', { roomId, bid: 0 });
    host.send('makeBid', { roomId, bid: 0 });
    for (const player of [guest, host]) {
        player.send('playCard', { roomId, cardIdx: 0 });
        if (player.last('gameState').pendingJoker) {
            player.send('jokerChoice', { roomId, choice: 'high', suit: '♥', cardType: 'high' });
        }
    }
    const completed = host.messages.filter(m => m.event === 'cardPlayed' && m.data.trickCompleted);
    assert.equal(completed.length, 1);
    assert.equal(host.last('roundFinished').roundNumber, 1);
    const { resumeToken } = guest.last('roomJoined');
    guest.disconnect();
    env.advance(5000);
    assert.equal(host.last('gameState').roundNumber, 1);
    env.connect().send('resumeRoom', { roomId, resumeToken });
    const next = host.last('gameState');
    assert.equal(next.roundNumber, 2);
    assert.equal(next.hand.length, 2);
    assert.equal(next.gamePaused, false);
});

test('room settings belong to the host and a public snapshot contains no hand or seat credentials', () => {
    const { players: [host, guest], roomId } = setup().lobby('poker', 2);
    guest.send('setRoomModes', { roomId, modeKeys: ['MISER'] });
    assert.ok(guest.last('error'));
    host.send('setRoomModes', { roomId, modeKeys: ['BLIND'] });
    host.send('startGame', { roomId });
    const publicState = guest.last('gameStarted');
    assert.equal(publicState.mode, '👁️ Слепая');
    assert.equal('hand' in publicState, false);
    assert.ok(publicState.players.every(player => !('resumeToken' in player) && !('socketId' in player)));
    guest.send('makeBid', { roomId, bid: 0 });
    assert.equal(guest.last('gameState').hand.length, 18);
    assert.deepEqual(host.last('gameState').hand, []);
});

test('a late disconnect from the previous transport cannot pause a restored seat', () => {
    const env = setup();
    const { players: [host, guest], roomId } = env.lobby('poker', 2);
    host.send('startGame', { roomId });
    const back = env.connect();
    back.send('resumeRoom', { roomId, resumeToken: guest.last('roomJoined').resumeToken });
    assert.ok(guest.last('roomClosed'));
    assert.equal(guest.groups.has(roomId), false);
    guest.disconnect();
    env.advance(60000);
    back.send('makeBid', { roomId, bid: 0 });
    assert.equal(host.last('gameState').players[1].bid, 0);
    assert.equal(host.last('gameState').gamePaused, false);
});
