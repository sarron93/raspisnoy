const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TestElement = require('./helpers/element');
const source = ['card-face.js', 'transport.js', 'motion.js', 'game.js'].map(file =>
    fs.readFileSync(path.join(__dirname, '../public', file), 'utf8')).join('\n');
const playerName = '& "Лев"';

class Element extends TestElement {
    set innerHTML(html) {
        assert.ok(!html.includes(playerName), 'Player name was sent to the HTML parser');
        super.innerHTML = html;
    }
}

function setup(gameType) {
    const ids = ['roomsList', 'gameTypeSelect', 'playersList', 'startBtn', 'playersArea', 'cardsOnTable', 'controlArea',
        'waitingScreen', 'gameScreen', 'menuScreen', 'connectionStatus', 'roomConnectionNotice',
        'leaderboard', 'resultsTitle', 'resultsScreen', 'modeBar', 'turnBar', 'infoBar', 'progressBar',
        'gameBrand', 'gameRoomCode', 'gamePlayerCount', 'trumpLabel', 'trumpArt', 'mobileTrump', 'playerHand',
        'handCount', 'scoreboard', 'mobileScoreboard'];
    const elements = Object.fromEntries(ids.map(id => [id, new Element()]));
    const document = {
        body: new Element(),
        addEventListener() {},
        createElement: () => new Element(),
        getElementById: id => elements[id],
        querySelectorAll: () => [elements.resultsScreen],
    };
    const timeouts = [];
    const game = vm.runInNewContext(source + '\ngame', {
        document, clearTimeout() {},
        setTimeout: callback => timeouts.push(callback), console: { log() {} },
    });
    game.playerIdx = 0;
    game.gameState = {
        gameType, gameState: 'playing', currentPlayer: 0, trickLeader: 0,
        players: [
            { name: playerName, score: 8, tricks: 1, bid: 1, penalties: 12, handLength: 4, isDealer: true },
            { name: 'Ира', score: 5, tricks: 0, bid: 1, penalties: 4, handLength: 3 },
        ],
        cardsOnTable: [{ playerIdx: 0, card: { rank: '7', suit: '♠' } }],
    };
    return { game, document, elements, timeouts };
}

test('waiting list and player card preserve a literal name, avatar and title', () => {
    const { game, elements } = setup('poker');
    game.updatePlayersList();
    assert.equal(elements.playersList.byClass('player-waiting')[0].textContent, '& "Лев" · Вы · Сдающий');
    game.updatePlayersArea();
    const ownSeat = elements.playersArea.byClass('your-seat')[0];
    assert.equal(ownSeat.title, playerName + ' · Сдающий');
    assert.equal(elements.playersArea.byClass('seat-name')[0].textContent, 'Ира');
    assert.equal(elements.playersArea.byClass('avatar')[0].textContent, 'И');
});

for (const gameType of ['poker', 'kozel']) {
    test(`${gameType} displays the dealer's name on a played card`, () => {
        const { game, elements } = setup(gameType);
        game.updateCardsOnTable();
        const className = gameType === 'kozel' ? 'kozel-played' : 'played';
        const [played] = elements.cardsOnTable.byClass(className);
        assert.ok(played.title.includes(playerName));
        assert.match(played.title, /Семёрка пик.*Порядок 1.*Дилер/);
        assert.equal(played.getAttribute('aria-label'), played.title);
        assert.ok(played.byClass('playing-card')[0]);
    });
}

test('poker round notification pairs the literal player name with the bid result', () => {
    const { game, document } = setup('poker');
    game.showRoundFinishedNotification({ roundNumber: 3, totalRounds: 5, playersScores: game.gameState.players }, Date.now() + 5000);
    const [row] = document.body.byClass('player-score');
    assert.equal(row.byClass('player-name')[0].textContent, playerName);
    assert.match(row.byClass('player-result')[0].textContent, /1\/1\s*✅/);
});

test('Kozel round summary shows both names and the updated penalties', () => {
    const { game, elements } = setup('kozel');
    Object.assign(game.gameState, {
        gameState: 'roundEnd', cardsOnTable: [], roundSummary: {
            playerNames: [playerName, 'Ира'], roundPoints: [40, 80],
            penalties: [2, 0], totalPenalties: [6, 4], isEggs: false,
        },
    });
    game.updateControlArea();
    assert.ok(elements.controlArea.textContent.includes(playerName));
    assert.match(elements.controlArea.textContent, /6 \/ 12.*4 \/ 12/);
});

test('Khapki round summary shows points for tricks instead of comparing an automatic bid', () => {
    const { game, document } = setup('poker');
    game.showRoundFinishedNotification({
        roundNumber: 1, totalRounds: 2, playersScores: [{ name: playerName, tricks: 3, bid: 0, points: 60 }], modeKey: 'KHAPKI',
    }, Date.now() + 5000);
    const result = document.body.byClass('player-result')[0].textContent;
    assert.match(result, /\+60/);
    assert.doesNotMatch(result, /❌/);
});

test('a Kozel trick pause can expire after the room has closed', () => {
    const { game, timeouts, elements } = setup('kozel');
    game.roomId = 'ABC123';
    game.gameState.cardsOnTable[0].trickComplete = true;
    game.updateControlArea();
    assert.equal(timeouts.length, 1);
    game.resetRoom('Комната закрыта');
    timeouts[0]();
    assert.ok(elements.menuScreen.classList.contains('active'));
});

for (const [gameType, title, first, second] of [
    ['kozel', 'Партия завершена', 'Ира — 4 штрафных', playerName + ' — 12 штрафных'],
    ['poker', 'Кампания завершена', playerName + ' — 8 очков', 'Ира — 5 очков'],
]) {
    test(`${gameType} shows one ranked leaderboard across repeated final snapshots`, () => {
        const { game, elements } = setup(gameType);
        game.gameState.gameState = 'finished';
        game.updateGameDisplay();
        assert.ok(elements.resultsScreen.classList.contains('active'));
        assert.equal(elements.resultsTitle.textContent, title);
        const [winner, runnerUp] = elements.leaderboard.byClass('leaderboard-item');
        assert.ok(winner.classList.contains('winner'));
        assert.ok(winner.textContent.includes(first));
        assert.ok(runnerUp.textContent.includes(second));
        game.showResults();
        assert.equal(elements.leaderboard.byClass('leaderboard-item')[0], winner);
        assert.equal(elements.leaderboard.byClass('leaderboard-item').length, 2);
    });
}

test('both scoreboards use the real bids, tricks and totals, including zero and an outstanding bid', () => {
    const { game, elements } = setup('poker');
    game.gameState.players[0].hasBid = true;
    game.gameState.players[0].bid = 0;
    game.gameState.mode = '🎯 Классика';
    game.updateScoreboards();
    for (const board of [elements.scoreboard, elements.mobileScoreboard]) {
        assert.match(board.textContent, /ИгрокВзятоЗаявкаОчки/);
        assert.match(board.textContent, /Вы108/);
        assert.match(board.textContent, /Ира0—5/);
    }
    game.gameState.mode = '🔥 Хапки';
    game.updateScoreboards();
    assert.doesNotMatch(elements.scoreboard.textContent, /Заявка/);
});

test('the header follows the current trick, hidden hand, trump and connected seats', () => {
    const { game, elements } = setup('poker');
    Object.assign(game.gameState, { gameState: 'bidding', mode: '👁️ Слепая', roundNumber: 2,
        maxRounds: 4, cardsPerRound: 9, currentTrick: 0, trumpSuit: '♦', roomId: 'ABC123' });
    game.gameState.players[1].isConnected = false;
    game.updateHeaders();
    assert.equal(elements.gameRoomCode.textContent, 'ABC123');
    assert.match(elements.gamePlayerCount.textContent, /1 игрок/);
    assert.equal(elements.handCount.textContent, 'Скрыта до заявки');
    assert.equal(elements.turnBar.textContent, 'Ваша заявка');
    assert.equal(elements.modeBar.textContent, 'Слепая');
    assert.equal(elements.progressBar.textContent, 'Раунд 2 из 4');
    assert.match(elements.mobileTrump.textContent, /Козырь.*♦/);
    assert.match(elements.trumpLabel.textContent, /♦.*Бубны/);
    Object.assign(game.gameState, { gameState: 'playing', currentTrick: 2, trickCompleted: true, trumpSuit: null });
    game.updateHeaders();
    assert.equal(elements.infoBar.textContent, 'Взятка 2 из 9');
    assert.equal(elements.mobileTrump.textContent, 'Без козыря');
    game.gameState.trickCompleted = false;
    game.updateHeaders();
    assert.equal(elements.infoBar.textContent, 'Взятка 3 из 9');
});

test('Kozel shows the deck and penalties and seats the other player opposite', () => {
    const { game, elements } = setup('kozel');
    Object.assign(game.gameState, { roundNumber: 3, kozel: { deckCount: 18, roundPoints: [67, 45] } });
    game.updateHeaders();
    game.updateScoreboards();
    assert.equal(game.seatPosition(1), 'north');
    assert.equal(elements.progressBar.textContent, 'Кон 3');
    assert.equal(elements.infoBar.textContent, 'В колоде 18');
    assert.match(elements.scoreboard.textContent, /ИгрокВзятоКартыШтраф/);
    assert.match(elements.scoreboard.textContent, /Вы1412/);
    assert.match(elements.mobileScoreboard.textContent, /Ира034/);
});

test('switching games immediately shows rooms for the chosen game type', () => {
    const { game, elements } = setup('poker');
    game.updateRoomsList([
        { roomId: 'POKER1', gameType: 'poker', playerCount: 1, maxPlayers: 4, hasSpace: true },
        { roomId: 'KOZEL1', gameType: 'kozel', playerCount: 2, maxPlayers: 2, hasSpace: false },
    ]);
    assert.ok(elements.roomsList.textContent.includes('POKER1'));
    elements.gameTypeSelect.value = 'kozel';
    elements.gameTypeSelect.onchange();
    assert.ok(!elements.roomsList.textContent.includes('POKER1'));
    assert.ok(elements.roomsList.textContent.includes('KOZEL1'));
    assert.equal(elements.roomsList.byClass('room-join-btn')[0].disabled, true);
});
