const PokerGame = require('../poker/PokerGame');
const KozelGame = require('../kozel/KozelGame');
const { Card, Deck } = require('./cardsDeck');

// Raise the number when a saved field changes its name or meaning, and describe the step in UPGRADES.
// Games saved before the number existed are in format 1.
const FORMAT = 1;

// UPGRADES[n] turns a game saved in format n into format n + 1.
/** @type {Record<number, (snapshot: any) => any>} */
const UPGRADES = {};

function upgrade({ format = 1, ...snapshot }) {
    if (format > FORMAT) throw new Error(`Saved game format ${format} is newer than ${FORMAT}`);
    for (let n = format; n < FORMAT; n++) snapshot = UPGRADES[n](snapshot);
    return snapshot;
}

// Private storage only. Player credentials and connection state belong to the room.
function serializeGame(game) {
    const players = game.players.map(({ playerId, name, hand, score, bid, tricks, hasBid, bot }) => ({
        playerId, name, hand, score, bid, tricks, hasBid, bot: Boolean(bot),
    }));
    return structuredClone({ ...game, players, format: FORMAT });
}

function restoreCard({ suit, rank, isSixSpades, jokerPower }) {
    const card = new Card(suit, rank, isSixSpades);
    card.jokerPower = jokerPower;
    return card;
}

function restorePlay(play) {
    play.card = restoreCard(play.card);
}

/** @returns {PokerGame | KozelGame} */
function restoreGame(saved) {
    const snapshot = upgrade(saved);
    let game;
    if (snapshot.gameType === 'poker') game = new PokerGame(snapshot.roomId, snapshot.maxPlayers);
    else if (snapshot.gameType === 'kozel') game = new KozelGame(snapshot.roomId);
    else throw new TypeError('Unknown game type');

    Object.assign(game, structuredClone(snapshot));
    for (const player of game.players) player.hand = player.hand.map(restoreCard);
    if (game.deck) game.deck = new Deck(game.deck.cards.map(restoreCard));
    if (game.trumpCard) game.trumpCard = restoreCard(game.trumpCard);

    if (game instanceof PokerGame) {
        game.playedCards = game.playedCards.map(restoreCard);
        game.cardsPlayedThisTrick.forEach(restorePlay);
        if (game.pendingJoker) restorePlay(game.pendingJoker);
    } else {
        game.tableAttack.forEach(restorePlay);
        game.tableDefense.forEach(restorePlay);
        game.lastTrick?.cards.forEach(restorePlay);
        game.captured = game.captured.map(pile => pile.map(restoreCard));
    }
    return game;
}

module.exports = { serializeGame, restoreGame };
