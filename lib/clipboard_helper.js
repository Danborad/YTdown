const { isIP } = require('net');
const { extractUrlFromInput } = require('./xiaohongshu');

const TRACKING_QUERY_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'ref', 'tracking_source'];

function matchesHost(hostname, domain) {
    return hostname === domain || hostname.endsWith(`.${domain}`);
}

const SUPPORTED_MEDIA_RULES = [
    {
        platform: 'YouTube',
        match: (host, pathname) => (
            (host === 'youtu.be' && pathname.length > 1)
            || (matchesHost(host, 'youtube.com') && /^\/(?:watch|shorts\/|live\/|embed\/)/i.test(pathname))
        )
    },
    {
        platform: 'Bilibili',
        match: (host, pathname) => (
            (host === 'b23.tv' && pathname.length > 1)
            || (matchesHost(host, 'bilibili.com') && /^\/(?:video\/|bangumi\/)/i.test(pathname))
        )
    },
    {
        platform: 'Vimeo',
        match: (host, pathname) => (
            matchesHost(host, 'vimeo.com')
            && /^\/(?:video\/|showcase\/|channels\/|\d+)/i.test(pathname)
        )
    },
    {
        platform: 'Behance',
        match: (host, pathname) => (
            matchesHost(host, 'behance.net') && /^\/gallery\/\d+/i.test(pathname)
        )
    },
    {
        platform: '小红书',
        match: (host, pathname) => (
            (matchesHost(host, 'xhslink.com') && pathname.length > 1)
            || (matchesHost(host, 'xiaohongshu.com')
                && /^\/(?:explore\/|discovery\/item\/|user\/profile\/[^/]+\/[0-9a-f]{24})/i.test(pathname))
        )
    },
    {
        platform: 'Artlist',
        match: (host, pathname) => (
            matchesHost(host, 'artlist.io') && /^\/(?:royalty-free-music\/|sfx\/)/i.test(pathname)
        )
    },
    {
        platform: 'X (Twitter)',
        match: (host, pathname) => (
            (matchesHost(host, 'x.com') || matchesHost(host, 'twitter.com'))
            && /\/status\/\d+/i.test(pathname)
        )
    },
    {
        platform: 'TikTok',
        match: (host, pathname) => (
            matchesHost(host, 'tiktok.com') && pathname.length > 1
        )
    },
    {
        platform: 'Instagram',
        match: (host, pathname) => (
            matchesHost(host, 'instagram.com') && /^\/(?:reel|p|tv)\//i.test(pathname)
        )
    },
    {
        platform: '抖音',
        match: (host, pathname) => (
            matchesHost(host, 'douyin.com') && pathname.length > 1
        )
    },
    {
        platform: '微博',
        match: (host, pathname) => (
            (matchesHost(host, 'weibo.com') || matchesHost(host, 'weibo.cn'))
            && /^\/(?:tv\/|show)/i.test(pathname)
        )
    },
    {
        platform: '新片场',
        match: (host, pathname) => (
            matchesHost(host, 'xinpianchang.com') && /^\/a\d+/i.test(pathname)
        )
    }
];

/**
 * 规范化 URL 作为去重 key（hostname 转小写，仅在存在追踪参数时清理，避免无故重编码其他查询串）
 */
function normalizeClipboardKey(rawUrl) {
    const extracted = extractUrlFromInput(rawUrl);
    if (!extracted) return '';

    try {
        const urlObj = new URL(extracted);
        if (!['http:', 'https:'].includes(urlObj.protocol)) return '';
        urlObj.hostname = urlObj.hostname.toLowerCase();
        if (TRACKING_QUERY_PARAMS.some((param) => urlObj.searchParams.has(param))) {
            TRACKING_QUERY_PARAMS.forEach((param) => urlObj.searchParams.delete(param));
        }
        return urlObj.toString().replace(/\/$/, '');
    } catch {
        return '';
    }
}

/**
 * 从剪贴板文本中识别受支持的视频/作品链接，普通网页链接直接忽略返回 null
 */
function detectSupportedClipboardMedia(rawText) {
    const text = String(rawText || '').trim();
    if (!text || text.length > 4000) return null;

    const extracted = extractUrlFromInput(text);
    if (!extracted) return null;

    let urlObj;
    try {
        urlObj = new URL(extracted);
    } catch {
        return null;
    }

    if (!['http:', 'https:'].includes(urlObj.protocol)) {
        return null;
    }

    const host = urlObj.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || isIP(host) !== 0) {
        return null;
    }

    const pathname = urlObj.pathname || '/';
    const matchedRule = SUPPORTED_MEDIA_RULES.find((rule) => rule.match(host, pathname));
    if (!matchedRule) {
        return null;
    }

    const normalizedKey = normalizeClipboardKey(extracted);
    if (!normalizedKey) {
        return null;
    }

    const displayUrl = extracted.length > 96 ? `${extracted.slice(0, 93)}...` : extracted;
    return {
        url: extracted,
        normalizedKey,
        platform: matchedRule.platform,
        displayUrl
    };
}

module.exports = {
    TRACKING_QUERY_PARAMS,
    normalizeClipboardKey,
    detectSupportedClipboardMedia
};
