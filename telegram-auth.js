const { createHmac, timingSafeEqual } = require('node:crypto');

const MAX_AGE_SECONDS = 24 * 60 * 60;

function verifiedTelegramName(initData, botToken) {
    if (!botToken || typeof initData !== 'string' || initData.length > 16384) return null;
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!/^[a-f0-9]{64}$/i.test(hash)) return null;

    // Sign the decoded fields exactly as Telegram sent them, before parsing user JSON.
    params.sort();
    const fields = [];
    let previous;
    for (const [key, value] of params) {
        if (key === previous || !/^\w+$/.test(key) || /[\r\n]/.test(value)) return null;
        previous = key;
        if (key !== 'hash') fields.push(`${key}=${value}`);
    }
    const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expected = createHmac('sha256', secret).update(fields.join('\n')).digest();
    if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return null;

    const date = params.get('auth_date');
    const age = Math.floor(Date.now() / 1000) - Number(date);
    if (!/^\d+$/.test(date) || age < 0 || age > MAX_AGE_SECONDS) return null;

    try {
        const user = JSON.parse(params.get('user'));
        if (!Number.isSafeInteger(user?.id) || user.id <= 0 || typeof user.first_name !== 'string') return null;
        // Match the room's 20-unit name limit without splitting a surrogate pair.
        return user.first_name.trim().slice(0, 20).replace(/[\uD800-\uDBFF]$/, '').trimEnd() || null;
    } catch {
        return null;
    }
}

module.exports = verifiedTelegramName;
