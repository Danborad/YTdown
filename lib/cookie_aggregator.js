function normalizeBrowserName(name) {
    const cleaned = String(name || '').trim();
    return cleaned || '浏览器插件';
}

function sanitizeSourceId(rawId) {
    const cleaned = String(rawId || '').trim().replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 80);
    return cleaned;
}

function resolveSourceId(payload = {}) {
    const clientId = sanitizeSourceId(payload.clientId);
    if (clientId) return clientId;

    const browserKey = normalizeBrowserName(payload.browserName).toLowerCase().replace(/\s+/g, '_');
    return `legacy:${browserKey}`;
}

function normalizeSyncedCookies(cookies) {
    const seen = new Set();
    const normalized = [];

    (Array.isArray(cookies) ? cookies : []).forEach((cookie) => {
        if (!cookie || !cookie.domain || !cookie.name) return;

        const normalizedCookie = {
            domain: String(cookie.domain),
            hostOnly: Boolean(cookie.hostOnly),
            path: cookie.path || '/',
            secure: Boolean(cookie.secure),
            session: Boolean(cookie.session),
            expirationDate: Number(cookie.expirationDate) || 0,
            name: String(cookie.name),
            value: String(cookie.value || '')
        };

        const key = [
            normalizedCookie.domain.toLowerCase(),
            normalizedCookie.hostOnly ? 'H' : 'D',
            normalizedCookie.path,
            normalizedCookie.name
        ].join('|');
        if (seen.has(key)) return;
        seen.add(key);
        normalized.push(normalizedCookie);
    });

    return normalized;
}

function createEmptyStore() {
    return {
        version: 1,
        sources: {}
    };
}

function ensureStoreShape(rawStore) {
    if (!rawStore || typeof rawStore !== 'object' || !rawStore.sources || typeof rawStore.sources !== 'object') {
        return createEmptyStore();
    }
    return {
        version: 1,
        sources: { ...rawStore.sources }
    };
}

function upsertPairedSource(rawStore, { sourceId, browserName, pairedAt = new Date().toISOString() }) {
    const store = ensureStoreShape(rawStore);
    const id = sanitizeSourceId(sourceId) || resolveSourceId({ browserName });
    const existing = store.sources[id] || {};
    store.sources[id] = {
        sourceId: id,
        browserName: normalizeBrowserName(browserName || existing.browserName),
        pairedAt: pairedAt || existing.pairedAt || new Date().toISOString(),
        lastSyncAt: existing.lastSyncAt || '',
        cookies: Array.isArray(existing.cookies) ? existing.cookies : []
    };
    return store;
}

function upsertSyncedSource(rawStore, { sourceId, browserName, cookies, syncedAt = new Date().toISOString() }) {
    const store = ensureStoreShape(rawStore);
    const id = sanitizeSourceId(sourceId) || resolveSourceId({ browserName });
    const existing = store.sources[id] || {};
    const normalizedCookies = normalizeSyncedCookies(cookies);

    store.sources[id] = {
        sourceId: id,
        browserName: normalizeBrowserName(browserName || existing.browserName),
        pairedAt: existing.pairedAt || syncedAt,
        lastSyncAt: syncedAt,
        cookies: normalizedCookies
    };
    return store;
}

function parseTimestamp(value) {
    const ts = Date.parse(value || '');
    return Number.isNaN(ts) ? 0 : ts;
}

const AUTH_COOKIE_NAME_PATTERN = /^(?:auth_token|ct0|twid|sessdata|bili_jct|dedeuserid|sid|ssid|hsid|sapisid|__secure-1psid|__secure-3psid|__secure-1papisid|__secure-3papisid|sessionid|ds_user_id|web_session|a1|vuid|token|bein|bims_sid|bcp|ilo0)$/i;

function getCookieBaseDomain(rawDomain) {
    const clean = String(rawDomain || '').trim().toLowerCase().replace(/^\./, '');
    const parts = clean.split('.').filter(Boolean);
    if (parts.length <= 2) return clean;
    return parts.slice(-2).join('.');
}

function scoreDomainCookieGroup(cookies) {
    let hasAuthCookie = false;
    cookies.forEach((cookie) => {
        if (AUTH_COOKIE_NAME_PATTERN.test(String(cookie.name || '').trim())) {
            hasAuthCookie = true;
        }
    });
    return hasAuthCookie ? 1 : 0;
}

function buildBrowserSummary(browsers) {
    if (!Array.isArray(browsers) || browsers.length === 0) return '';

    const counts = new Map();
    const order = [];
    browsers.forEach((item) => {
        const name = normalizeBrowserName(item.browserName);
        if (!counts.has(name)) {
            counts.set(name, 0);
            order.push(name);
        }
        counts.set(name, counts.get(name) + 1);
    });

    return order
        .map((name) => {
            const count = counts.get(name);
            return count > 1 ? `${name} ×${count}` : name;
        })
        .join(' + ');
}

function aggregateStoreCookies(rawStore, nowSeconds = Math.floor(Date.now() / 1000)) {
    const store = ensureStoreShape(rawStore);
    const sourceEntries = Object.values(store.sources).filter((entry) => entry && typeof entry === 'object');

    // 对每个站点基础域名选出最可靠的浏览器桶（已登录认证Cookie优先，其次最近同步），避免访客Cookie与登录态混拼冲突
    const bestGroupByBaseDomain = new Map();
    sourceEntries.forEach((entry) => {
        const ts = parseTimestamp(entry.lastSyncAt || entry.pairedAt);
        const rawCookies = Array.isArray(entry.cookies) ? entry.cookies : [];
        const groupedByDomain = new Map();

        rawCookies.forEach((cookie) => {
            if (!cookie || !cookie.domain || !cookie.name) return;
            const expires = Number(cookie.expirationDate) || 0;
            if (!cookie.session && expires > 0 && expires <= nowSeconds) {
                return;
            }

            const domain = String(cookie.domain);
            const baseDomain = getCookieBaseDomain(domain);
            if (!groupedByDomain.has(baseDomain)) {
                groupedByDomain.set(baseDomain, []);
            }
            groupedByDomain.get(baseDomain).push({
                domain,
                hostOnly: Boolean(cookie.hostOnly),
                path: cookie.path || '/',
                secure: Boolean(cookie.secure),
                session: Boolean(cookie.session),
                expirationDate: expires,
                name: String(cookie.name),
                value: String(cookie.value || '')
            });
        });

        groupedByDomain.forEach((domainCookies, baseDomain) => {
            const authScore = scoreDomainCookieGroup(domainCookies);
            const currentBest = bestGroupByBaseDomain.get(baseDomain);
            const isBetter = !currentBest
                || authScore > currentBest.authScore
                || (authScore === currentBest.authScore && ts >= currentBest.ts);
            if (isBetter) {
                bestGroupByBaseDomain.set(baseDomain, { authScore, ts, cookies: domainCookies });
            }
        });
    });

    const mergedMap = new Map();
    bestGroupByBaseDomain.forEach(({ cookies: domainCookies }) => {
        domainCookies.forEach((cookie) => {
            const key = `${cookie.domain.toLowerCase()}|${cookie.hostOnly ? 'H' : 'D'}|${cookie.path}|${cookie.name}`;
            mergedMap.set(key, cookie);
        });
    });

    const browsers = [...sourceEntries]
        .sort((left, right) => {
            return parseTimestamp(right.lastSyncAt || right.pairedAt) - parseTimestamp(left.lastSyncAt || left.pairedAt);
        })
        .map((entry) => ({
            sourceId: entry.sourceId,
            browserName: normalizeBrowserName(entry.browserName),
            cookieCount: Array.isArray(entry.cookies) ? entry.cookies.length : 0,
            lastSyncAt: entry.lastSyncAt || '',
            pairedAt: entry.pairedAt || ''
        }));

    const cookies = Array.from(mergedMap.values()).sort((left, right) => {
        const leftKey = `${left.domain}|${left.name}|${left.path}`;
        const rightKey = `${right.domain}|${right.name}|${right.path}`;
        return leftKey.localeCompare(rightKey);
    });

    return {
        cookies,
        totalCookieCount: cookies.length,
        browsers,
        browserCount: browsers.length,
        browserSummary: buildBrowserSummary(browsers)
    };
}

module.exports = {
    normalizeBrowserName,
    resolveSourceId,
    normalizeSyncedCookies,
    createEmptyStore,
    upsertPairedSource,
    upsertSyncedSource,
    aggregateStoreCookies
};
