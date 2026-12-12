const express = require('express');
const http = require('node:http');
const path = require('node:path');
const { Server } = require('socket.io');
const registerRooms = require('./rooms');
const OnlineGame = require('./games/poker/PokerGame');
const KozelGame = require('./games/kozel/KozelGame');

function createGameServer() {
    const app = express();
    app.use(express.static(path.join(__dirname, 'public')));
    const server = http.createServer(app);
    const io = new Server(server, { pingTimeout: 60000, pingInterval: 25000 });
    registerRooms(io);
    return server;
}

module.exports = { createGameServer, OnlineGame, KozelGame };

if (require.main === module) {
    const port = process.env.PORT || 3000;
    createGameServer().listen(port, () => {
        console.log('🎰 Игровой сервер запущен на порту ' + port);
    });
}
