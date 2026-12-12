const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { PrismaClient } = require('@prisma/client');
const { createGameServer } = require('../../dist/src/server');

const token = () => randomBytes(32).toString('hex');

async function environment(t) {
    const db = new PrismaClient();
    const rooms = new Set();
    let now = Date.now();
    const servers = [];
    async function listen() {
        const server = createGameServer(db, () => now);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        servers.push(server);
        return 'http://127.0.0.1:' + server.address().port + '/api/rooms';
    }
    t.after(async () => {
        for (const server of servers) server.close();
        await db.room.deleteMany({ where: { id: { in: [...rooms] } } });
        await db.$disconnect();
    });
    const base = await listen();
    async function request(key, path, body, origin = base) {
        const method = !body ? 'GET' : path.endsWith('/settings') ? 'PATCH' : 'POST';
        const response = await fetch(origin + path, {
            method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = response.status === 204 ? null : await response.json();
        if (path === '' && method === 'POST' && response.ok) rooms.add(data.roomId);
        return { status: response.status, data };
    }
    return { db, request, listen, jump(ms) { now += ms; } };
}

test('only the creator selects a shuffle and it survives joins, retries and different API instances', async t => {
    const { request, listen } = await environment(t);
    const second = await listen();
    const body = { playerName: 'Саша' };
    const invalid = await request(token(), '', { ...body, shuffleMode: 'other' });
    assert.equal(invalid.status, 400);
    const classic = await request(token(), '', body);
    assert.equal(classic.data.state.shuffleMode, 'uniform');
    for (const gameType of ['poker', 'kozel']) {
        const key = token();
        const room = await request(key, '', { ...body, gameType, shuffleMode: 'home' });
        const id = room.data.roomId;
        const list = await request(key, '', undefined, second);
        assert.equal(list.data.rooms.find(item => item.roomId === id).shuffleMode, 'home');
        const retry = await request(key, '', { ...body, gameType, shuffleMode: 'uniform' }, second);
        assert.equal(retry.data.state.shuffleMode, 'home');
        const guest = token();
        const join = await request(guest, '/' + id + '/join', { gameType, playerName: 'Юля', shuffleMode: 'uniform' });
        assert.equal(join.data.state.shuffleMode, 'home');
        const start = await request(key, '/' + id + '/start', { actionId: randomUUID(), version: join.data.state.version });
        assert.equal(start.status, 200);
        const restored = await request(guest, '/' + id + '/state', undefined, second);
        assert.equal(restored.data.shuffleMode, 'home');
        assert.ok(!('deck' in restored.data));
    }
});

test('two instances share private state, enforce versions and deduplicate concurrent commands', async t => {
    const { request, listen, db } = await environment(t);
    const second = await listen();
    const host = token(), guest = token();
    const credentials = { playerName: 'Аня', gameType: 'poker' };
    const [create, retry] = await Promise.all([
        request(host, '', credentials), request(host, '', credentials, second),
    ]);
    const id = create.data.roomId;
    assert.ok(id);
    assert.equal(retry.data.roomId, id);
    const path = '/' + id;
    const join = await request(guest, path + '/join', { ...credentials, playerName: 'Лев' }, second);
    assert.equal(join.data.playerIdx, 1);
    const command = { actionId: randomUUID(), version: join.data.state.version };
    assert.equal((await request(guest, path + '/start', command)).status, 403);
    const starts = await Promise.all([request(host, path + '/start', command), request(host, path + '/start', command, second)]);
    assert.deepEqual(starts[0].data, starts[1].data);
    assert.equal(starts[0].data.gameState, 'bidding');
    assert.equal((await request(token(), path + '/state')).status, 401);
    assert.equal((await request(guest, path + '/bid', { ...command, bid: 0 })).status, 409);
    const { data: state } = await request(guest, path + '/state');
    assert.equal(state.hand.length, 1);
    assert.notDeepEqual(state.hand, starts[0].data.hand);
    assert.ok(!JSON.stringify(state).includes('tokenHash'));
    assert.equal((await request(guest, path + '/state?version=' + state.version)).status, 204);
    const bid = { actionId: randomUUID(), bid: 0, version: state.version };
    const responses = await Promise.all([
        request(guest, path + '/bid', bid),
        request(guest, path + '/bid', { ...bid, actionId: randomUUID() }, second),
    ]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    assert.equal(await db.gameAction.count({ where: { roomId: id } }), 2);
    const late = await request(token(), path + '/join', credentials);
    assert.ok(late.status >= 400);
});

test('polling detects a missing player, supports resuming an hour later, and expires inactive rooms', async t => {
    const { request, jump } = await environment(t);
    const host = token(), guest = token();
    const body = { playerName: 'Ира', gameType: 'kozel' };
    const { data: room } = await request(host, '', body);
    const path = '/' + room.roomId;
    const join = await request(guest, path + '/join', { ...body, playerName: 'Юра' });
    const { data: start } = await request(host, path + '/start', { actionId: randomUUID(), version: join.data.state.version });
    jump(3600000);
    const paused = await request(host, path + '/state?version=' + start.version);
    assert.equal(paused.data.gamePaused, true);
    const back = await request(guest, path + '/state');
    assert.equal(back.data.gamePaused, false);
    assert.equal(back.data.hand.length, 4);
    assert.deepEqual((await request(host, path + '/state')).data.hand, start.hand);
    jump(86400000);
    assert.equal((await request(host, path + '/state')).status, 410);
});

test('leaving a lobby transfers host controls and a blind game keeps hands hidden until each bid', async t => {
    const { request } = await environment(t);
    const host = token(), guest = token(), third = token();
    const room = await request(host, '', { playerName: 'Коля', gameType: 'poker' });
    const path = '/' + room.data.roomId;
    const join = await request(guest, path + '/join', { playerName: 'Варя' });
    const modes = { actionId: randomUUID(), version: join.data.state.version, modeKeys: ['BLIND'] };
    assert.equal((await request(guest, path + '/settings', modes)).status, 403);
    const leave = { actionId: randomUUID(), version: modes.version };
    assert.equal((await request(host, path + '/leave', leave)).status, 204);
    assert.equal((await request(host, path + '/state')).status, 401);
    const { data: waiting } = await request(guest, path + '/state');
    assert.equal(waiting.playerIdx, 0);
    const settings = { ...modes, version: waiting.version };
    const changed = await request(guest, path + '/settings', settings);
    assert.deepEqual(changed.data.selectedModeKeys, ['BLIND']);
    const conflict = await request(guest, path + '/settings', { ...settings, modeKeys: ['CLASSIC'] });
    assert.equal(conflict.data.code, 'action_conflict');
    const replacement = await request(third, path + '/join', { playerName: 'Дима' });
    const { data: start } = await request(guest, path + '/start', {
        actionId: randomUUID(), version: replacement.data.state.version,
    });
    assert.deepEqual(start.hand, []);
    assert.deepEqual((await request(third, path + '/state')).data.hand, []);
    const bid = await request(third, path + '/bid', { actionId: randomUUID(), version: start.version, bid: 0 });
    assert.equal(bid.data.hand.length, 18);
    assert.deepEqual((await request(guest, path + '/state')).data.hand, []);
});
