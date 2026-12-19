const fs = require('fs');
const { isIP } = require('net');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const XHS_REFERER = 'https://www.xiaohongshu.com/';
const XHS_ORIGIN = 'https://www.xiaohongshu.com';

const URL_EXTRACT_PATTERN = /https?:\/\/[^\s<>"'）】》」\]，。！？；]+/i;
const URL_TRAILING_PUNCTUATION = /[.,!?;:）)】》」'"`]+$/;
const NOTE_ID_PATTERNS = [
    /\/explore\/([0-9a-f]{24})(?:[/?#]|$)/i,
    /\/discovery\/item\/([0-9a-f]{24})(?:[/?#]|$)/i,
    /\/user\/profile\/[^/]+\/([0-9a-f]{24})(?:[/?#]|$)/i,
    /\/notes?\/([0-9a-f]{24})(?:[/?#]|$)/i
];
const CONTENT_TYPE_EXT_MAP = [
    ['video/mp4', 'mp4'],
    ['video/quicktime', 'mov'],
    ['image/webp', 'webp'],
    ['image/jpeg', 'jpg'],
    ['image/jpg', 'jpg'],
    ['image/png', 'png'],
    ['image/gif', 'gif'],
    ['image/avif', 'avif'],
    ['image/heic', 'heic']
];
const KNOWN_MEDIA_EXTENSIONS = ['mp4', 'mov', 'webp', 'jpg', 'jpeg', 'png', 'gif', 'avif', 'heic'];

function extractUrlFromInput(rawInput) {
    const text = String(rawInput || '').trim();
    if (!text) return '';

    const match = text.match(URL_EXTRACT_PATTERN);
    if (!match) return text;
    return match[0].replace(URL_TRAILING_PUNCTUATION, '');
}

function matchesDomain(hostname, allowedDomains) {
    const normalized = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    return allowedDomains.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
}

function isXiaohongshuUrl(value) {
    try {
        const parsed = new URL(String(value || '').trim());
        if (!['http:', 'https:'].includes(parsed.protocol)) return false;
        return matchesDomain(parsed.hostname, ['xiaohongshu.com', 'xhslink.com']);
    } catch (error) {
        return false;
    }
}

function isSafeXiaohongshuMediaUrl(value) {
    try {
        const parsed = new URL(String(value || '').trim());
        if (!['http:', 'https:'].includes(parsed.protocol)) return false;
        const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (!hostname || isIP(hostname)) return false;
        return matchesDomain(hostname, ['xhscdn.com', 'xiaohongshu.com']);
    } catch (error) {
        return false;
    }
}

function extractNoteIdFromUrl(url) {
    try {
        const parsed = new URL(String(url || '').trim());
        for (const pattern of NOTE_ID_PATTERNS) {
            const match = parsed.pathname.match(pattern);
            if (match) return match[1].toLowerCase();
        }
    } catch (error) {
        // 忽略非法 URL
    }
    return '';
}

function buildExploreFallbackUrl(url) {
    try {
        const parsed = new URL(String(url || '').trim());
        const match = parsed.pathname.match(/\/user\/profile\/[^/]+\/([0-9a-f]{24})(?:[/?#]|$)/i);
        if (!match) return '';
        return `https://www.xiaohongshu.com/explore/${match[1].toLowerCase()}${parsed.search || ''}`;
    } catch (error) {
        return '';
    }
}

function buildCookieHeaderFromNetscapeFile(cookieFilePath, targetUrl) {
    if (!cookieFilePath || !targetUrl || !fs.existsSync(cookieFilePath)) {
        return '';
    }

    let parsedTarget;
    try {
        parsedTarget = new URL(targetUrl);
    } catch (error) {
        return '';
    }

    const targetHost = parsedTarget.hostname.toLowerCase();
    const targetPath = parsedTarget.pathname || '/';
    const isHttps = parsedTarget.protocol === 'https:';
    const nowSeconds = Math.floor(Date.now() / 1000);
    const cookieMap = new Map();

    let rawContent = '';
    try {
        rawContent = fs.readFileSync(cookieFilePath, 'utf8');
    } catch (error) {
        return '';
    }

    const lines = rawContent.split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const fields = line.split('\t');
        if (fields.length < 7) continue;

        const rawDomain = fields[0].trim().toLowerCase();
        const includeSubdomains = fields[1].trim().toUpperCase() === 'TRUE' || rawDomain.startsWith('.');
        const cleanDomain = rawDomain.replace(/^\./, '');
        const cookiePath = fields[2].trim() || '/';
        const secure = fields[3].trim().toUpperCase() === 'TRUE';
        const expires = parseInt(fields[4].trim(), 10) || 0;
        const name = fields[5].trim();
        const value = fields.slice(6).join('\t');

        if (!cleanDomain || !name) continue;
        if (secure && !isHttps) continue;
        if (expires !== 0 && expires <= nowSeconds) continue;

        const domainMatched = targetHost === cleanDomain
            || (includeSubdomains && targetHost.endsWith(`.${cleanDomain}`));
        if (!domainMatched) continue;

        if (!targetPath.startsWith(cookiePath)) continue;

        cookieMap.set(name, value);
    }

    return Array.from(cookieMap.entries())
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
}

function detectXiaohongshuBlockReason(finalUrl, html) {
    const sourceHtml = String(html || '');
    try {
        const parsed = new URL(String(finalUrl || ''));
        const pathname = parsed.pathname.toLowerCase();
        if (pathname.includes('/404/sec_') || pathname === '/404') {
            const errorCode = parsed.searchParams.get('error_code') || '';
            const errorMsg = parsed.searchParams.get('error_msg') || '';
            const detail = [errorMsg, errorCode ? `错误码 ${errorCode}` : ''].filter(Boolean).join('，');
            return `小红书访问受限${detail ? `（${detail}）` : ''}：请从浏览器复制带有效 xsec_token 的新链接，并使用浏览器插件同步小红书 Cookie 后重试`;
        }
        if (pathname.includes('/website-login')) {
            return '小红书要求登录后才能访问该笔记，请先在浏览器登录小红书并通过插件同步 Cookie 后重试';
        }
    } catch (error) {
        // 忽略非法 URL
    }

    if (!sourceHtml.includes('__INITIAL_STATE__')) {
        if (/captcha|verify|安全验证|滑块|登录|website-login/i.test(sourceHtml)) {
            return '小红书触发了登录或安全验证，请先在浏览器打开该链接完成验证并通过插件同步 Cookie 后重试';
        }
    }
    return '';
}

function findMatchingDelimiter(text, openIndex, openChar = '{', closeChar = '}') {
    if (openIndex < 0 || text[openIndex] !== openChar) return -1;

    let depth = 0;
    let inString = false;
    let stringQuote = '';
    let escaped = false;

    for (let index = openIndex; index < text.length; index += 1) {
        const character = text[index];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (character === '\\') {
                escaped = true;
            } else if (character === stringQuote) {
                inString = false;
                stringQuote = '';
            }
            continue;
        }

        if (character === '"' || character === "'") {
            inString = true;
            stringQuote = character;
        } else if (character === openChar) {
            depth += 1;
        } else if (character === closeChar) {
            depth -= 1;
            if (depth === 0) return index;
        }
    }

    return -1;
}

function extractBalancedObject(text, openBraceIndex) {
    const closeBraceIndex = findMatchingDelimiter(text, openBraceIndex, '{', '}');
    return closeBraceIndex >= openBraceIndex ? text.slice(openBraceIndex, closeBraceIndex + 1) : '';
}

function isIdentChar(character) {
    return Boolean(character && /[A-Za-z0-9_$]/.test(character));
}

function findStringEnd(text, quoteIndex) {
    const quote = text[quoteIndex];
    let escaped = false;
    for (let index = quoteIndex + 1; index < text.length; index += 1) {
        const ch = text[index];
        if (escaped) {
            escaped = false;
        } else if (ch === '\\') {
            escaped = true;
        } else if (ch === quote) {
            return index;
        }
    }
    return text.length - 1;
}

/**
 * 在跳过字符串的前提下，将 JS __INITIAL_STATE__ 字面量清洗为标准 JSON。
 * 支持 undefined/NaN/Infinity/-Infinity/void 0 以及 new Set(...)/new Map(...)/其他 new Ctor(...)
 */
function sanitizeJsStateLiteralToJson(rawObjectLiteral) {
    const source = String(rawObjectLiteral || '');
    let result = '';
    let lastNonSpace = '';

    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];

        if (character === '"' || character === "'") {
            const endIndex = findStringEnd(source, index);
            result += source.slice(index, endIndex + 1);
            lastNonSpace = character;
            index = endIndex;
            continue;
        }

        const prevChar = index > 0 ? source[index - 1] : '';

        // 处理 -Infinity（仅在值上下文：开头或 :,[( 之后）
        if (character === '-' && (!lastNonSpace || ':,[('.includes(lastNonSpace))) {
            const negInfMatch = source.slice(index).match(/^-\s*Infinity(?![A-Za-z0-9_$])/);
            if (negInfMatch) {
                result += 'null';
                lastNonSpace = 'l';
                index += negInfMatch[0].length - 1;
                continue;
            }
        }

        if (!isIdentChar(prevChar)) {
            if (character === 'u' && source.startsWith('undefined', index) && !isIdentChar(source[index + 9])) {
                result += 'null';
                lastNonSpace = 'l';
                index += 8;
                continue;
            }
            if (character === 'N' && source.startsWith('NaN', index) && !isIdentChar(source[index + 3])) {
                result += 'null';
                lastNonSpace = 'l';
                index += 2;
                continue;
            }
            if (character === 'I' && source.startsWith('Infinity', index) && !isIdentChar(source[index + 8])) {
                result += 'null';
                lastNonSpace = 'l';
                index += 7;
                continue;
            }
            if (character === 'v' && source.startsWith('void', index)) {
                const voidMatch = source.slice(index).match(/^void(?:\s*\(\s*0\s*\)|\s+0)(?![A-Za-z0-9_$])/);
                if (voidMatch) {
                    result += 'null';
                    lastNonSpace = 'l';
                    index += voidMatch[0].length - 1;
                    continue;
                }
            }
            if (character === 'n' && source.startsWith('new', index)) {
                const newMatch = source.slice(index).match(/^new\s+([A-Za-z_$][A-Za-z0-9_$.]*)\s*\(/);
                if (newMatch) {
                    const openParenIdx = index + newMatch[0].length - 1;
                    const closeParenIdx = findMatchingDelimiter(source, openParenIdx, '(', ')');
                    if (closeParenIdx > openParenIdx) {
                        const ctorName = newMatch[1].split('.').pop();
                        const inner = source.slice(openParenIdx + 1, closeParenIdx).trim();
                        if (ctorName === 'Set' || ctorName === 'Map') {
                            if (inner.startsWith('[') && inner.endsWith(']')) {
                                result += sanitizeJsStateLiteralToJson(inner);
                                lastNonSpace = ']';
                            } else {
                                result += '[]';
                                lastNonSpace = ']';
                            }
                        } else {
                            result += 'null';
                            lastNonSpace = 'l';
                        }
                        index = closeParenIdx;
                        continue;
                    }
                }
            }
        }

        result += character;
        if (!/\s/.test(character)) {
            lastNonSpace = character;
        }
    }

    return result;
}

/**
 * 在对象字面量中按属性名提取对应的花括号子对象（跳过字符串内文本，防误匹配）
 */
function extractPropertyObjectLiteral(rawLiteral, propName) {
    const source = String(rawLiteral || '');
    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (character === '"' || character === "'") {
            const endIndex = findStringEnd(source, index);
            const rawKey = source.slice(index + 1, endIndex);
            if (rawKey === propName) {
                let cursor = endIndex + 1;
                while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
                if (source[cursor] === ':') {
                    cursor += 1;
                    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
                    if (source[cursor] === '{') {
                        const extracted = extractBalancedObject(source, cursor);
                        if (extracted) return extracted;
                    }
                }
            }
            index = endIndex;
        }
    }
    return '';
}

function extractInitialState(html) {
    const source = String(html || '');
    const markerMatch = source.match(/window\.__INITIAL_STATE__\s*=/);
    if (!markerMatch) return null;

    const openBraceIndex = source.indexOf('{', markerMatch.index + markerMatch[0].length);
    if (openBraceIndex < 0) return null;

    const rawLiteral = extractBalancedObject(source, openBraceIndex);
    if (!rawLiteral) return null;

    try {
        return JSON.parse(sanitizeJsStateLiteralToJson(rawLiteral));
    } catch (error) {
        // 整棵状态树若因无关模块引入新 JS 语法导致解析失败，尝试定向提取 noteDetailMap / note 子树
    }

    const noteDetailMapLiteral = extractPropertyObjectLiteral(rawLiteral, 'noteDetailMap');
    if (noteDetailMapLiteral) {
        try {
            return { note: { noteDetailMap: JSON.parse(sanitizeJsStateLiteralToJson(noteDetailMapLiteral)) } };
        } catch (error) {
            // 继续尝试 note 子树
        }
    }

    const noteLiteral = extractPropertyObjectLiteral(rawLiteral, 'note');
    if (noteLiteral) {
        try {
            return { note: JSON.parse(sanitizeJsStateLiteralToJson(noteLiteral)) };
        } catch (error) {
            return null;
        }
    }

    return null;
}

function normalizeMediaUrl(rawUrl) {
    let text = String(rawUrl || '')
        .replace(/\\u002f/gi, '/')
        .replace(/\\u0026/gi, '&')
        .replace(/\\\//g, '/')
        .trim();
    if (!text) return '';
    if (text.startsWith('//')) text = `https:${text}`;
    else if (text.startsWith('http://')) text = `https://${text.slice(7)}`;
    return text;
}

function guessXiaohongshuExtension(url, contentType = '', fallback = 'webp') {
    const normalizedType = String(contentType || '').toLowerCase();
    for (const [mimePrefix, ext] of CONTENT_TYPE_EXT_MAP) {
        if (normalizedType.includes(mimePrefix)) {
            return ext;
        }
    }

    const rawUrl = String(url || '').toLowerCase();
    let pathname = rawUrl;
    try {
        pathname = new URL(rawUrl).pathname.toLowerCase();
    } catch (error) {
        // 使用原始字符串
    }

    const xhsStyleMatch = pathname.match(/!(?:nd_|r_)[^/]*?(webp|jpe?g|png|gif|avif|heic)(?:_[a-z0-9]+)?$/i);
    if (xhsStyleMatch) {
        const matched = xhsStyleMatch[1].toLowerCase();
        return matched === 'jpeg' ? 'jpg' : matched;
    }

    const formatPathMatch = rawUrl.match(/[?&/](?:format|f)[=/](webp|jpe?g|png|gif|avif|heic|mp4|mov)\b/i);
    if (formatPathMatch) {
        const matched = formatPathMatch[1].toLowerCase();
        return matched === 'jpeg' ? 'jpg' : matched;
    }

    const cleanPathname = pathname.split('!')[0];
    for (const ext of KNOWN_MEDIA_EXTENSIONS) {
        if (cleanPathname.endsWith(`.${ext}`)) {
            return ext === 'jpeg' ? 'jpg' : ext;
        }
    }

    return fallback;
}

function formatByteSize(bytes) {
    const size = Number(bytes);
    if (!Number.isFinite(size) || size <= 0) return '未知';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = size;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    return `${value.toFixed(1)} ${units[index]}`;
}

function collectSafeUrls(candidates) {
    const urls = [];
    const seen = new Set();
    for (const candidate of candidates) {
        const normalized = normalizeMediaUrl(candidate);
        if (!normalized || !isSafeXiaohongshuMediaUrl(normalized) || seen.has(normalized)) continue;
        seen.add(normalized);
        urls.push(normalized);
    }
    return urls;
}

function pickThumbnailUrl(note) {
    const imageList = Array.isArray(note?.imageList) ? note.imageList : [];
    for (const img of imageList) {
        const infoUrls = Array.isArray(img?.infoList)
            ? img.infoList
                .filter((item) => item && item.imageScene === 'WB_DFT')
                .map((item) => item.url)
            : [];
        const urls = collectSafeUrls([img?.urlDefault, ...infoUrls, img?.urlPre, img?.url]);
        if (urls.length > 0) return urls[0];
    }
    return '';
}

function buildTitleFromNote(note, noteId) {
    const rawTitle = String(note?.title || '').trim();
    if (rawTitle) return rawTitle;

    const firstLine = String(note?.desc || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) || '';
    if (firstLine) {
        return firstLine.length > 60 ? `${firstLine.slice(0, 60)}...` : firstLine;
    }

    return noteId ? `小红书笔记_${noteId}` : '小红书笔记';
}

function flattenStreamItems(streamObj) {
    if (!streamObj || typeof streamObj !== 'object') return [];
    const items = [];
    Object.entries(streamObj).forEach(([codecKey, list]) => {
        if (!Array.isArray(list)) return;
        list.forEach((item) => {
            if (!item || typeof item !== 'object') return;
            items.push({
                ...item,
                videoCodec: String(item.videoCodec || codecKey || '').toUpperCase()
            });
        });
    });
    return items;
}

function extractVideoStreams(note) {
    const formats = [];
    const streamMap = {};

    const originKey = String(note?.video?.consumer?.originVideoKey || '').trim().replace(/^\/+/, '');
    if (originKey) {
        const originUrls = collectSafeUrls([
            `https://sns-video-bd.xhscdn.com/${originKey}`,
            `https://sns-video-hw.xhscdn.com/${originKey}`
        ]);
        if (originUrls.length > 0) {
            formats.push({
                format_id: 'origin',
                resolution: '无水印原画',
                ext: 'mp4',
                filesize: '自动',
                hasAudio: true,
                mp4Compatible: true
            });
            streamMap.origin = originUrls;
        }
    }

    const streamItems = flattenStreamItems(note?.video?.media?.stream)
        .map((item) => {
            const backupList = Array.isArray(item.backupUrls) ? item.backupUrls : [];
            const urls = collectSafeUrls([item.masterUrl, ...backupList]);
            return {
                ...item,
                height: Number(item.height) || 0,
                avgBitrate: Number(item.avgBitrate) || Number(item.videoBitrate) || 0,
                size: Number(item.size) || 0,
                urls
            };
        })
        .filter((item) => item.urls.length > 0)
        .sort((left, right) => {
            if (right.height !== left.height) return right.height - left.height;
            if (right.avgBitrate !== left.avgBitrate) return right.avgBitrate - left.avgBitrate;
            return right.size - left.size;
        });

    const seenVariants = new Set();
    streamItems.forEach((item, index) => {
        const codec = item.videoCodec || 'MP4';
        const variantKey = `${item.height}x${codec}`;
        if (seenVariants.has(variantKey)) return;
        seenVariants.add(variantKey);

        const formatId = item.height > 0 ? `stream_${item.height}_${codec.toLowerCase()}` : `stream_${index}`;
        const resolution = item.height > 0 ? `${item.height}p (${codec})` : `视频流 (${codec})`;

        formats.push({
            format_id: formatId,
            resolution,
            ext: 'mp4',
            filesize: formatByteSize(item.size),
            hasAudio: true,
            mp4Compatible: codec === 'H264' || codec === 'AVC'
        });
        streamMap[formatId] = item.urls;
    });

    return { formats, streamMap };
}

function extractImageAndLivePhotoEntries(note) {
    const imageList = Array.isArray(note?.imageList) ? note.imageList : [];
    const entries = [];
    let entryId = 0;

    imageList.forEach((img, idx) => {
        if (!img || typeof img !== 'object') return;
        const imageIndex = idx + 1;
        const infoUrls = Array.isArray(img.infoList)
            ? img.infoList
                .filter((item) => item && item.imageScene === 'WB_DFT')
                .map((item) => item.url)
            : [];
        const fallbackInfoUrls = Array.isArray(img.infoList)
            ? img.infoList.map((item) => item?.url)
            : [];

        const imgUrls = collectSafeUrls([img.urlDefault, ...infoUrls, img.urlPre, img.url, ...fallbackInfoUrls]);
        if (imgUrls.length === 0) return;

        const imgExt = guessXiaohongshuExtension(imgUrls[0], '', 'webp');
        entries.push({
            id: entryId++,
            kind: 'image',
            title: `图片 ${imageIndex}`,
            thumbnail: imgUrls[0],
            urls: imgUrls,
            ext: imgExt,
            selected: true,
            format_id: 'original',
            formats: [{
                format_id: 'original',
                resolution: `原图 (${imgExt.toUpperCase()})`,
                ext: imgExt
            }]
        });

        if (img.livePhoto && img.stream) {
            const liveStreams = flattenStreamItems(img.stream)
                .map((item) => {
                    const backupList = Array.isArray(item.backupUrls) ? item.backupUrls : [];
                    return {
                        height: Number(item.height) || 0,
                        avgBitrate: Number(item.avgBitrate) || Number(item.videoBitrate) || 0,
                        urls: collectSafeUrls([item.masterUrl, ...backupList])
                    };
                })
                .filter((item) => item.urls.length > 0)
                .sort((left, right) => {
                    if (right.height !== left.height) return right.height - left.height;
                    return right.avgBitrate - left.avgBitrate;
                });

            if (liveStreams.length > 0) {
                entries.push({
                    id: entryId++,
                    kind: 'livephoto',
                    title: `图片 ${imageIndex} · 实况视频`,
                    thumbnail: imgUrls[0],
                    urls: liveStreams[0].urls,
                    ext: 'mp4',
                    selected: true,
                    format_id: 'live-video',
                    formats: [{
                        format_id: 'live-video',
                        resolution: '实况视频 (MP4)',
                        ext: 'mp4'
                    }]
                });
            }
        }
    });

    return entries;
}

function findNoteFromState(initialState, noteIdHint = '') {
    const noteDetailMap = initialState?.note?.noteDetailMap;
    if (!noteDetailMap || typeof noteDetailMap !== 'object') return { noteId: noteIdHint, note: null };

    if (noteIdHint && noteDetailMap[noteIdHint]?.note) {
        return { noteId: noteIdHint, note: noteDetailMap[noteIdHint].note };
    }

    for (const [key, value] of Object.entries(noteDetailMap)) {
        if (value && typeof value === 'object' && value.note && typeof value.note === 'object') {
            return { noteId: String(value.note.noteId || key || noteIdHint), note: value.note };
        }
    }

    return { noteId: noteIdHint, note: null };
}

function parseXiaohongshuNote(html, finalUrl = '', noteIdHint = '') {
    const blockReason = detectXiaohongshuBlockReason(finalUrl, html);
    if (blockReason) {
        throw new Error(blockReason);
    }

    const initialState = extractInitialState(html);
    if (!initialState) {
        throw new Error('未在页面中找到小红书笔记数据，可能需同步小红书登录 Cookie 或刷新链接');
    }

    const effectiveNoteIdHint = noteIdHint || extractNoteIdFromUrl(finalUrl);
    const { noteId, note } = findNoteFromState(initialState, effectiveNoteIdHint);
    if (!note) {
        throw new Error('未在页面中找到小红书笔记数据，可能需同步小红书登录 Cookie 或刷新链接');
    }

    const resolvedNoteId = String(note.noteId || noteId || effectiveNoteIdHint || '');
    const title = buildTitleFromNote(note, resolvedNoteId);
    const author = String(note.user?.nickname || '').trim();
    const thumbnail = pickThumbnailUrl(note);

    const hasVideoPayload = note.type === 'video'
        || Boolean(note?.video?.consumer?.originVideoKey)
        || flattenStreamItems(note?.video?.media?.stream).length > 0;

    if (hasVideoPayload) {
        const { formats, streamMap } = extractVideoStreams(note);
        if (formats.length === 0) {
            throw new Error('未找到可用的小红书视频地址');
        }
        return {
            mediaType: 'video',
            noteId: resolvedNoteId,
            title,
            author,
            thumbnail,
            formats,
            streamMap,
            pageUrl: finalUrl
        };
    }

    const entries = extractImageAndLivePhotoEntries(note);
    if (entries.length === 0) {
        throw new Error('未在笔记中找到可下载的图片或视频内容');
    }

    return {
        mediaType: entries.length > 1 ? 'gallery' : 'image',
        noteId: resolvedNoteId,
        title,
        author,
        thumbnail: thumbnail || entries[0].thumbnail,
        entries,
        pageUrl: finalUrl
    };
}

module.exports = {
    USER_AGENT,
    XHS_REFERER,
    XHS_ORIGIN,
    extractUrlFromInput,
    isXiaohongshuUrl,
    isSafeXiaohongshuMediaUrl,
    extractNoteIdFromUrl,
    buildExploreFallbackUrl,
    buildCookieHeaderFromNetscapeFile,
    detectXiaohongshuBlockReason,
    sanitizeJsStateLiteralToJson,
    extractInitialState,
    normalizeMediaUrl,
    guessXiaohongshuExtension,
    parseXiaohongshuNote
};
