const CARD_RANK_NAMES = {
    '6': 'Шестёрка', '7': 'Семёрка', '8': 'Восьмёрка', '9': 'Девятка', '10': 'Десятка',
    J: 'Валет', Q: 'Дама', K: 'Король', A: 'Туз',
};
const CARD_SUIT_NAMES = { '♥': 'червей', '♦': 'бубен', '♣': 'треф', '♠': 'пик' };

function playingCardName(card) {
    const name = `${CARD_RANK_NAMES[card.rank]} ${CARD_SUIT_NAMES[card.suit]}`;
    return card.isSixSpades ? `${name}, джокер` : name;
}

// Drawn here, because the same symbols look different in every font and turn into emoji on some phones.
const SUIT_PATHS = {
    '♥': 'M16 29C10 23 2 17.5 2 10.2 2 5.8 5.3 3 9 3c3 0 5.6 1.7 7 4.6C17.4 4.7 20 3 23 3c3.7 0 7 2.8 7 7.2C30 17.5 22 23 16 29Z',
    '♦': 'M16 1.5 27.5 16 16 30.5 4.5 16Z',
    '♠': 'M16 2C11 8.5 3 12.5 3 19c0 4 3 6.5 6.4 6.5 2.2 0 4-.9 5.2-2.6-.3 3.2-1.5 5.5-3.8 7.1h10.4c-2.3-1.6-3.5-3.9-3.8-7.1 1.2 1.7 3 2.6 5.2 2.6C26 25.5 29 23 29 19 29 12.5 21 8.5 16 2Z',
    '♣': 'M16 1.8a6.7 6.7 0 0 0-5.6 10.4A6.7 6.7 0 1 0 14.7 22.6c-.3 3.2-1.5 5.8-3.9 7.4h10.4c-2.4-1.6-3.6-4.2-3.9-7.4A6.7 6.7 0 1 0 21.6 12.2 6.7 6.7 0 0 0 16 1.8Z',
};

const JOKER_CAP = `<svg class="cap" viewBox="4 39 110 70"><g stroke="#34483c" stroke-width="2.5" stroke-linejoin="round">
    <path fill="#9a4f49" d="M22 100Q20 78 9 68Q29 63 42 81Q35 53 53 45Q63 52 65 73Q83 51 108 62Q96 67 92 94L84 106Z"/>
    <path fill="#b18b4e" d="M42 81Q35 53 53 45Q68 48 65 73L56 97Z"/>
    <path fill="#e9cd98" d="M23 95Q53 85 91 93L87 105Q54 98 27 108Z"/>
    <g fill="#b18b4e"><circle cx="10" cy="68" r="4"/><circle cx="53" cy="45" r="4"/><circle cx="108" cy="62" r="4"/></g>
</g></svg>`;

function suitSvg(suit, className) {
    return `<svg class="${className}" viewBox="0 0 32 32"><path d="${SUIT_PATHS[suit]}"/></svg>`;
}

// The rank and the small suit stay visible when the next card covers the rest. The joker has a cap there.
function createPlayingCard(card) {
    const face = document.createElement('div');
    const red = card.suit === '♥' || card.suit === '♦';
    face.className = 'playing-card card' + (red ? ' red' : '');
    face.setAttribute('aria-hidden', 'true');
    const index = document.createElement('span');
    index.className = 'index' + (card.rank === '10' ? ' ten' : '');
    index.innerHTML = '<b></b>' + (card.isSixSpades ? JOKER_CAP : suitSvg(card.suit, 'small-suit'));
    index.firstChild.textContent = card.rank;
    face.innerHTML = suitSvg(card.suit, 'big-suit');
    face.prepend(index);
    return face;
}
