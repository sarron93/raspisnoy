const crypto = require('node:crypto');

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const VALUES = { '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13, 'A': 14 };

const TOTAL_CARDS = 36;

class Card {
    constructor(suit, rank, isSixSpades = false) {
        this.suit = suit;
        this.rank = rank;
        this.isSixSpades = isSixSpades;
        this.value = VALUES[rank] || 100;
        // Used by the poker joker (6♠)
        this.jokerPower = null; // 'high' | 'low' | null
    }

    toJSON() {
        return {
            suit: this.suit,
            rank: this.rank,
            isSixSpades: this.isSixSpades,
            value: this.value,
            jokerPower: this.jokerPower,
        };
    }
}

function orderedCards() {
    return SUITS.flatMap(suit => RANKS.map(rank => new Card(suit, rank, suit === '♠' && rank === '6')));
}

function overhand(cards) {
    const result = [];
    // Take packets off the top, preserving the order inside each packet.
    for (let end = cards.length; end > 0;) {
        const start = end - 1 - crypto.randomInt(Math.min(6, end));
        result.push(...cards.slice(start, end));
        end = start;
    }
    return result;
}

function riffle(cards) {
    // Each bit chooses a half. Counting left-hand choices gives the binomial
    // cut and the choices themselves interleave the halves in their original order.
    const fromLeft = cards.map(() => crypto.randomInt(2));
    let left = 0;
    let right = fromLeft.reduce((sum, bit) => sum + bit, 0);
    return fromLeft.map(bit => bit ? cards[left++] : cards[right++]);
}

function homeShuffle(cards) {
    for (let i = 0; i < 3; i++) cards = overhand(cards);
    for (let i = 0; i < 7; i++) cards = riffle(cards);
    const cut = 1 + crypto.randomInt(cards.length - 1);
    return cards.slice(cut).concat(cards.slice(0, cut));
}

class Deck {
    /** @param {Card[] | null} [cards] A saved deck must retain its exact draw order. */
    constructor(cards = null) {
        this.cards = cards ?? orderedCards();
        if (cards === null) this.shuffle();
    }

    static forRound(mode, previous, played) {
        if (mode === 'uniform') return new Deck();
        if (mode !== 'home') throw new TypeError('Unknown shuffle mode');
        const cards = previous ? previous.cards.concat(played) : orderedCards();
        if (cards.length !== TOTAL_CARDS || new Set(cards.map(c => c.rank + c.suit)).size !== TOTAL_CARDS) {
            throw new Error('Cannot shuffle an incomplete or duplicated deck');
        }
        for (const card of cards) card.jokerPower = null;
        return new Deck(homeShuffle(cards));
    }

    shuffle() {
        for (let i = this.cards.length - 1; i > 0; i--) {
            const j = crypto.randomInt(i + 1);
            [this.cards[i], this.cards[j]] = [this.cards[j], this.cards[i]];
        }
    }

    drawTrump() {
        // The card stays in the pack and may still be dealt.
        return this.cards[crypto.randomInt(this.cards.length)];
    }

    dealHands(players, count, firstSeat) {
        for (let i = 0; i < count; i++) {
            for (let j = 0; j < players.length; j++) {
                players[(firstSeat + j) % players.length].hand.push(this.deal());
            }
        }
    }

    deal() {
        return this.cards.pop();
    }
}

module.exports = {
    SUITS,
    RANKS,
    VALUES,
    TOTAL_CARDS,
    Card,
    Deck,
};

