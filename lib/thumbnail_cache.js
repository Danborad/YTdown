const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const CACHE_EXTS = ['.jpg', '.png', '.webp', '.gif', '.avif'];
const CACHE_FILE_RE = /^([0-9a-f]{24})\.(jpg|png|webp|gif|avif)$/i;

const MIME_TO_EXT = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/avif': '.avif'
};

const EXT_TO_MIME = {
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif'
};

/**
 * 归一化缩略图 URL（确保 // 与 http:// 统一为 https://）
 */
function normalizeThumbnailUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('//')) {
        return `https:${trimmed}`;
    }
    if (trimmed.startsWith('http://')) {
        return `https://${trimmed.slice('http://'.length)}`;
    }
    return trimmed;
}

/**
 * 计算缩略图 URL 的 24 位 SHA-256 前缀
 */
function getThumbnailHash(rawUrl) {
    const normalized = normalizeThumbnailUrl(rawUrl);
    if (!normalized) return '';
    return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 24);
}

/**
 * 根据 Content-Type 推导缩略图扩展名
 */
function extensionFromMimeType(mimeType) {
    const clean = String(mimeType || '').split(';')[0].trim().toLowerCase();
    return MIME_TO_EXT[clean] || '.jpg';
}

/**
 * 根据文件扩展名返回标准 MIME 类型
 */
function mimeTypeFromExtension(ext) {
    const normalized = String(ext || '').trim().toLowerCase();
    const withDot = normalized.startsWith('.') ? normalized : `.${normalized}`;
    return EXT_TO_MIME[withDot] || 'image/jpeg';
}

/**
 * 在本地缓存目录查找指定 URL 对应的缩略图文件
 */
function findCachedThumbnail(cacheDir, rawUrl) {
    if (!cacheDir || !rawUrl) return null;
    const hash = getThumbnailHash(rawUrl);
    if (!hash) return null;

    for (const ext of CACHE_EXTS) {
        const fileName = `${hash}${ext}`;
        const filePath = path.join(cacheDir, fileName);
        try {
            const stat = fs.statSync(filePath);
            if (stat.isFile() && stat.size > 0) {
                return {
                    filePath,
                    fileName,
                    mimeType: mimeTypeFromExtension(ext),
                    fileUrl: pathToFileURL(filePath).href
                };
            }
        } catch {
            // 文件不存在或不可读，继续尝试下一扩展名
        }
    }
    return null;
}

/**
 * 将缩略图 Buffer 原子写入本地缓存，并清理同 hash 的其他旧格式文件
 */
function saveThumbnailBuffer(cacheDir, rawUrl, buffer, mimeType = 'image/jpeg') {
    if (!cacheDir || !rawUrl || !Buffer.isBuffer(buffer) || buffer.length === 0) {
        return null;
    }

    const hash = getThumbnailHash(rawUrl);
    if (!hash) return null;

    fs.mkdirSync(cacheDir, { recursive: true });
    const ext = extensionFromMimeType(mimeType);
    const fileName = `${hash}${ext}`;
    const filePath = path.join(cacheDir, fileName);
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;

    try {
        fs.writeFileSync(tmpPath, buffer);
        try {
            fs.renameSync(tmpPath, filePath);
        } catch {
            fs.writeFileSync(filePath, buffer);
            fs.rmSync(tmpPath, { force: true });
        }
    } catch {
        try {
            fs.rmSync(tmpPath, { force: true });
        } catch {
            // 忽略临时文件清理失败
        }
        return null;
    }

    for (const otherExt of CACHE_EXTS) {
        if (otherExt === ext) continue;
        const stalePath = path.join(cacheDir, `${hash}${otherExt}`);
        try {
            if (fs.existsSync(stalePath)) {
                fs.rmSync(stalePath, { force: true });
            }
        } catch {
            // 忽略旧扩展名清理失败
        }
    }

    return {
        filePath,
        fileName,
        mimeType: mimeTypeFromExtension(ext),
        fileUrl: pathToFileURL(filePath).href
    };
}

/**
 * 读取本地缓存缩略图并转换为 Data URL
 */
function readCachedThumbnailDataUrl(cacheDir, rawUrl) {
    const cached = findCachedThumbnail(cacheDir, rawUrl);
    if (!cached) return null;
    try {
        const buffer = fs.readFileSync(cached.filePath);
        if (!buffer || buffer.length === 0) return null;
        return `data:${cached.mimeType};base64,${buffer.toString('base64')}`;
    } catch {
        return null;
    }
}

/**
 * 根据活跃引用的 URL 集合清理孤立缩略图缓存文件
 */
function pruneUnusedThumbnails(cacheDir, activeUrls = []) {
    if (!cacheDir || !fs.existsSync(cacheDir)) {
        return { removedCount: 0 };
    }

    const keepHashes = new Set();
    for (const url of activeUrls) {
        const hash = getThumbnailHash(url);
        if (hash) keepHashes.add(hash.toLowerCase());
    }

    let removedCount = 0;
    try {
        const entries = fs.readdirSync(cacheDir);
        for (const entry of entries) {
            const match = CACHE_FILE_RE.exec(entry);
            if (!match) continue;
            if (!keepHashes.has(match[1].toLowerCase())) {
                try {
                    fs.rmSync(path.join(cacheDir, entry), { force: true });
                    removedCount += 1;
                } catch {
                    // 忽略单个文件删除失败
                }
            }
        }
    } catch {
        return { removedCount };
    }

    return { removedCount };
}

module.exports = {
    normalizeThumbnailUrl,
    getThumbnailHash,
    extensionFromMimeType,
    mimeTypeFromExtension,
    findCachedThumbnail,
    saveThumbnailBuffer,
    readCachedThumbnailDataUrl,
    pruneUnusedThumbnails
};
