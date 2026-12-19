const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * 生成用于 yt-dlp `--print-to-file` 的唯一 UTF-8 临时文件路径
 */
function createOutputListFilePath(taskId, suffix = '') {
    const safeId = String(taskId || 'task').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeSuffix = suffix ? `-${String(suffix).replace(/[^a-zA-Z0-9_-]/g, '_')}` : '';
    const rand = Math.random().toString(16).slice(2, 8);
    return path.join(os.tmpdir(), `ytdl-files-${safeId}${safeSuffix}-${Date.now()}-${rand}.txt`);
}

/**
 * 从 yt-dlp `--print-to-file` 生成的 UTF-8 文件读取输出路径列表
 */
function readOutputPathsFromFile(listFilePath) {
    if (!listFilePath || !fs.existsSync(listFilePath)) {
        return [];
    }
    try {
        const content = fs.readFileSync(listFilePath, 'utf8');
        const seen = new Set();
        const paths = [];
        for (const line of content.split(/\r?\n/)) {
            const trimmed = line.replace(/^\uFEFF/, '').trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            paths.push(trimmed);
        }
        return paths;
    } catch {
        return [];
    }
}

/**
 * 安全清理 yt-dlp 临时输出清单文件
 */
function cleanupOutputListFile(listFilePath) {
    if (!listFilePath) return;
    try {
        fs.rmSync(listFilePath, { force: true });
    } catch {
        // 忽略不存在或权限导致的清理异常
    }
}

/**
 * 统计去重后实际落盘文件的总字节数
 */
function computeOutputFilesTotalBytes(filePaths) {
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
        return 0;
    }
    const seen = new Set();
    let totalBytes = 0;
    for (const rawPath of filePaths) {
        if (!rawPath) continue;
        const resolved = path.resolve(String(rawPath));
        const key = resolved.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        try {
            const stat = fs.statSync(resolved);
            if (stat.isFile() && stat.size > 0) {
                totalBytes += stat.size;
            }
        } catch {
            // 忽略缺失文件
        }
    }
    return totalBytes;
}

module.exports = {
    createOutputListFilePath,
    readOutputPathsFromFile,
    cleanupOutputListFile,
    computeOutputFilesTotalBytes
};
