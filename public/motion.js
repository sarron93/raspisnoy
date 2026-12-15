const DRAG_THRESHOLD = 8;
const DEAL_STEP = 35;
const CARD_NODES = '#playerHand [data-card], #cardsOnTable [data-card]';

function centerOf(element) {
    const { left, top, width, height } = element.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
}

// Moves cards between the hand, the table and the seats. Every redraw replaces the
// elements, so a card is recognised by its rank and suit and flies from its old place.
class TableMotion {
    constructor(game) {
        this.game = game;
        this.shown = null;
        this.drawing = false;
    }

    get enabled() {
        return !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    redraw(render) {
        if (this.drawing) return render();
        const previous = this.shown;
        const state = this.game.gameState;
        const known = this.enabled && previous?.roomId === state.roomId;
        const before = known ? this.measure(previous) : null;
        this.drawing = true;
        try {
            render();
        } finally {
            this.drawing = false;
        }
        this.shown = state;
        if (before) this.animate(before, previous, state);
    }

    measure(state) {
        const cards = new Map();
        // Before the first deal the table still holds whatever the previous room left there.
        const nodes = state.gameState === 'waiting' ? [] : document.querySelectorAll(CARD_NODES);
        for (const node of nodes) {
            cards.set(node.dataset.card, {
                node, ...centerOf(node), width: node.offsetWidth,
                transform: getComputedStyle(node).transform, inHand: node.classList.contains('in-hand'),
            });
        }
        return { cards, seats: this.seats(), current: this.currentSeat()?.dataset.player };
    }

    seats() {
        return new Map(Array.from(document.querySelectorAll('#playersArea [data-player]'),
            seat => [Number(seat.dataset.player), centerOf(seat.querySelector('.avatar') || seat)]));
    }

    currentSeat() {
        return document.querySelector('#playersArea .current');
    }

    animate(before, previous, state) {
        const sameRound = previous.roundNumber === state.roundNumber && previous.modeIdx === state.modeIdx
            && previous.players.length === state.players.length;
        const seats = this.seats();
        const deck = centerOf(document.querySelector('.arena'));
        const present = new Set();
        let dealt = 0;
        for (const node of document.querySelectorAll(CARD_NODES)) {
            const inHand = node.classList.contains('in-hand');
            const old = before.cards.get(node.dataset.card);
            present.add(node.dataset.card);
            if (old && sameRound) {
                this.fly(node, old, { duration: inHand && old.inHand ? 160 : 280 });
            } else if (inHand) {
                this.fly(node, { ...deck, width: node.offsetWidth / 2 }, { delay: DEAL_STEP * dealt++, opacity: 0 });
            } else {
                const seat = seats.get(Number(node.dataset.player));
                if (seat) this.fly(node, { ...seat, width: node.offsetWidth * .4 }, { opacity: 0 });
            }
        }
        for (const [key, old] of before.cards) {
            if (present.has(key)) continue;
            const seat = before.seats.get(this.destination(old, previous, state, sameRound));
            if (seat) this.flyAway(old, seat);
        }
        this.highlight(before, previous, state, sameRound);
    }

    // The seat a card leaves for: the winner of the trick, or its owner when it is taken back.
    destination({ node, inHand }, previous, state, sameRound) {
        const kozel = state.gameType === 'kozel';
        // Cards thrown off in Kozel go straight to the winner and never lie on the table.
        if (inHand) return kozel && sameRound ? state.lastTrickWinner?.idx : undefined;
        if (kozel ? previous.lastTrickWinner : previous.trickCompleted) {
            return kozel ? previous.lastTrickWinner.idx : previous.trickLeader;
        }
        return Number(node.dataset.player);
    }

    fly(node, from, { duration = 280, delay = 0, opacity = 1 } = {}) {
        const to = centerOf(node);
        const scale = from.width / node.offsetWidth;
        if (Math.abs(from.x - to.x) + Math.abs(from.y - to.y) < 1 && Math.abs(scale - 1) < .01) return;
        const { transform, transformOrigin } = getComputedStyle(node);
        const base = transform === 'none' ? '' : transform;
        const [originX, originY] = transformOrigin.split(' ').map(parseFloat);
        const x = node.offsetWidth / 2 - originX;
        const y = node.offsetHeight / 2 - originY;
        // Scaling around the middle of the card keeps it on the straight line.
        const step = (dx, dy, size) => `translate(${dx}px, ${dy}px) ${base} translate(${x}px, ${y}px) scale(${size}) translate(${-x}px, ${-y}px)`;
        // A row of Kozel cards scrolls and would cut off a card that is still on its way.
        const row = node.closest('.kozel-pile-cards');
        row?.classList.add('is-moving');
        node.animate([
            { transform: step(from.x - to.x, from.y - to.y, scale), opacity },
            { transform: step(0, 0, 1), opacity: 1 },
        ], { duration, delay, easing: 'ease-out', fill: 'backwards' }).onfinish = () => row?.classList.remove('is-moving');
    }

    flyAway({ node, x, y, width, transform }, seat) {
        const layer = document.getElementById('cardFlights');
        const corner = layer.getBoundingClientRect();
        const card = document.createElement('div');
        card.className = 'card-flight';
        card.append(node.querySelector('.card'));
        const { a, b, c, d } = new DOMMatrix(transform);
        const turn = `matrix(${a}, ${b}, ${c}, ${d}, 0, 0)`;
        card.style.width = width + 'px';
        layer.append(card);
        card.style.left = x - corner.left - width / 2 + 'px';
        card.style.top = y - corner.top - card.offsetHeight / 2 + 'px';
        card.animate([
            { transform: `translate(0, 0) ${turn} scale(1)`, opacity: 1 },
            { transform: `translate(${seat.x - x}px, ${seat.y - y}px) ${turn} scale(.35)`, opacity: 0 },
        ], { duration: 340, easing: 'ease-in', fill: 'forwards' }).onfinish = () => card.remove();
    }

    highlight(before, previous, state, sameRound) {
        const pop = (node, size = 1.3) => node?.animate([{ scale: 1 }, { scale: size }, { scale: 1 }], { duration: 280, easing: 'ease-out' });
        const current = this.currentSeat();
        if (current && current.dataset.player !== before.current) {
            pop(current.querySelector('.avatar, .dot'), 1.15);
            if (Number(current.dataset.player) === state.playerIdx) {
                for (const id of ['controlArea', 'bidArea']) {
                    document.getElementById(id).animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
                }
            }
        }
        if (previous.players.length !== state.players.length) return;
        state.players.forEach((player, idx) => {
            const old = previous.players[idx];
            if (sameRound && (player.tricks > old.tricks || (player.hasBid && !old.hasBid))) {
                pop(document.querySelector(`#playersArea [data-player="${idx}"] .seat-numbers`));
            }
            if (player.score !== old.score) {
                for (const table of document.querySelectorAll('.score-data')) pop(table.querySelectorAll('tbody tr')[idx]?.lastElementChild);
            }
        });
    }

    // The card follows the pointer. Released over the table it is played, elsewhere it goes back.
    // A press without movement stays an ordinary click, which only selects the card.
    makeDraggable(button, { group, drop }) {
        button.onpointerdown = start => {
            if (start.button !== 0 || !start.isPrimary) return;
            let nodes = null;
            const listeners = new AbortController();
            const listen = (type, handler) => window.addEventListener(type, event => {
                if (event.pointerId === start.pointerId) handler(event);
            }, { signal: listeners.signal });
            const putBack = () => nodes?.forEach(node => this.putBack(node));

            listen('pointermove', event => {
                // The table has been redrawn and this card is no longer under the pointer.
                if (!button.isConnected) return listeners.abort();
                const x = event.clientX - start.clientX;
                const y = event.clientY - start.clientY;
                if (!nodes) {
                    if (Math.hypot(x, y) < DRAG_THRESHOLD) return;
                    nodes = group();
                    button.setPointerCapture(start.pointerId);
                    nodes.forEach(node => node.classList.add('is-dragged'));
                }
                nodes.forEach(node => { node.style.translate = `${x}px ${y}px`; });
            });
            listen('pointerup', () => {
                listeners.abort();
                if (!nodes || !button.isConnected) return;
                // The click that follows a drag must not select the card.
                const swallow = event => event.stopPropagation();
                window.addEventListener('click', swallow, { capture: true });
                setTimeout(() => window.removeEventListener('click', swallow, { capture: true }));
                if (!this.isOverTable(button) || !drop()) putBack();
            });
            listen('pointercancel', () => {
                listeners.abort();
                putBack();
            });
        };
    }

    isOverTable(node) {
        const { x, y } = centerOf(node);
        const { left, right, bottom } = document.querySelector('.arena').getBoundingClientRect();
        return x > left && x < right && y < bottom;
    }

    putBack(node) {
        const { translate } = node.style;
        node.style.translate = '';
        node.classList.remove('is-dragged');
        if (this.enabled) node.animate([{ translate }, { translate: '0px 0px' }], { duration: 180, easing: 'ease-out' });
    }
}
