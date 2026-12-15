import type { IncomingMessage } from 'node:http';
import { isIPv6 } from 'node:net';
import { RequestError } from './match';

// Friends behind one router share an address, so every limit covers several tables.
const MAX_CONNECTIONS = 60;
const REQUESTS = { burst: 100, refill: 50 };
const ENTRIES = { burst: 30, refill: 10_000 };
const NEW_ROOMS = { burst: 20, refill: 5 * 60_000 };

// An IPv6 client usually owns a whole /64 network and can take any address in it.
function network(address: string) {
    const ipv4 = /^::ffff:([\d.]+)$/i.exec(address)?.[1];
    if (ipv4 || !isIPv6(address)) return ipv4 ?? address;
    const [left, right] = address.split('::').map(part => part.split(':').filter(Boolean));
    const zeros = right ? Array(8 - left.length - right.length).fill('0') : [];
    return [...left, ...zeros, ...(right ?? [])].slice(0, 4).join(':');
}

// Every trusted proxy appends the address it was called from. Anything before that
// is written by the client and proves nothing.
function clientAddress(request: IncomingMessage, proxies: number) {
    const forwarded = String(request.headers['x-forwarded-for'] ?? '').split(',').map(part => part.trim()).filter(Boolean);
    const chain = [...forwarded, request.socket.remoteAddress ?? ''];
    return network(chain[Math.max(0, chain.length - 1 - proxies)]);
}

// Allows `burst` requests at once and then one more every `refill` milliseconds.
class Allowance {
    private busyUntil = new Map<string, number>();

    constructor(private limit: { burst: number; refill: number }, private clock: () => number) {}

    take(address: string) {
        const { burst, refill } = this.limit;
        const now = this.clock();
        const from = Math.max(now, this.busyUntil.get(address) ?? 0);
        if (from - now > (burst - 1) * refill) {
            throw new RequestError(429, 'too_many_requests', 'Слишком много запросов. Подождите немного.');
        }
        this.busyUntil.set(address, from + refill);
    }

    forgetIdle() {
        const now = this.clock();
        for (const [address, until] of this.busyUntil) if (until <= now) this.busyUntil.delete(address);
    }
}

export class Limits {
    readonly requests: Allowance;
    readonly entries: Allowance;
    readonly newRooms: Allowance;
    private connections = new Map<string, number>();

    constructor(private proxies: number, clock: () => number) {
        this.requests = new Allowance(REQUESTS, clock);
        this.entries = new Allowance(ENTRIES, clock);
        this.newRooms = new Allowance(NEW_ROOMS, clock);
    }

    address(request: IncomingMessage) {
        return clientAddress(request, this.proxies);
    }

    canConnect(request: IncomingMessage) {
        return (this.connections.get(this.address(request)) ?? 0) < MAX_CONNECTIONS;
    }

    // Returns the function to call when the connection is closed.
    connected(request: IncomingMessage) {
        const address = this.address(request);
        this.connections.set(address, (this.connections.get(address) ?? 0) + 1);
        return () => {
            const left = this.connections.get(address)! - 1;
            if (left) this.connections.set(address, left);
            else this.connections.delete(address);
        };
    }

    forgetIdle() {
        for (const allowance of [this.requests, this.entries, this.newRooms]) allowance.forgetIdle();
    }
}
