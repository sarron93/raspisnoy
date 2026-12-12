class Element {
    constructor(tagName = 'div') {
        this.tagName = tagName;
        this.className = '';
        this.style = { setProperty(name, value) { this[name] = String(value); } };
        this.dataset = {};
        this.attributes = {};
        this.children = [];
        this.classList = {
            contains: name => this.className.split(' ').includes(name),
            toggle: (name, enabled) => {
                const classes = new Set(this.className.split(' ').filter(Boolean));
                if (enabled) classes.add(name);
                else classes.delete(name);
                this.className = [...classes].join(' ');
            },
            add: name => this.classList.toggle(name, true),
            remove: name => this.classList.toggle(name, false),
        };
    }

    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name]; }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); return child; }
    replaceChildren(...children) { this.children = children; }
    set innerHTML(html) { this.replaceChildren(html); }
    set textContent(text) { this.replaceChildren(String(text)); }
    get textContent() { return this.children.map(node => node.textContent ?? node).join(''); }

    byClass(name) { return this.find(node => node.classList.contains(name)); }

    find(predicate) {
        return this.children.flatMap(child => child instanceof Element
            ? [...(predicate(child) ? [child] : []), ...child.find(predicate)] : []);
    }
}

module.exports = Element;
