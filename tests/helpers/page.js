const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { webcrypto } = require('node:crypto');
const vm = require('node:vm');
const Element = require('./element');

const html = readFileSync(require.resolve('../../public/index.html'), 'utf8');
const source = [...html.matchAll(/<script src="([^"/]+)"/g)]
    .map(([, file]) => readFileSync(require.resolve('../../public/' + file), 'utf8')).join('\n');
const flush = () => new Promise(resolve => setImmediate(resolve));

// The part of a Socket.IO client the page uses. A test answers the requests itself.
class FakeSocket {
    constructor() {
        this.connected = false;
        this.handlers = {};
        this.requests = [];
        this.opened = 0;
    }

    on(event, handler) { this.handlers[event] = handler; }
    timeout() { return this; }

    emitWithAck(event, payload) {
        assert.ok(this.connected, 'sent without a connection');
        return new Promise((resolve, reject) => {
            this.requests.push({ event, ...JSON.parse(JSON.stringify(payload)), resolve, reject });
        });
    }

    connect() {
        this.opened++;
        return this;
    }

    disconnect() {
        this.down('io client disconnect');
        return this;
    }

    up() {
        this.connected = true;
        this.handlers.connect();
    }

    down(reason = 'transport close') {
        this.connected = false;
        for (const { reject } of this.requests) reject(new Error('socket has been disconnected'));
        this.handlers.disconnect(reason);
    }
}

// A fresh VM represents a tab. Only the storage survives a reload.
function openPage({ storage = new Map(), saved = new Map(), NodeClass = Element } = {}) {
    const listeners = {};
    const timers = new Map();
    const alerts = [];
    const socket = new FakeSocket();
    const nodes = Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([, id]) => [id, new NodeClass()]));
    const screens = ['menuScreen', 'waitingScreen', 'gameScreen', 'resultsScreen'].map(id => nodes[id]);
    nodes.menuScreen.className = 'screen active';
    nodes.turnLimit.reportValidity = () => true;
    nodes.modeCheckboxes.querySelectorAll = () => nodes.modeCheckboxes.find(node => node.type === 'checkbox');
    nodes.modeCheckboxes.addEventListener = (name, handler) => { nodes.modeCheckboxes[name] = handler; };
    const listen = (name, handler) => { listeners[name] = handler; };
    const document = {
        body: new NodeClass(),
        getElementById: id => nodes[id] || document.body.find(node => node.id === id)[0],
        querySelectorAll: () => screens,
        addEventListener: listen,
        createElement(tag) {
            const node = new NodeClass(tag);
            node.showModal = () => { node.open = true; };
            node.remove = () => { document.body.children = document.body.children.filter(child => child !== node); };
            const append = node.appendChild.bind(node);
            node.appendChild = child => { child.parentElement = node; return append(child); };
            return node;
        },
    };
    const keep = map => ({
        get length() { return map.size; },
        key: index => [...map.keys()][index],
        getItem: key => map.get(key) ?? null,
        setItem: (key, value) => { map.set(key, value); },
        removeItem: key => { map.delete(key); },
    });
    let now = 100000;
    const context = vm.createContext({
        document, window: { addEventListener: listen }, console,
        io: () => socket,
        // Cards do not fly for people who have asked for less motion.
        matchMedia: () => ({ matches: true }),
        // Plain HTTP on a LAN exposes getRandomValues, but not randomUUID.
        crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) },
        Date: { now: () => now },
        setTimeout(handler, delay) { timers.set(handler, now + delay); return handler; },
        clearTimeout(handler) { timers.delete(handler); },
        sessionStorage: keep(storage), localStorage: keep(saved),
        alert: message => alerts.push(message),
    });
    const game = vm.runInContext(source + '\ngame', context);
    listeners.DOMContentLoaded();

    return {
        game, document, nodes, socket, storage, saved, listeners, timers, alerts,
        now: () => now,
        last: () => socket.requests.at(-1),
        async connect() { socket.up(); await flush(); },
        async drop(reason) { socket.down(reason); await flush(); },
        async reply(data) { socket.requests.at(-1).resolve(data); await flush(); },
        async push(state) { socket.handlers.state(state); await flush(); },
        async pass(ms) {
            now += ms;
            for (const [handler, time] of [...timers]) {
                if (time > now || !timers.delete(handler)) continue;
                handler();
            }
            await flush();
        },
    };
}

module.exports = openPage;
