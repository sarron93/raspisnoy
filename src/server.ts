import { createServer } from 'node:http';
import path from 'node:path';
import express, { NextFunction, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { Limits } from './limits';
import { LiveTables } from './live';
import { logError } from './log';
import { Rooms } from './rooms';

// Only the game's own files may run in the page. The cards are drawn as data: pictures.
const HEADERS = {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
};

// `proxies` is the number of our own proxies in front of the game. Each one adds an address to X-Forwarded-For.
export function createGameServer(db: PrismaClient, clock = Date.now, proxies = 0) {
    const app = express();
    const rooms = new Rooms(db, clock);
    app.disable('x-powered-by');
    app.use((_req: Request, res: Response, next: NextFunction) => {
        res.set(HEADERS);
        next();
    });
    app.get('/health', async (_req: Request, res: Response) => {
        try {
            await db.$queryRaw`SELECT 1 FROM rooms LIMIT 1`;
            res.json({ status: 'ok' });
        } catch (error) {
            logError('GET /health', error);
            res.status(503).json({ code: 'unavailable', error: 'Сервер временно недоступен' });
        }
    });
    app.use(express.static(path.resolve(__dirname, '../../public')));

    const server = createServer(app);
    const limits = new Limits(proxies, clock);
    const tables = new LiveTables(server, rooms, limits);
    const cleanup = setInterval(() => {
        limits.forgetIdle();
        rooms.removeExpired().catch(error => logError('Удаление просроченных комнат', error));
    }, 10 * 60_000);
    cleanup.unref();
    server.once('listening', () => void tables.recover());
    server.once('close', () => clearInterval(cleanup));
    return { server, close: () => tables.close() };
}

if (require.main === module) {
    // The short format leaves query arguments out of the log: they contain cards and session hashes.
    const db = new PrismaClient({ errorFormat: 'minimal' });
    const { server, close } = createGameServer(db, Date.now, Number(process.env.TRUSTED_PROXIES ?? 0));
    const port = Number(process.env.PORT ?? 3000);
    server.listen(port, () => console.log('Игровой сервер запущен на порту ' + port));
    const stop = () => void close().then(() => db.$disconnect());
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
}
