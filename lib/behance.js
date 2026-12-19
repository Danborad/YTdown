const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BEHANCE_REFERER = 'https://www.behance.net/';

const NON_VIDEO_EMBED_DOMAINS = [
    'figma.com',
    'sketchfab.com',
    'codepen.io',
    'spotify.com',
    'soundcloud.com',
    'bandcamp.com',
    'behance.net',
    'adobe.io',
    'google.com/maps'
];

function isBehanceUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        if (!['http:', 'https:'].includes(parsed.protocol)) return false;
        const host = parsed.hostname.toLowerCase();
        return host === 'behance.net' || host.endsWith('.behance.net');
    } catch {
        return false;
    }
}

function extractBehanceGalleryId(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        const match = parsed.pathname.match(/\/gallery\/(\d+)/i);
        return match ? match[1] : '';
    } catch {
        return '';
    }
}

function decodeHtmlEntities(text) {
    const source = String(text || '');
    if (!source) return '';
    return source
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&#x27;/gi, "'")
        .replace(/&#x2f;|&#47;/gi, '/')
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function normalizeHttpUrl(rawUrl) {
    let url = decodeHtmlEntities(String(rawUrl || '')
        .replace(/\\u002f/gi, '/')
        .replace(/\\u0026/gi, '&')
        .replace(/\\\//g, '/')
        .trim());
    if (!url) return '';
    if (url.startsWith('//')) {
        url = `https:${url}`;
    } else if (url.startsWith('http://')) {
        url = `https://${url.slice('http://'.length)}`;
    }
    try {
        const parsed = new URL(url);
        return ['http:', 'https:'].includes(parsed.protocol) ? parsed.toString() : '';
    } catch {
        return '';
    }
}

function isBehanceChallengeResponse(statusCode, html) {
    const code = Number(statusCode) || 0;
    if (code === 403 || code === 429) return true;

    const source = String(html || '').trim();
    if (!source) return true;

    if (/<script[^>]+id=["']beconfig-store_state["'][^>]*>/i.test(source)) {
        return false;
    }

    return /_fs-ch-|js_challenge_value|challenge-platform|verify you are human|cf-browser-verification/i.test(source);
}

function extractIframeSrc(htmlSnippet) {
    const source = String(htmlSnippet || '');
    if (!source) return '';

    const iframeMatch = source.match(/<iframe\b[^>]*\bsrc=["']([^"']+)["']/i)
        || source.match(/<source\b[^>]*\bsrc=["']([^"']+)["']/i);
    if (!iframeMatch) return '';

    return normalizeHttpUrl(iframeMatch[1]);
}

function extractBehanceStoreState(html) {
    const source = String(html || '');
    const match = source.match(/<script[^>]*id=["']beconfig-store_state["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match || !match[1]) return null;

    try {
        const parsed = JSON.parse(match[1].trim());
        const project = parsed?.project?.project || parsed?.project || null;
        return project && typeof project === 'object' ? project : null;
    } catch {
        return null;
    }
}

function extractCcvVideoSources(embedHtml) {
    const source = String(embedHtml || '');
    const mp4Set = new Set();
    const hlsSet = new Set();

    const addMediaUrl = (raw) => {
        const normalized = normalizeHttpUrl(raw);
        if (!normalized) return;
        const lowerPath = normalized.split('?')[0].toLowerCase();
        if (lowerPath.endsWith('.m3u8')) {
            hlsSet.add(normalized);
        } else if (lowerPath.endsWith('.mp4') || normalized.includes('mp4')) {
            mp4Set.add(normalized);
        }
    };

    const sourceTagRe = /<source\b[^>]*\bsrc=["']([^"']+)["']/gi;
    let m;
    while ((m = sourceTagRe.exec(source)) !== null) {
        addMediaUrl(m[1]);
    }

    const directUrlRe = /(?:https?:)?\/\/[^"'\s<>\\]+\.(?:mp4|m3u8)(?:\?[^"'\s<>\\]*)?/gi;
    while ((m = directUrlRe.exec(source)) !== null) {
        addMediaUrl(m[0]);
    }

    let posterUrl = '';
    const posterMatch = source.match(/\bposter=["']([^"']+)["']/i)
        || source.match(/"(?:poster|posterUrl|thumbnail)"\s*:\s*["']([^"']+)["']/i);
    if (posterMatch) {
        posterUrl = normalizeHttpUrl(posterMatch[1]);
    }

    return {
        mp4Urls: Array.from(mp4Set),
        hlsUrls: Array.from(hlsSet),
        posterUrl
    };
}

function isNonVideoEmbedUrl(url) {
    const lower = String(url || '').toLowerCase();
    return NON_VIDEO_EMBED_DOMAINS.some((domain) => lower.includes(domain));
}

function pickProjectThumbnail(projectData) {
    if (!projectData || typeof projectData !== 'object') return '';

    const covers = projectData.covers;
    if (covers && typeof covers === 'object') {
        const preferredKeys = ['max_808', 'size_808', '808', 'size_404', 'max_404', '404', 'original', '202'];
        for (const key of preferredKeys) {
            const val = covers[key];
            const candidate = typeof val === 'string' ? val : val?.url;
            const normalized = normalizeHttpUrl(candidate);
            if (normalized) return normalized;
        }
        for (const val of Object.values(covers)) {
            const candidate = typeof val === 'string' ? val : val?.url;
            const normalized = normalizeHttpUrl(candidate);
            if (normalized) return normalized;
        }
    }

    const modules = Array.isArray(projectData.modules) ? projectData.modules : [];
    for (const mod of modules) {
        if (!mod || typeof mod !== 'object') continue;
        const sizes = mod.sizes || mod.imageSizes?.allAvailable;
        if (Array.isArray(sizes)) {
            const pick = sizes.find((s) => s?.url);
            if (pick) {
                const normalized = normalizeHttpUrl(pick.url);
                if (normalized) return normalized;
            }
        } else if (sizes && typeof sizes === 'object') {
            const direct = sizes.max_1240 || sizes.disp || sizes.original || Object.values(sizes)[0];
            const candidate = typeof direct === 'string' ? direct : direct?.url;
            const normalized = normalizeHttpUrl(candidate);
            if (normalized) return normalized;
        }
        const directSrc = normalizeHttpUrl(mod.src || mod.image || mod.poster);
        if (directSrc && /\.(jpg|jpeg|png|webp)/i.test(directSrc)) {
            return directSrc;
        }
    }

    return '';
}

function normalizeRenditionsList(rawRenditions) {
    if (!Array.isArray(rawRenditions)) return [];
    return rawRenditions
        .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const url = normalizeHttpUrl(item.url || item.src);
            if (!url) return null;
            const cleanPath = url.split('?')[0].toLowerCase();
            const isHls = cleanPath.endsWith('.m3u8');
            return {
                url,
                width: Number(item.width) || 0,
                height: Number(item.height) || 0,
                bitrate: Number(item.bitrate) || Number(item.avgBitrate) || 0,
                isHls,
                quality: String(item.quality || '').trim()
            };
        })
        .filter(Boolean);
}

function formatHeightLabel(height, suffix = 'MP4') {
    const h = Number(height) || 0;
    if (!h) return `默认画质 (${suffix})`;
    if (h >= 2160) return `${h}p (4K)`;
    if (h >= 1440) return `${h}p (2K)`;
    return `${h}p (${suffix})`;
}

function buildAdobeRenditionFormats(renditions = [], ccvSources = null) {
    const normalized = normalizeRenditionsList(renditions);
    const seenUrls = new Set(normalized.map((item) => item.url));

    if (ccvSources && Array.isArray(ccvSources.mp4Urls)) {
        ccvSources.mp4Urls.forEach((url) => {
            const clean = normalizeHttpUrl(url);
            if (clean && !seenUrls.has(clean)) {
                seenUrls.add(clean);
                normalized.push({ url: clean, width: 0, height: 0, bitrate: 0, isHls: false, quality: '' });
            }
        });
    }
    if (ccvSources && Array.isArray(ccvSources.hlsUrls)) {
        ccvSources.hlsUrls.forEach((url) => {
            const clean = normalizeHttpUrl(url);
            if (clean && !seenUrls.has(clean)) {
                seenUrls.add(clean);
                normalized.push({ url: clean, width: 0, height: 0, bitrate: 0, isHls: true, quality: '' });
            }
        });
    }

    // 直链 MP4 排前面，按分辨率、码率降序
    normalized.sort((a, b) => {
        if (a.isHls !== b.isHls) return a.isHls ? 1 : -1;
        if (b.height !== a.height) return b.height - a.height;
        return b.bitrate - a.bitrate;
    });

    const renditionUrlMap = {};
    const specificFormats = [];
    const seenLabelKeys = new Set();

    normalized.forEach((item, index) => {
        const suffix = item.isHls ? 'HLS' : 'MP4';
        const label = item.isHls
            ? (item.height ? `${item.height}p (HLS)` : '自适应流 (HLS)')
            : (item.height ? formatHeightLabel(item.height, 'MP4') : (item.quality ? `${item.quality} (MP4)` : 'Adobe 直链'));

        if (seenLabelKeys.has(label)) return;
        seenLabelKeys.add(label);

        const formatId = item.isHls
            ? `adobe_hls_${index}`
            : `adobe_mp4_${item.height || 'orig'}_${index}`;

        renditionUrlMap[formatId] = item.url;
        specificFormats.push({
            format_id: formatId,
            resolution: label,
            ext: 'mp4',
            filesize: '自动',
            hasAudio: true,
            mp4Compatible: true
        });
    });

    const defaultUrl = normalized[0]?.url || '';
    if (defaultUrl) {
        renditionUrlMap['bestvideo+bestaudio/best'] = defaultUrl;
    }

    const formats = defaultUrl
        ? [
            { format_id: 'bestvideo+bestaudio/best', resolution: '🔥 最高画质', ext: 'mp4', filesize: '自动', hasAudio: true, mp4Compatible: true },
            ...specificFormats
        ]
        : [];

    return {
        formats,
        renditionUrlMap,
        defaultUrl,
        defaultFormatId: 'bestvideo+bestaudio/best'
    };
}

function extractBehanceProjectMedia(projectData, pageUrl = '') {
    if (!projectData || typeof projectData !== 'object') {
        throw new Error('Behance 作品数据无效');
    }

    const galleryId = String(projectData.id || extractBehanceGalleryId(pageUrl) || '').trim();
    const rawTitle = String(projectData.name || projectData.title || '').trim();
    const title = rawTitle || (galleryId ? `Behance_${galleryId}` : 'Behance 作品');

    const owners = Array.isArray(projectData.owners) ? projectData.owners : [];
    const author = owners
        .map((owner) => String(owner?.display_name || owner?.displayName || owner?.username || '').trim())
        .filter(Boolean)
        .join(', ');

    const thumbnail = pickProjectThumbnail(projectData);
    const modules = Array.isArray(projectData.modules) ? projectData.modules : [];

    if (modules.length === 0) {
        const access = projectData.matureAccess;
        if (access === 'logged-out') {
            throw new Error('该 Behance 作品需登录后访问，请在浏览器登录 Behance 并同步 Cookie 后重试');
        }
        if (access === 'restricted-safe') {
            throw new Error('该 Behance 作品受安全浏览策略限制，无法在未开放权限下解析');
        }
        return { galleryId, title, author, thumbnail, items: [] };
    }

    const rawItems = [];
    const seenKeys = new Set();

    const pushUniqueItem = (item) => {
        const key = item.kind === 'adobe_video'
            ? (item.ccvEmbedUrl || item.renditions?.[0]?.url || '')
            : item.embedUrl;
        if (!key || seenKeys.has(key)) return;
        seenKeys.add(key);
        rawItems.push(item);
    };

    const inspectModule = (mod) => {
        if (!mod || typeof mod !== 'object') return;
        const typeStr = String(mod.__typename || mod.type || '').toLowerCase();

        if (typeStr.includes('mediacollection') || typeStr === 'media_collection') {
            const components = Array.isArray(mod.components) ? mod.components : [];
            components.forEach((comp) => inspectModule(comp));
            return;
        }

        if (typeStr.includes('video')) {
            const ccvEmbedUrl = extractIframeSrc(mod.embed) || normalizeHttpUrl(mod.src);
            const renditions = normalizeRenditionsList(mod.videoData?.renditions || mod.renditions);
            if (!ccvEmbedUrl && renditions.length === 0) return;

            const thumb = normalizeHttpUrl(mod.poster || mod.image || mod.videoData?.poster || '');
            pushUniqueItem({
                kind: 'adobe_video',
                ccvEmbedUrl,
                renditions,
                thumbnail: thumb || thumbnail,
                rawTitle: String(mod.title || mod.caption || '').trim()
            });
            return;
        }

        if (typeStr.includes('embed')) {
            const embedSnippet = mod.originalEmbed || mod.original_embed || mod.fluidEmbed || mod.fluid_embed || mod.embed || '';
            const embedUrl = extractIframeSrc(embedSnippet) || normalizeHttpUrl(mod.src);
            if (!embedUrl || isNonVideoEmbedUrl(embedUrl)) return;

            const thumb = normalizeHttpUrl(mod.thumbnail || mod.image || mod.poster || '');
            if (embedUrl.toLowerCase().includes('ccv.adobe.com')) {
                pushUniqueItem({
                    kind: 'adobe_video',
                    ccvEmbedUrl: embedUrl,
                    renditions: [],
                    thumbnail: thumb || thumbnail,
                    rawTitle: String(mod.title || mod.caption || '').trim()
                });
            } else {
                pushUniqueItem({
                    kind: 'embed_video',
                    embedUrl,
                    thumbnail: thumb || thumbnail,
                    rawTitle: String(mod.title || mod.caption || '').trim()
                });
            }
        }
    };

    modules.forEach((mod) => inspectModule(mod));

    const items = rawItems.map((item, idx) => {
        const defaultName = rawItems.length === 1
            ? title
            : `${title} - 视频 ${idx + 1}`;
        return {
            index: idx,
            kind: item.kind,
            title: item.rawTitle || defaultName,
            ccvEmbedUrl: item.ccvEmbedUrl || '',
            renditions: item.renditions || [],
            embedUrl: item.embedUrl || '',
            thumbnail: item.thumbnail || thumbnail
        };
    });

    return {
        galleryId,
        title,
        author,
        thumbnail,
        items
    };
}

module.exports = {
    USER_AGENT,
    BEHANCE_REFERER,
    isBehanceUrl,
    extractBehanceGalleryId,
    isBehanceChallengeResponse,
    decodeHtmlEntities,
    extractIframeSrc,
    extractBehanceStoreState,
    extractCcvVideoSources,
    buildAdobeRenditionFormats,
    extractBehanceProjectMedia
};
