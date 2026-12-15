const COPIED_DURATION = 2000;

// The list under the "Меню" button of the table.
class TableMenu {
    constructor(game) {
        this.game = game;
        this.button = document.getElementById('openMenu');
        this.list = document.getElementById('tableMenu');
        this.button.onclick = () => this.toggle(this.list.hidden);

        const quit = document.getElementById('quitDialog');
        const rules = document.getElementById('rulesDialog');
        game.makeClosable(quit, 'closeQuit');
        game.makeClosable(rules, 'closeRules');
        document.getElementById('stayBtn').onclick = () => quit.close();
        document.getElementById('confirmQuit').onclick = () => {
            quit.close();
            game.transport.command('leave');
        };

        const items = {
            pauseBtn: () => game.transport.command('pause'),
            rulesBtn: () => {
                const kozel = game.gameState.gameType === 'kozel';
                document.getElementById('pokerRules').hidden = kozel;
                document.getElementById('kozelRules').hidden = !kozel;
                rules.showModal();
            },
            toMenuBtn: () => game.transport.returnToMenu('', true),
            quitBtn: () => quit.showModal(),
        };
        for (const [id, onClick] of Object.entries(items)) {
            document.getElementById(id).onclick = () => {
                this.close();
                onClick();
            };
        }
        // These two show their result in the list, so it stays open.
        document.getElementById('soundBtn').onclick = () => {
            game.sounds.toggle();
            this.showSound();
        };
        document.getElementById('copyCodeBtn').onclick = () => this.copyCode();
        this.showSound();

        document.addEventListener('click', event => {
            if (!this.list.hidden && !event.target.closest('.table-menu')) this.close();
        });
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || this.list.hidden) return;
            this.close();
            this.button.focus();
        });
    }

    toggle(open) {
        this.list.hidden = !open;
        this.button.setAttribute('aria-expanded', String(open));
    }

    close() {
        this.toggle(false);
    }

    showSound() {
        const { enabled } = this.game.sounds;
        const tag = document.getElementById('soundState');
        tag.textContent = enabled ? 'Вкл' : 'Выкл';
        tag.className = enabled ? 'tag tag-ok' : 'tag';
        document.getElementById('soundBtn').setAttribute('aria-pressed', String(enabled));
    }

    async copyCode() {
        const { roomId } = this.game;
        const tag = document.getElementById('menuRoomCode');
        try {
            await navigator.clipboard.writeText(roomId);
        } catch {
            // Plain HTTP on a LAN has no clipboard access. Select the code, so the person can copy it.
            getSelection().selectAllChildren(tag);
            if (!document.execCommand('copy')) return;
            getSelection().removeAllRanges();
        }
        tag.textContent = 'Скопирован';
        clearTimeout(this.copyTimer);
        this.copyTimer = setTimeout(() => { tag.textContent = roomId; }, COPIED_DURATION);
    }
}
