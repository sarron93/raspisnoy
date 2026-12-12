const CARD_RANK_NAMES = {
    '6': 'Шестёрка', '7': 'Семёрка', '8': 'Восьмёрка', '9': 'Девятка', '10': 'Десятка',
    J: 'Валет', Q: 'Дама', K: 'Король', A: 'Туз',
};
const CARD_SUIT_NAMES = { '♥': 'червей', '♦': 'бубен', '♣': 'треф', '♠': 'пик' };

function playingCardName(card) {
    const name = `${CARD_RANK_NAMES[card.rank]} ${CARD_SUIT_NAMES[card.suit]}`;
    return card.isSixSpades ? `${name}, джокер` : name;
}

const PIP_POSITIONS = {
    6: [[20, 10], [80, 10], [20, 50], [80, 50], [20, 90], [80, 90]],
    7: [[20, 10], [80, 10], [50, 29], [20, 50], [80, 50], [20, 90], [80, 90]],
    8: [[20, 10], [80, 10], [50, 29], [20, 50], [80, 50], [50, 71], [20, 90], [80, 90]],
    9: [[20, 7], [80, 7], [20, 35], [80, 35], [50, 50], [20, 65], [80, 65], [20, 93], [80, 93]],
    10: [[20, 7], [80, 7], [50, 21], [20, 35], [80, 35], [20, 65], [80, 65], [50, 79], [20, 93], [80, 93]],
};

// The mirrored portraits use the paths from the table concept, with a plumed cap for the jack.
function courtIllustration(rank, red) {
    const robe = red ? '#9a4f49' : '#455e56';
    const ink = '#34483c', gold = '#b18b4e', light = '#e9cd98', skin = '#ecc9a2';
    const path = (fill, d) => `<path fill="${fill}" d="${d}"/>`;
    const portrait = [
        path(robe, 'M6 94L11 80Q19 70 45 63L65 61Q80 66 103 83L112 94Z'),
        path(light, 'M28 72L44 66L69 92L54 94Z'),
        path(gold, 'M67 62L77 70L67 90L54 80Z'),
        path('none', 'M15 85L23 76M19 89L31 76M28 90L34 80M77 85L83 75M81 90L89 79M87 90L93 83'),
        path(ink, 'M34 39Q30 26 45 20Q61 12 73 24Q81 33 73 49L67 60L66 68Q50 75 40 65L30 66Q39 61 33 55Q29 50 34 39Z'),
        path(skin, 'M43 33Q54 24 68 31L69 39L74 46L68 48Q69 58 61 60L57 66L46 61L48 53Q41 50 42 45Q39 44 39 40Q39 36 43 38Z'),
        path('none', 'M56 39Q61 36 65 39M61 40L63 40M63 51L67 51M43 41L45 45'),
    ];
    if (rank === 'K') {
        portrait.push(
            path(ink, 'M49 48Q55 56 60 51Q64 48 67 50L66 57Q59 64 52 62L46 57Z'),
            path(gold, 'M36 29L32 12L43 19L47 7L55 17L63 6L67 17L78 11L71 29L54 26Z'),
            path(light, 'M36 25Q55 21 72 24L71 29Q56 26 38 31Z'),
            path(gold, 'M91 73L93 25L96 17L98 25L95 73Z'),
            path(light, 'M87 72L102 73L102 76L87 75Z'),
        );
    } else if (rank === 'Q') {
        portrait.push(
            path(gold, 'M35 29L33 18L42 21L42 13L50 18L53 9L59 17L68 12L68 20L75 18L70 27Q52 23 35 29Z'),
            path(light, 'M35 29Q55 22 70 26L69 30Q52 27 37 33Z'),
            path(gold, 'M90 82Q91 69 80 58M89 72Q103 58 99 53'),
        );
        for (const [x, y] of [[82, 54], [98, 49]]) {
            for (let angle = 0; angle < 360; angle += 72) {
                portrait.push(`<ellipse cx="${x + 3}" cy="${y}" rx="3.2" ry="2.4" fill="${robe}" transform="rotate(${angle} ${x} ${y})"/>`);
            }
            portrait.push(`<circle cx="${x}" cy="${y}" r="1.8" fill="${gold}"/>`);
        }
    } else {
        portrait.push(
            path(robe, 'M32 29Q29 14 46 16Q57 12 69 20L77 24L70 29Q54 25 32 29Z'),
            path(light, 'M35 25Q54 20 72 25L69 30Q55 26 36 32Z'),
            path(gold, 'M50 23Q29 18 24 4Q44 5 50 23Z'),
            path(gold, 'M88 77L92 53L96 34L97 55L92 78Z'),
        );
    }
    return `<defs><clipPath id="half"><rect width="120" height="90"/></clipPath></defs>
        <g id="bust" clip-path="url(#half)" stroke="${ink}" stroke-width="1.3" stroke-linejoin="round">${portrait.join('')}</g>
        <use href="#bust" transform="rotate(180 60 89)"/>`;
}

function cardIllustration(card, red) {
    const image = document.createElement('img');
    image.className = 'art';
    image.alt = '';
    image.draggable = false;
    const art = card.isSixSpades
        ? `<g stroke="#34483c" stroke-width="2.5" stroke-linejoin="round">
            <path fill="#9a4f49" d="M22 100Q20 78 9 68Q29 63 42 81Q35 53 53 45Q63 52 65 73Q83 51 108 62Q96 67 92 94L84 106Z"/>
            <path fill="#b18b4e" d="M42 81Q35 53 53 45Q68 48 65 73L56 97Z"/>
            <path fill="#e9cd98" d="M23 95Q53 85 91 93L87 105Q54 98 27 108Z"/>
            <g fill="#b18b4e"><circle cx="10" cy="68" r="4"/><circle cx="53" cy="45" r="4"/><circle cx="108" cy="62" r="4"/></g>
          </g><text x="60" y="130" text-anchor="middle" fill="#34483c" font-family="Georgia,serif" font-size="17">ДЖОКЕР</text>`
        : courtIllustration(card.rank, red);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 178">${art}</svg>`;
    image.src = 'data:image/svg+xml,' + encodeURIComponent(svg);
    return image;
}

function createPlayingCard(card) {
    const face = document.createElement('div');
    const red = card.suit === '♥' || card.suit === '♦';
    face.className = 'playing-card card' + (red ? ' red' : '') + (card.isSixSpades ? ' joker' : '');
    face.setAttribute('aria-hidden', 'true');

    function corner(side) {
        const node = document.createElement('span');
        node.className = 'corner ' + side;
        const suit = document.createElement('i');
        suit.textContent = card.suit;
        node.append(card.rank, suit);
        return node;
    }

    face.append(corner('top'));
    if (card.isSixSpades || ['J', 'Q', 'K'].includes(card.rank)) {
        face.append(cardIllustration(card, red));
    } else if (card.rank === 'A') {
        const symbol = document.createElement('span');
        symbol.className = 'ace-suit';
        symbol.textContent = card.suit;
        face.append(symbol);
    } else {
        const pips = document.createElement('div');
        pips.className = 'pips';
        for (const [x, y] of PIP_POSITIONS[card.rank] || []) {
            const pip = document.createElement('span');
            pip.className = y > 50 ? 'pip reverse' : 'pip';
            pip.style.left = x + '%';
            pip.style.top = y + '%';
            pip.textContent = card.suit;
            pips.append(pip);
        }
        face.append(pips);
    }
    face.append(corner('bottom'));
    return face;
}
