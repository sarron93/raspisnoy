const SOUND_STORAGE = 'raspisnoy.sound';
const SOUND_VOLUME = .5;
const SOUND_FILES = { deal: ['deal'], card: ['card-1', 'card-2', 'card-3'], trick: ['trick'], bid: ['bid'] };

// Names the sound of the step from one state of the table to the next.
function tableSound(previous, state) {
    if (!previous || previous.roomId !== state.roomId || state.version === previous.version) return null;
    if (['waiting', 'finished'].includes(state.gameState)) return null;
    const sameRound = previous.gameState !== 'waiting' && previous.modeIdx === state.modeIdx
        && previous.roundNumber === state.roundNumber && previous.players.length === state.players.length;
    if (!sameRound) return 'deal';
    const laid = ({ cardsOnTable }) => (cardsOnTable || []).map(({ card }) => card.rank + card.suit);
    const before = laid(previous);
    if (laid(state).some(card => !before.includes(card))) return 'card';
    const taken = ({ players }) => players.reduce((sum, { tricks }) => sum + tricks, 0);
    // In poker the trick leaves the table after a pause. In Kozel thrown off cards never lie on it.
    if (before.length && !laid(state).length || taken(state) > taken(previous)) return 'trick';
    const bids = ({ players }) => players.filter(({ hasBid }) => hasBid).length;
    return bids(state) > bids(previous) ? 'bid' : null;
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
        const name = tableSound(previous, state);
        if (name) this.play(name);
    }

    play(name) {
        // Several files of one sound keep a row of cards from sounding mechanical.
        const files = SOUND_FILES[name];
        const buffer = this.buffers.get(files[Math.floor(Math.random() * files.length)]);
        if (!this.enabled || !buffer || document.hidden || this.context.state !== 'running') return;
        const source = this.context.createBufferSource();
        source.buffer = buffer;
        source.connect(this.output);
        source.start();
    }
}
