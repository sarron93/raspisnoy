const assert = require('node:assert/strict');

// The rules from README, written apart from the engines, so that a mistake in an engine does not hide here.
const KOZEL_ORDER = ['6', '7', '8', '9', 'J', 'Q', 'K', '10', 'A'];
const name = card => card.rank + card.suit;
const sum = numbers => numbers.reduce((total, number) => total + number, 0);

function pokerWinner({ cardsOnTable: plays, trumpSuit, jokerCondition }) {
    const high = plays.find(({ card }) => card.isSixSpades && card.jokerPower === 'high');
    if (high) return high.playerIdx;
    const [first] = plays;
    const lead = first.card.isSixSpades ? jokerCondition.suit : first.card.suit;
    const ofSuit = suit => plays.filter(({ card }) => card.suit === suit && !card.isSixSpades);
    const trumps = lead === '♠' ? [] : ofSuit(trumpSuit);
    const strongest = (trumps.length ? trumps : ofSuit(lead)).sort((a, b) => b.card.value - a.card.value)[0];
    return (strongest ?? first).playerIdx;
}

function pokerPoints(modeKey, { bid, tricks }) {
    if (modeKey === 'KHAPKI') return 20 * tricks;
    if (modeKey === 'MISER') return tricks ? -10 * tricks : 20;
    const points = tricks === bid ? (bid ? 10 * bid : 5) : tricks > bid ? tricks : -10 * (bid - tricks);
    return modeKey === 'BLIND' ? 2 * points : points;
}

function beats(attack, defense, trump) {
    if (defense.isSixSpades) return true;
    if (defense.suit === attack.suit) return KOZEL_ORDER.indexOf(defense.rank) > KOZEL_ORDER.indexOf(attack.rank);
    return attack.suit !== '♠' && defense.suit === trump;
}

// Every attacking card needs its own stronger one. The joker attacks as an ace of the suit it goes with.
function kozelBeaten(attack, defense, trump) {
    const suit = attack.find(card => !card.isSixSpades)?.suit ?? '♠';
    const match = ([card, ...others], left) => !card || left.some((answer, index) =>
        beats(card.isSixSpades ? { rank: 'A', suit } : card, answer, trump) && match(others, left.toSpliced(index, 1)));
    return match(attack, defense);
}

const kozelPenalty = (points, doubled) =>
    (points === 0 ? 6 : points <= 30 ? 4 : points < 60 ? 2 : 0) * (doubled ? 2 : 1);

// No card may be in two places, and an opponent's hand never reaches the player.
function checkCards(views) {
    const onTable = views[0].cardsOnTable.filter(entry => !entry.trickComplete).map(({ card }) => name(card));
    const cards = [...views.flatMap(view => view.hand.map(name)), ...onTable];
    assert.equal(new Set(cards).size, cards.length, 'duplicate cards: ' + cards.join(' '));
    for (const view of views) assert.ok(view.players.every(player => !('hand' in player || 'playerId' in player)));
}

module.exports = { pokerWinner, pokerPoints, kozelBeaten, kozelPenalty, checkCards, sum };
