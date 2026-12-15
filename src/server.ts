import { createServer } from 'node:http';
import path from 'node:path';
import express, { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { LiveTables } from './live';
import { Rooms } from './rooms';

export function createGameServer(db: PrismaClient, clock = Date.now) {
    const app = express();
    const rooms = new Rooms(db, clock);
    app.disable('x-powered-by');
    app.get('/health', async (_req: Request, res: Response) => {
        try {
            await db.$queryRaw`SELECT 1 FROM rooms LIMIT 1`;
            res.json({ status: 'ok' });
        } catch {
            res.status(503).json({ code: 'unavailable', error: 'Сервер временно недоступен' });
        }
    });
    app.use(express.static(path.resolve(__dirname, '../../public')));

    const server = createServer(app);
    const tables = new LiveTables(server, rooms);
    const cleanup = setInterval(() => {
        rooms.removeExpired().catch(() => console.error('Не удалось удалить просроченные комнаты'));
    }, 10 * 60_000);
    cleanup.unref();
    server.once('listening', () => void tables.recover());
    server.once('close', () => clearInterval(cleanup));
    return { server, close: () => tables.close() };
}

if (require.main === module) {
    const db = new PrismaClient();
    const { server, close } = createGameServer(db);
    const port = Number(process.env.PORT ?? 3000);
    server.listen(port, () => console.log('Игровой сервер запущен на порту ' + port));
    const stop = () => void close().then(() => db.$disconnect());
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
}
