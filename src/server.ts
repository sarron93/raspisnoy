import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import express, { Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { invalidSession, RequestError } from './match';
import { Command, Rooms } from './rooms';

function sessionHash(request: Request) {
    const match = /^Bearer ([0-9a-f]{64})$/.exec(request.get('authorization') ?? '');
    if (!match) throw invalidSession();
    return createHash('sha256').update(match[1]).digest('hex');
}

function roomCode(request: Request) {
    const id = request.params.id;
    if (!/^[0-9A-F]{6}$/.test(id)) throw new RequestError(404, 'missing_room', 'Комната не найдена');
    return id;
}

function readCommand(request: Request): Command {
    const { version, actionId, ...data } = request.body;
    if (!Number.isSafeInteger(version) || version < 1 || typeof actionId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(actionId)) {
        throw new RequestError(400, 'invalid_command', 'Укажите версию партии и идентификатор команды');
    }
    return { kind: request.params.kind, version, actionId, data };
}

function endpoint(handler: (req: Request) => Promise<unknown>) {
    return async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await handler(req);
            if (result === null) res.status(204).end();
            else res.json(result);
        } catch (error) {
            next(error);
        }
    };
}

export function createGameServer(db: PrismaClient, clock = Date.now) {
    const app = express();
    const rooms = new Rooms(db, clock);
    app.disable('x-powered-by');
    app.use('/api', (_req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        next();
    });
    app.use('/api', express.json({ limit: '8kb' }));
    app.get('/health', endpoint(async () => {
        await db.$queryRaw`SELECT 1 FROM rooms LIMIT 1`;
        return { status: 'ok' };
    }));
    app.get('/api/rooms', endpoint(() => rooms.lobby()));
    app.post('/api/rooms', endpoint(req => rooms.enter(sessionHash(req), req.body)));
    app.post('/api/rooms/:id/join', endpoint(req => rooms.enter(sessionHash(req), req.body, roomCode(req))));
    app.get('/api/rooms/:id/state', endpoint(req => {
        const version = Number(req.query.version);
        return rooms.state(roomCode(req), sessionHash(req), Number.isSafeInteger(version) ? version : undefined);
    }));

    const action = endpoint(req => rooms.act(roomCode(req), sessionHash(req), readCommand(req)));
    app.post('/api/rooms/:id/:kind(start|bid|play|joker|combo|continue|leave)', action);
    app.patch('/api/rooms/:id/:kind(settings)', action);
    app.use('/api', (_req, res) => {
        res.status(404).json({ code: 'not_found', error: 'Неизвестный запрос' });
    });
    app.use(express.static(path.resolve(__dirname, '../../public')));
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
        if (error instanceof RequestError) {
            res.status(error.status).json({ code: error.code, error: error.message });
            return;
        }
        if (error instanceof Error && 'status' in error && (error.status === 400 || error.status === 413)) {
            res.status(error.status).json({ code: 'invalid_body', error: 'Некорректный запрос' });
            return;
        }
        console.error('Ошибка обработки запроса', error instanceof Error ? error.name : 'Unknown');
        res.status(503).json({ code: 'unavailable', error: 'Сервер временно недоступен' });
    });

    const server = createServer(app);
    const cleanup = setInterval(() => {
        rooms.removeExpired().catch(() => console.error('Не удалось удалить просроченные комнаты'));
    }, 10 * 60_000);
    cleanup.unref();
    server.once('close', () => clearInterval(cleanup));
    return server;
}

if (require.main === module) {
    const db = new PrismaClient();
    const server = createGameServer(db);
    const port = Number(process.env.PORT ?? 3000);
    server.listen(port, () => console.log('Игровой сервер запущен на порту ' + port));
    const stop = () => server.close(() => { void db.$disconnect(); });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
}
