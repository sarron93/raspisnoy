const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { PrismaClient } = require('@prisma/client');
// The same file the server gives to the browser.
const { io } = require(path.join(path.dirname(require.resolve('socket.io/package.json')), 'client-dist/socket.io.js'));
const { createGameServer } = require('../../dist/src/server');

const hex = bytes => randomBytes(bytes).toString('hex');
const MINUTE = 60000;

async function until(condition, what) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (await condition()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('no ' + what);
}

async function environment(t) {
    const db = new PrismaClient();
    const rooms = new Set();
    const sockets = new Set();
    let now = Date.now();
    let game;
    async function start() {
        game = createGameServer(db, () => now);
        game.server.listen(0, '127.0.0.1');
        await once(game.server, 'listening');
    }

    class Player {
        constructor(name) {
            this.name = name;
            this.token = hex(32);
        }

        async connect() {
            this.socket = io('http://127.0.0.1:' + game.server.address().port,
                { transports: ['websocket'], forceNew: true, reconnection: false });
            sockets.add(this.socket);
            this.socket.on('state', state => { this.pushed = state; });
            await new Promise((resolve, reject) => this.socket.on('connect', resolve).on('connect_error', reject));
            return this;
        }

        async send(event, payload = {}) {
            const reply = await this.socket.timeout(5000).emitWithAck(event, payload);
            if (reply.state) this.state = reply.state;
            return reply;
        }

        async enter(roomId = null, data = {}) {
            const reply = await this.send('enter', { token: this.token, roomId, data: { playerName: this.name, ...data } });
            if (reply.state) rooms.add(reply.state.roomId);
            return reply;
        }

        resume(roomId = this.state.roomId) { return this.send('resume', { token: this.token, roomId }); }

        command(kind, data = {}, version = this.state.version) {
            return { token: this.token, roomId: this.state.roomId, kind, version, actionId: hex(16), data };
        }

        act(kind, data) { return this.send('act', this.command(kind, data)); }
    }

    t.after(async () => {
        for (const socket of sockets) socket.disconnect();
        await game.close();
        await db.room.deleteMany({ where: { id: { in: [...rooms] } } });
        await db.$disconnect();
    });
    await start();
    const join = name => new Player(name).connect();
    async function table(names, data) {
        const players = await Promise.all(names.map(join));
        for (const player of players) {
            const reply = await player.enter(players[0].state?.roomId, player === players[0] ? data : {});
            assert.ok(reply.state, JSON.stringify(reply.error));
        }
        await players[0].resume();
        return players;
    }
    return { db, join, table, jump(ms) { now += ms; }, async restart() { await game.close(); await start(); } };
}

const codeOf = reply => reply.error?.code;

test('a repeated entry keeps one seat, and the room follows the choices of its creator', async t => {
    const { db, join } = await environment(t);
    const host = await join('Саша');
    assert.equal(codeOf(await host.enter(null, { shuffleMode: 'other' })), 'invalid_shuffle');
    assert.equal(codeOf(await host.enter(null, { playerName: ' ' })), 'invalid_name');
    const choices = { maxPlayers: 2, shuffleMode: 'home', turnLimit: 30 };
    const [first, second] = await Promise.all([host.enter(null, choices), host.enter(null, choices)]);
    const { roomId } = first.state;
    assert.equal(second.state.roomId, roomId);
    assert.equal(await db.roomPlayer.count({ where: { roomId } }), 1);

    const { lobby } = await (await join('Зритель')).send('lobby');
    const { shuffleMode, playerCount, maxPlayers, hasSpace } = lobby.rooms.find(room => room.hostName === 'Саша');
    assert.ok(!JSON.stringify(lobby).includes(roomId));
    assert.deepEqual([shuffleMode, playerCount, maxPlayers, hasSpace], ['home', 1, 2, true]);

    const guest = await join('Юля');
    assert.equal(codeOf(await guest.enter(roomId, { playerName: 'саша' })), 'name_taken');
    await guest.enter(roomId, { shuffleMode: 'uniform', turnLimit: 5 });
    assert.deepEqual([guest.state.playerIdx, guest.state.shuffleMode, guest.state.turnLimit], [1, 'home', 30]);
    await until(() => host.pushed?.players.length === 2, 'news about the guest');
    assert.ok((await (await join('Третий')).enter(roomId)).error);
    assert.equal(codeOf(await guest.act('start')), 'not_host');
});

test('a repeated command is executed once, an outdated one is refused, and nobody sees other hands', async t => {
    const { db, join, table } = await environment(t);
    const [host, guest] = await table(['Аня', 'Лев']);
    const start = host.command('start');
    const [one, two] = await Promise.all([host.send('act', start), host.send('act', start)]);
    assert.equal(one.state.gameState, 'bidding');
    assert.equal(two.state.version, one.state.version);
    assert.equal(codeOf(await host.send('act', { ...start, kind: 'bid', data: { bid: 0 } })), 'action_conflict');

    await until(() => guest.pushed?.gameState === 'bidding', 'deal for the guest');
    const { hand } = guest.pushed;
    assert.equal(hand.length, 1);
    assert.notDeepEqual(hand, one.state.hand);
    const seen = JSON.stringify(guest.pushed);
    for (const secret of ['token', 'playerId', 'deck', host.token]) assert.ok(!seen.includes(`"${secret}"`), secret);

    assert.equal(codeOf(await guest.act('bid', { bid: 0 })), 'stale_state');
    await guest.resume();
    const replies = await Promise.all([0, 1].map(bid => guest.send('act', guest.command('bid', { bid }))));
    assert.deepEqual(replies.map(codeOf).sort(), ['stale_state', undefined]);
    assert.equal(await db.gameAction.count({ where: { roomId: host.state.roomId } }), 2);
    assert.equal((await (await join('Чужой')).resume(host.state.roomId)).error.status, 401);
});

test('a lost player has 90 seconds to return, and the table waits for them afterwards', async t => {
    const { db, join, table, jump } = await environment(t);
    const [host, guest] = await table(['Ира', 'Юра'], { gameType: 'kozel' });
    await host.act('start');
    await guest.resume();
    const { hand, roomId } = guest.state;
    const seat = () => db.roomPlayer.findFirst({ where: { roomId }, orderBy: { lastSeenAt: 'desc' } });
    jump(1000);
    const { lastSeenAt } = await seat();
    guest.socket.disconnect();
    await until(async () => (await seat()).lastSeenAt > lastSeenAt, 'sign of the lost connection');
    jump(1.4 * MINUTE);
    assert.equal((await host.resume()).state.gamePaused, false);
    jump(0.2 * MINUTE);
    await host.resume();
    assert.deepEqual(host.state.absence, { playerIdx: 1, canDecide: true, canRemove: false });
    assert.equal(codeOf(await host.act('play', { cardIdx: [0], action: 'attack' })), 'paused');

    jump(60 * MINUTE);
    await guest.connect();
    await guest.resume();
    assert.equal(guest.state.gamePaused, false);
    assert.deepEqual(guest.state.hand, hand);
    await until(() => host.pushed?.gamePaused === false, 'end of the pause');
    jump(24 * 60 * MINUTE);
    assert.equal((await guest.resume()).error.status, 410);
});

test('a restart keeps the table, the hands and the answers already given', async t => {
    const { table, jump, restart } = await environment(t);
    const players = await table(['Коля', 'Варя', 'Дима'], { maxPlayers: 3 });
    const [host, guest] = players;
    await host.act('start');
    for (const player of players) await player.resume();
    const bidder = players[host.state.currentPlayer];
    const bid = bidder.command('bid', { bid: 0 });
    await bidder.send('act', bid);
    const before = [];
    for (const player of players) before.push((await player.resume()).state);

    await restart();
    for (const player of players) await player.connect();
    const repeated = await bidder.send('act', bid);
    assert.equal(repeated.state.version, before[0].version);
    for (const [index, player] of players.entries()) {
        const { state } = await player.resume();
        assert.deepEqual([state.version, state.hand, state.currentPlayer, state.gamePaused],
            [before[index].version, before[index].hand, before[index].currentPlayer, false]);
    }

    // Nobody but the creator comes back after the next restart.
    await restart();
    await host.connect();
    await host.resume();
    jump(2 * MINUTE);
    await host.resume();
    assert.equal(host.state.gamePaused, true);
    await host.act('absent', { playerIdx: 1, choice: 'remove' });
    assert.deepEqual(host.state.players.map(player => player.name), ['Коля', 'Дима']);
    await guest.connect();
    assert.equal((await guest.resume()).error.status, 401);
});

test('a player who leaves the waiting room frees the seat and passes the controls on', async t => {
    const { table } = await environment(t);
    const [host, guest, third] = await table(['Оля', 'Петя', 'Рита']);
    assert.deepEqual(await host.act('leave'), { left: true });
    assert.equal((await host.resume()).error.status, 401);
    await until(() => guest.pushed?.players.length === 2, 'news about the free seat');
    await guest.resume();
    assert.equal(guest.state.playerIdx, 0);
    await guest.act('settings', { modeKeys: ['BLIND'] });
    await guest.act('start');
    assert.equal(guest.state.modeKey, 'BLIND');
    await until(() => third.pushed?.gameState === 'bidding', 'deal for the other player');
    assert.deepEqual([guest.state.hand, third.pushed.hand], [[], []]);
});

test('a person leaves a started game for good, and the room goes when nobody is left', async t => {
    const { db, table } = await environment(t);
    const [host, guest] = await table(['Оля', 'Петя']);
    await host.act('start');
    const { roomId } = host.state;
    assert.deepEqual(await guest.act('leave'), { left: true });
    assert.equal((await guest.resume()).error.status, 401);
    await until(() => host.pushed?.players[1].isBot, 'bot in the seat');
    assert.equal(await db.roomPlayer.count({ where: { roomId } }), 1);
    assert.deepEqual(await host.act('leave'), { left: true });
    assert.equal(await db.room.count({ where: { id: roomId } }), 0);
});
