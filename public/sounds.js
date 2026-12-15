const SOUND_STORAGE = 'raspisnoy.sound';
const SOUND_VOLUME = .5;
// Seconds between two sounds of one step.
const SOUND_STEP = .35;
const SOUND_FILES = { card: ['card-1', 'card-2', 'card-3'], trick: ['trick'] };

// Names the sounds of the step from one state of the table to the next, in their order.
function tableSounds(previous, state) {
    if (!previous || previous.roomId !== state.roomId || state.version === previous.version) return [];
    const kozel = state.gameType === 'kozel';
    // The last trick of a Kozel game comes together with its result, in poker the result comes later.
    if (state.gameState === 'waiting' || (state.gameState === 'finished' && !kozel)) return [];
    const sameRound = previous.gameState !== 'waiting' && previous.modeIdx === state.modeIdx
        && previous.roundNumber === state.roundNumber && previous.players.length === state.players.length;
    if (!sameRound) return [];
    const laid = ({ cardsOnTable }) => (cardsOnTable || []).map(({ card }) => card.rank + card.suit);
    const taken = ({ players }) => players.reduce((sum, { tricks }) => sum + tricks, 0);
    const before = laid(previous);
    const now = laid(state);
    // A poker trick sounds when its cards leave the table. In Kozel and at the end of a round
    // they stay until the next attack or deal, so the trick sounds as soon as it is won.
    const trick = kozel || state.roundFinished ? taken(state) > taken(previous) : before.length && !now.length;
    return [
        now.some(card => !before.includes(card)) && 'card',
        trick && 'trick',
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
            for (const file of Object.values(SOUND_FILES).flat()) void this.load(file);
        }
        if (this.context.state !== 'running') this.context.resume().catch(() => {});
    }

    async load(file) {
        try {
            const response = await fetch(`sounds/${file}.m4a`);
            if (response.ok) this.buffers.set(file, await this.context.decodeAudioData(await response.arrayBuffer()));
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
        tableSounds(previous, state).forEach((name, index) => this.play(name, index * SOUND_STEP));
    }

    play(name, delay) {
        // Several files of one sound keep a row of cards from sounding mechanical.
        const files = SOUND_FILES[name];
        const buffer = this.buffers.get(files[Math.floor(Math.random() * files.length)]);
        if (!this.enabled || !buffer || document.hidden || this.context.state !== 'running') return;
        const source = this.context.createBufferSource();
        source.buffer = buffer;
        source.connect(this.output);
        source.start(this.context.currentTime + delay);
    }
}
