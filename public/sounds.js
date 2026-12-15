const SOUND_STORAGE = 'raspisnoy.sound';
const SOUND_VOLUME = .5;
// Seconds between the last card of a trick and the trick itself.
const TRICK_DELAY = .35;
const SOUNDS = ['bid', 'deal', 'card', 'trick'];

// Names the sounds of the step from one state of the table to the next.
function tableSounds(previous, state) {
    if (!previous || previous.roomId !== state.roomId || state.version === previous.version) return [];
    const kozel = state.gameType === 'kozel';
    // The last trick of a Kozel game comes together with its result, in poker the result comes later.
    if (state.gameState === 'waiting' || (state.gameState === 'finished' && !kozel)) return [];
    const sameRound = previous.gameState !== 'waiting' && previous.modeIdx === state.modeIdx
        && previous.roundNumber === state.roundNumber && previous.players.length === state.players.length;
    // In blind bidding the hand comes only after the player's own bid.
    const dealt = state.hand.length > 0 && (!sameRound || !previous.hand.length);
    if (!sameRound) return dealt ? ['deal'] : [];
    const laid = ({ cardsOnTable }) => (cardsOnTable || []).map(({ card }) => card.rank + card.suit);
    const taken = ({ players }) => players.reduce((sum, { tricks }) => sum + tricks, 0);
    const bids = ({ players }) => players.filter(({ hasBid }) => hasBid).length;
    const before = laid(previous);
    const now = laid(state);
    // A poker trick sounds when its cards leave the table. In Kozel and at the end of a round
    // they stay until the next attack or deal, so the trick sounds as soon as it is won.
    const trick = kozel || state.roundFinished ? taken(state) > taken(previous) : before.length && !now.length;
    return [
        now.some(card => !before.includes(card)) && 'card',
        trick && 'trick',
        bids(state) > bids(previous) && 'bid',
        dealt && 'deal',
    ].filter(Boolean);
}

class TableSounds {
    constructor() {
        this.buffers = new Map();
        try {
            this.enabled = localStorage.getItem(SOUND_STORAGE) !== 'off';
        } catch {
            this.enabled = true;
        }
        // Browsers allow sound only after the person has touched the page.
        // A phone may stop it again in the background, so every touch checks it.
        for (const event of ['pointerup', 'keydown']) window.addEventListener(event, () => this.unlock());
    }

    unlock() {
        if (!this.enabled) return;
        if (!this.context) {
            this.context = new AudioContext();
            this.output = this.context.createGain();
            this.output.gain.value = SOUND_VOLUME;
            this.output.connect(this.context.destination);
            for (const name of SOUNDS) void this.load(name);
        }
        if (this.context.state !== 'running') this.context.resume().catch(() => {});
    }

    async load(name) {
        try {
            const response = await fetch(`sounds/${name}.m4a`);
            if (response.ok) this.buffers.set(name, await this.context.decodeAudioData(await response.arrayBuffer()));
        } catch {
            // The game goes on without this sound.
        }
    }

    toggle() {
        this.enabled = !this.enabled;
        try {
            localStorage.setItem(SOUND_STORAGE, this.enabled ? 'on' : 'off');
        } catch {
            // The choice still works until the page is closed.
        }
        this.unlock();
    }

    follow(previous, state) {
        const names = tableSounds(previous, state);
        for (const name of names) this.play(name, name === 'trick' && names.includes('card') ? TRICK_DELAY : 0);
    }

    play(name, delay) {
        const buffer = this.buffers.get(name);
        if (!this.enabled || !buffer || document.hidden || this.context.state !== 'running') return;
        const source = this.context.createBufferSource();
        source.buffer = buffer;
        source.connect(this.output);
        source.start(this.context.currentTime + delay);
    }
}
