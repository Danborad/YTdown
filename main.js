/**
 * Electron 主进程
 * 负责窗口管理、IPC 通信、调用 yt-dlp
 */

const { app, BrowserWindow, ipcMain, dialog, shell, session, net, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const nodeNet = require('net');
const crypto = require('crypto');
const { spawn, execFile, spawnSync } = require('child_process');
const packageJson = require('./package.json');
const { convertVideo } = require('./lib/video_transcode');
const { buildDownloadArgs, YTDLP_OUTPUT_MARKER } = require('./lib/ytdlp_args');
const {
    USER_AGENT: ART_LIST_USER_AGENT,
    ARTLIST_GRAPHQL_ENDPOINTS,
    isArtlistUrl,
    extractArtlistTrackInfo,
    buildArtlistGraphqlRequest,
    parseArtlistGraphqlResponse,
    parseArtlistPage,
    guessArtlistExtension,
    isSafeArtlistAudioUrl
} = require('./lib/artlist');
const {
    USER_AGENT: XHS_USER_AGENT,
    XHS_REFERER,
    XHS_ORIGIN,
    extractUrlFromInput,
    isXiaohongshuUrl,
    isSafeXiaohongshuMediaUrl,
    extractNoteIdFromUrl,
    buildExploreFallbackUrl,
    buildCookieHeaderFromNetscapeFile,
    guessXiaohongshuExtension,
    parseXiaohongshuNote
} = require('./lib/xiaohongshu');
const {
    resolveSourceId,
    normalizeSyncedCookies: normalizeAggregatedCookies,
    createEmptyStore,
    upsertPairedSource,
    upsertSyncedSource,
    aggregateStoreCookies
} = require('./lib/cookie_aggregator');
const {
    parseChromiumProxyString,
    buildAria2DownloaderArgs,
    parseAria2ProgressLine
} = require('./lib/aria2_helper');
const {
    findCachedThumbnail,
    saveThumbnailBuffer,
    readCachedThumbnailDataUrl,
    pruneUnusedThumbnails
} = require('./lib/thumbnail_cache');
const {
    createOutputListFilePath,
    readOutputPathsFromFile,
    cleanupOutputListFile,
    computeOutputFilesTotalBytes
} = require('./lib/ytdlp_output');
const {
    USER_AGENT: BEHANCE_USER_AGENT,
    BEHANCE_REFERER,
    isBehanceUrl,
    isBehanceChallengeResponse,
    extractBehanceStoreState,
    extractCcvVideoSources,
    buildAdobeRenditionFormats,
    extractBehanceProjectMedia
} = require('./lib/behance');
const {
    normalizeClipboardKey,
    detectSupportedClipboardMedia
} = require('./lib/clipboard_helper');

// 应用目录
const APP_DIR = app.isPackaged
    ? path.dirname(app.getPath('exe'))
    : __dirname;

const RESOURCES_DIR = app.isPackaged
    ? path.join(process.resourcesPath)
    : APP_DIR;

const DATA_DIR = app.getPath('userData');
fs.mkdirSync(DATA_DIR, { recursive: true });

const THUMBNAILS_DIR = path.join(DATA_DIR, 'thumbnails');
fs.mkdirSync(THUMBNAILS_DIR, { recursive: true });

// 配置文件路径
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
const BUNDLED_YTDLP_EXE = path.join(RESOURCES_DIR, 'yt-dlp.exe');
const DATA_YTDLP_EXE = path.join(DATA_DIR, 'yt-dlp.exe');
const BUNDLED_ARIA2_EXE = path.join(RESOURCES_DIR, 'aria2c.exe');
const BUNDLED_NODE_DIR = app.isPackaged
    ? path.join(process.resourcesPath, 'node-runtime')
    : path.join(APP_DIR, 'node-runtime');
const BUNDLED_NODE_EXE = path.join(BUNDLED_NODE_DIR, 'node.exe');
const PLUGIN_COOKIE_FILE = path.join(DATA_DIR, 'browser_extension_cookies.txt');
const COOKIE_SOURCES_FILE = path.join(DATA_DIR, 'browser_extension_cookie_sources.json');
const COOKIE_SYNC_FALLBACK_DIR = path.join(require('os').homedir(), 'Downloads', 'YT下载器 Cookie Sync');
const COOKIE_SYNC_FALLBACK_FILE = path.join(COOKIE_SYNC_FALLBACK_DIR, 'browser_extension_cookies.txt');
const COOKIE_SYNC_PORT = 38491;
const COOKIE_SYNC_PORT_CANDIDATES = [38491, 38492, 38493, 38494, 38495];
const MAX_PROXY_IMAGE_BYTES = 10 * 1024 * 1024;
const PROXY_IMAGE_TIMEOUT_MS = 15000;
const GITHUB_REPO = 'Danborad/YTdown';
const APP_ICON = process.platform === 'win32'
    ? path.join(APP_DIR, 'icon.ico')
    : path.join(APP_DIR, 'icon.png');
const BUNDLED_EXTENSION_DIR = app.isPackaged
    ? path.join(process.resourcesPath, 'browser-extension')
    : path.join(APP_DIR, 'browser-extension');
const DATA_EXTENSION_DIR = path.join(DATA_DIR, 'browser-extension');
const EXTENSION_DIR = DATA_EXTENSION_DIR;
const COOKIE_SYNC_SITES = [
    { name: 'YouTube', domains: ['youtube.com', 'google.com', 'accounts.google.com'] },
    { name: 'Bilibili', domains: ['bilibili.com'] },
    { name: 'Vimeo', domains: ['vimeo.com'] },
    { name: 'TikTok', domains: ['tiktok.com'] },
    { name: 'X', domains: ['twitter.com', 'x.com'] },
    { name: 'Instagram', domains: ['instagram.com'] },
    { name: 'Behance', domains: ['behance.net', 'adobe.com'] },
    { name: '小红书', domains: ['xiaohongshu.com'] }
];

function generatePairToken() {
    return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function migrateLegacyFile(oldPath, newPath) {
    try {
        if (!fs.existsSync(newPath) && fs.existsSync(oldPath)) {
            fs.copyFileSync(oldPath, newPath);
        }
    } catch (error) {
        console.error(`迁移文件失败 ${oldPath} -> ${newPath}:`, error.message);
    }
}

migrateLegacyFile(path.join(APP_DIR, 'config.json'), CONFIG_FILE);
migrateLegacyFile(path.join(APP_DIR, 'tasks.json'), TASKS_FILE);

function ensureYtdlpExecutable() {
    try {
        if (!fs.existsSync(DATA_YTDLP_EXE) && fs.existsSync(BUNDLED_YTDLP_EXE)) {
            fs.copyFileSync(BUNDLED_YTDLP_EXE, DATA_YTDLP_EXE);
        }
    } catch (error) {
        console.error('初始化 yt-dlp 失败:', error.message);
    }
}

function ensureExtensionFiles() {
    try {
        if (fs.existsSync(BUNDLED_EXTENSION_DIR)) {
            fs.cpSync(BUNDLED_EXTENSION_DIR, DATA_EXTENSION_DIR, { recursive: true, force: true });
        }
    } catch (error) {
        console.error('初始化浏览器插件失败:', error.message);
    }
}

function getYtdlpExePath() {
    return fs.existsSync(DATA_YTDLP_EXE) ? DATA_YTDLP_EXE : BUNDLED_YTDLP_EXE;
}

function getChildProcessEnv() {
    const env = { ...process.env };
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
    const currentPath = env[pathKey] || '';
    const extraDirs = [];

    if (fs.existsSync(BUNDLED_ARIA2_EXE) || fs.existsSync(path.join(RESOURCES_DIR, 'ffmpeg.exe'))) {
        extraDirs.push(RESOURCES_DIR);
    }

    if (fs.existsSync(BUNDLED_NODE_EXE)) {
        extraDirs.push(BUNDLED_NODE_DIR);
    }

    if (extraDirs.length > 0) {
        env[pathKey] = `${extraDirs.join(path.delimiter)}${currentPath ? path.delimiter : ''}${currentPath}`;
    }

    return env;
}

// 启动时检查 yt-dlp
console.log('=== 启动信息 ===');
console.log('APP_DIR:', APP_DIR);
console.log('DATA_DIR:', DATA_DIR);
console.log('RESOURCES_DIR:', RESOURCES_DIR);
ensureYtdlpExecutable();
ensureExtensionFiles();
console.log('YTDLP_EXE:', getYtdlpExePath());
console.log('yt-dlp.exe 存在:', fs.existsSync(getYtdlpExePath()));

function loadCookieSourcesStore() {
    try {
        if (fs.existsSync(COOKIE_SOURCES_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(COOKIE_SOURCES_FILE, 'utf-8'));
            if (parsed && typeof parsed === 'object' && parsed.sources && typeof parsed.sources === 'object') {
                return parsed;
            }
        }
    } catch (error) {
        log('WARN', `[Cookie Sync] 读取多浏览器缓存失败: ${error.message}`);
    }
    return createEmptyStore();
}

function saveCookieSourcesStore(store) {
    try {
        fs.writeFileSync(COOKIE_SOURCES_FILE, JSON.stringify(store, null, 2), 'utf-8');
    } catch (error) {
        log('ERROR', `[Cookie Sync] 保存多浏览器缓存失败: ${error.message}`);
    }
}

// 全局状态
let mainWindow = null;
let config = loadConfig();
let cookieSourcesStore = loadCookieSourcesStore();
let activeTasks = {};
let completedTasks = loadTasks();
let systemLogs = [];
let ytdlpVersion = '检测中...';
let cookieSyncServer = null;
let cookieSyncServerPort = 0;
let preferredJsRuntime = '';
let jsRuntimeChecked = false;

saveConfig(config);

function getCookieSyncStatus() {
    const summary = aggregateStoreCookies(cookieSourcesStore);
    const browsers = summary.browsers;
    const browserDisplay = summary.browserSummary || config.cookie_sync_browser || '';
    const totalCount = summary.totalCookieCount > 0 ? summary.totalCookieCount : (config.cookie_sync_last_count || 0);

    return {
        running: Boolean(cookieSyncServer),
        port: cookieSyncServerPort || config.cookie_sync_port || COOKIE_SYNC_PORT,
        portCandidates: COOKIE_SYNC_PORT_CANDIDATES,
        token: config.cookie_sync_token,
        browser: browserDisplay,
        browsers,
        browserCount: browsers.length,
        paired: Boolean(config.cookie_sync_paired_at) || browsers.length > 0,
        pairedAt: config.cookie_sync_paired_at || '',
        lastSyncAt: config.cookie_sync_last_sync || '',
        lastCookieCount: totalCount,
        extensionDir: EXTENSION_DIR,
        sourceActive: config.cookie_source === 'plugin-sync',
        cookiesFile: PLUGIN_COOKIE_FILE,
        fallbackCookiesFile: COOKIE_SYNC_FALLBACK_FILE,
        lastMode: config.cookie_sync_last_mode || '',
        sites: COOKIE_SYNC_SITES
    };
}

function getPreferredJsRuntime() {
    if (jsRuntimeChecked) {
        return preferredJsRuntime;
    }

    const candidates = [
        { name: 'node', command: 'node', args: ['-v'] },
        { name: 'bun', command: 'bun', args: ['-v'] },
        { name: 'deno', command: 'deno', args: ['--version'] }
    ];

    for (const candidate of candidates) {
        try {
            const result = spawnSync(candidate.command, candidate.args, {
                encoding: 'utf8',
                windowsHide: true,
                env: getChildProcessEnv()
            });
            if (result.status === 0) {
                preferredJsRuntime = candidate.name;
                jsRuntimeChecked = true;
                return preferredJsRuntime;
            }
        } catch (error) {
            // ignore and try next runtime
        }
    }

    jsRuntimeChecked = true;
    preferredJsRuntime = '';
    return preferredJsRuntime;
}

function appendPreferredJsRuntime(args) {
    const runtime = getPreferredJsRuntime();
    if (runtime) {
        const insertIndex = Math.max(args.length - 1, 0);
        args.splice(insertIndex, 0, '--js-runtimes', runtime);
    }
    return runtime;
}

function sendCookieSyncUpdate() {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('cookie-sync-update', getCookieSyncStatus());
    }
}

function shouldAutoUsePluginSync() {
    return !config.cookies_file
        || config.cookie_source === 'plugin-sync'
        || config.cookies_file === PLUGIN_COOKIE_FILE
        || config.cookies_file === COOKIE_SYNC_FALLBACK_FILE;
}

function activatePluginCookieSource() {
    const pluginCookiePath = getBestCookieFilePath();
    if (!pluginCookiePath) {
        return { success: false, message: '还没有收到插件同步的 Cookie，请先在浏览器插件中完成连接并同步' };
    }

    config.cookies_file = pluginCookiePath;
    config.cookie_source = 'plugin-sync';
    config.cookie_browser = '';
    saveConfig(config);
    sendCookieSyncUpdate();
    return { success: true, path: pluginCookiePath };
}

function ensureFallbackCookieDir() {
    fs.mkdirSync(COOKIE_SYNC_FALLBACK_DIR, { recursive: true });
}

function getBestCookieFilePath() {
    if (fs.existsSync(PLUGIN_COOKIE_FILE)) return PLUGIN_COOKIE_FILE;
    if (fs.existsSync(COOKIE_SYNC_FALLBACK_FILE)) return COOKIE_SYNC_FALLBACK_FILE;
    return '';
}

function applyPluginCookieSource(cookiePath, syncMode) {
    config.cookie_sync_last_mode = syncMode || 'local-api';
    if (shouldAutoUsePluginSync()) {
        config.cookies_file = cookiePath;
        config.cookie_source = 'plugin-sync';
        config.cookie_browser = '';
    }
}

function saveSyncedCookies(cookies, syncMode = 'local-api', sourceMeta = {}) {
    const syncedAt = new Date().toISOString();
    const sourceId = resolveSourceId(sourceMeta);
    const browserName = sourceMeta.browserName || config.cookie_sync_browser || '浏览器插件';

    cookieSourcesStore = upsertSyncedSource(cookieSourcesStore, {
        sourceId,
        browserName,
        cookies,
        syncedAt
    });
    saveCookieSourcesStore(cookieSourcesStore);

    const summary = aggregateStoreCookies(cookieSourcesStore);
    const outputPath = syncMode === 'folder-fallback' ? COOKIE_SYNC_FALLBACK_FILE : PLUGIN_COOKIE_FILE;

    if (syncMode === 'folder-fallback') {
        ensureFallbackCookieDir();
    }

    fs.writeFileSync(outputPath, buildNetscapeCookieFile(summary.cookies), 'utf-8');
    applyPluginCookieSource(outputPath, syncMode);
    config.cookie_sync_browser = summary.browserSummary || browserName;
    config.cookie_sync_last_sync = syncedAt;
    config.cookie_sync_last_count = summary.totalCookieCount;
    saveConfig(config);

    const sourceCount = summary.browserCount;
    log('INFO', `[Cookie Sync] ${browserName} 已同步，当前共聚合 ${sourceCount} 个浏览器、${summary.totalCookieCount} 个 Cookie${syncMode === 'folder-fallback' ? '（目录兜底）' : ''}`);
    sendCookieSyncUpdate();

    return {
        cookieCount: summary.totalCookieCount,
        browserCount: sourceCount,
        browserSummary: config.cookie_sync_browser,
        outputPath,
        sourceActive: config.cookie_source === 'plugin-sync',
        mode: syncMode
    };
}

function resolveActiveCookieFile() {
    const preferredPaths = [config.cookies_file, PLUGIN_COOKIE_FILE, COOKIE_SYNC_FALLBACK_FILE]
        .filter(Boolean);

    for (const filePath of preferredPaths) {
        if (fs.existsSync(filePath)) {
            return filePath;
        }
    }

    return '';
}

function syncCookieFilePreference() {
    const activeCookieFile = resolveActiveCookieFile();
    if (!activeCookieFile) return;

    if (config.cookie_source === 'plugin-sync' || !config.cookies_file || !fs.existsSync(config.cookies_file)) {
        config.cookies_file = activeCookieFile;
        if (activeCookieFile === PLUGIN_COOKIE_FILE || activeCookieFile === COOKIE_SYNC_FALLBACK_FILE) {
            config.cookie_source = 'plugin-sync';
            config.cookie_browser = '';
            config.cookie_sync_last_mode = activeCookieFile === COOKIE_SYNC_FALLBACK_FILE ? 'folder-fallback' : (config.cookie_sync_last_mode || 'local-api');
        }
        saveConfig(config);
    }
}

function normalizeVersion(version) {
    return String(version || '').trim().replace(/^v/i, '');
}

function compareVersions(left, right) {
    const leftParts = normalizeVersion(left).split('.').map(part => parseInt(part, 10) || 0);
    const rightParts = normalizeVersion(right).split('.').map(part => parseInt(part, 10) || 0);
    const maxLength = Math.max(leftParts.length, rightParts.length);

    for (let i = 0; i < maxLength; i += 1) {
        const leftValue = leftParts[i] || 0;
        const rightValue = rightParts[i] || 0;
        if (leftValue > rightValue) return 1;
        if (leftValue < rightValue) return -1;
    }

    return 0;
}

function fetchJson(url) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        let totalBytes = 0;
        const chunks = [];
        const request = net.request({ method: 'GET', url });

        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (error) reject(error);
            else resolve(value);
        };

        request.setHeader('User-Agent', 'YTDownloader-App');
        request.setHeader('Accept', 'application/vnd.github+json');

        request.on('redirect', (statusCode, method, redirectUrl) => {
            try {
                const parsed = new URL(redirectUrl);
                if (parsed.protocol !== 'https:') {
                    request.abort();
                    finish(new Error('更新请求重定向到了非 HTTPS 地址'));
                    return;
                }
                request.followRedirect();
            } catch (error) {
                request.abort();
                finish(new Error('更新请求重定向地址无效'));
            }
        });

        request.on('response', (response) => {
            if (response.statusCode < 200 || response.statusCode >= 300) {
                request.abort();
                finish(new Error(`GitHub API 请求失败: ${response.statusCode}`));
                return;
            }
            response.on('data', (chunk) => {
                totalBytes += chunk.length;
                if (totalBytes > 2 * 1024 * 1024) {
                    request.abort();
                    finish(new Error('GitHub API 响应体过大'));
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', () => {
                try {
                    finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
                } catch (error) {
                    finish(error);
                }
            });
            response.on('error', finish);
        });

        request.on('error', finish);
        timer = setTimeout(() => {
            request.abort();
            finish(new Error('检查更新超时，请检查网络连接'));
        }, 15000);
        request.end();
    });
}

function buildNetscapeCookieFile(cookies) {
    const lines = ['# Netscape HTTP Cookie File', '# Generated by YT下载器 Browser Extension', ''];

    cookies.forEach((cookie) => {
        if (!cookie || !cookie.domain || !cookie.name) return;

        let domain = String(cookie.domain).trim();
        const hostOnly = Boolean(cookie.hostOnly);
        if (hostOnly) {
            domain = domain.replace(/^\./, '');
        } else if (!domain.startsWith('.')) {
            domain = `.${domain}`;
        }

        const includeSubdomains = hostOnly ? 'FALSE' : 'TRUE';
        const cookiePath = cookie.path || '/';
        const secure = cookie.secure ? 'TRUE' : 'FALSE';
        const expires = cookie.session || !cookie.expirationDate ? 0 : Math.floor(cookie.expirationDate);
        const name = String(cookie.name);
        const value = String(cookie.value || '');

        lines.push(`${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expires}\t${name}\t${value}`);
    });

    return lines.join('\n');
}

function normalizeSyncedCookies(cookies) {
    return normalizeAggregatedCookies(cookies);
}

function readRequestBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > 5 * 1024 * 1024) {
                reject(new Error('请求体过大'));
                req.destroy();
            }
        });
        req.on('end', () => {
            if (!body) {
                resolve({});
                return;
            }

            try {
                resolve(JSON.parse(body));
            } catch (error) {
                reject(error);
            }
        });
        req.on('error', reject);
    });
}

function isAllowedCookieSyncOrigin(origin) {
    return !origin || /^chrome-extension:\/\/[a-p]{32}$/i.test(origin);
}

function cookieSyncTokensMatch(providedToken, expectedToken) {
    const provided = Buffer.from(String(providedToken || '').trim().toUpperCase());
    const expected = Buffer.from(String(expectedToken || '').trim().toUpperCase());
    return provided.length === expected.length
        && provided.length > 0
        && crypto.timingSafeEqual(provided, expected);
}

function getPublicCookieSyncStatus() {
    return {
        running: Boolean(cookieSyncServer),
        port: cookieSyncServerPort || config.cookie_sync_port || COOKIE_SYNC_PORT,
        paired: Boolean(config.cookie_sync_paired_at)
    };
}

function writeJson(req, res, statusCode, payload) {
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
    };
    const origin = req.headers.origin || '';
    if (origin && isAllowedCookieSyncOrigin(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers.Vary = 'Origin';
    }
    res.writeHead(statusCode, headers);
    res.end(JSON.stringify(payload));
}

function createCookieSyncServer() {
    return http.createServer(async (req, res) => {
        if (!req.url) {
            writeJson(req, res, 400, { success: false, message: '无效请求' });
            return;
        }

        if (!isAllowedCookieSyncOrigin(req.headers.origin || '')) {
            writeJson(req, res, 403, { success: false, message: '不允许的请求来源' });
            return;
        }

        if (req.method === 'OPTIONS') {
            writeJson(req, res, 204, {});
            return;
        }

        const urlObj = new URL(req.url, `http://127.0.0.1:${config.cookie_sync_port || COOKIE_SYNC_PORT}`);

        if (req.method === 'GET' && urlObj.pathname === '/api/cookie-sync/status') {
            writeJson(req, res, 200, { success: true, ...getPublicCookieSyncStatus() });
            return;
        }

        if (req.method !== 'POST') {
            writeJson(req, res, 405, { success: false, message: '方法不支持' });
            return;
        }

        try {
            const payload = await readRequestBody(req);
            const expectedToken = config.cookie_sync_token;

            if (!cookieSyncTokensMatch(payload.token, expectedToken)) {
                writeJson(req, res, 401, { success: false, message: '配对码错误' });
                return;
            }

            if (urlObj.pathname === '/api/cookie-sync/pair') {
                const pairedAt = new Date().toISOString();
                const sourceId = resolveSourceId(payload);
                const browserName = payload.browserName || '浏览器插件';
                cookieSourcesStore = upsertPairedSource(cookieSourcesStore, {
                    sourceId,
                    browserName,
                    pairedAt
                });
                saveCookieSourcesStore(cookieSourcesStore);

                const summary = aggregateStoreCookies(cookieSourcesStore);
                config.cookie_sync_browser = summary.browserSummary || browserName;
                config.cookie_sync_paired_at = config.cookie_sync_paired_at || pairedAt;
                config.cookie_sync_last_mode = 'local-api';
                saveConfig(config);
                log('INFO', `[Cookie Sync] 浏览器插件已配对: ${browserName} (当前已连接 ${summary.browserCount} 个浏览器)`);
                sendCookieSyncUpdate();
                writeJson(req, res, 200, {
                    success: true,
                    message: '配对成功',
                    sites: COOKIE_SYNC_SITES,
                    filePath: PLUGIN_COOKIE_FILE,
                    port: cookieSyncServerPort,
                    browserCount: summary.browserCount,
                    sourceActive: config.cookie_source === 'plugin-sync'
                });
                return;
            }

            if (urlObj.pathname === '/api/cookie-sync/sync') {
                const result = saveSyncedCookies(payload.cookies, 'local-api', {
                    clientId: payload.clientId,
                    browserName: payload.browserName
                });
                writeJson(req, res, 200, {
                    success: true,
                    message: '同步成功',
                    cookieCount: result.cookieCount,
                    browserCount: result.browserCount,
                    browserSummary: result.browserSummary,
                    outputPath: result.outputPath,
                    port: cookieSyncServerPort,
                    mode: result.mode,
                    sourceActive: result.sourceActive
                });
                return;
            }

            writeJson(req, res, 404, { success: false, message: '接口不存在' });
        } catch (error) {
            log('ERROR', `[Cookie Sync] 请求处理失败: ${error.message}`);
            writeJson(req, res, 500, { success: false, message: error.message });
        }
    });
}

function startCookieSyncServer() {
    if (cookieSyncServer) return;

    const tryListen = (index = 0) => {
        const port = COOKIE_SYNC_PORT_CANDIDATES[index];
        if (!port) {
            log('ERROR', `[Cookie Sync] 所有候选端口均不可用: ${COOKIE_SYNC_PORT_CANDIDATES.join(', ')}`);
            return;
        }

        const server = createCookieSyncServer();

        server.once('error', (error) => {
            if (error && error.code === 'EADDRINUSE') {
                log('WARN', `[Cookie Sync] 端口 ${port} 已被占用，尝试下一个端口`);
                tryListen(index + 1);
                return;
            }

            log('ERROR', `[Cookie Sync] 本地同步服务异常: ${error.message}`);
        });

        server.listen(port, '127.0.0.1', () => {
            cookieSyncServer = server;
            cookieSyncServerPort = port;
            config.cookie_sync_port = port;
            saveConfig(config);
            log('INFO', `[Cookie Sync] 本地同步服务已启动: http://127.0.0.1:${port}`);
            if (port !== COOKIE_SYNC_PORT) {
                log('INFO', `[Cookie Sync] 当前使用备用端口 ${port}`);
            }
            sendCookieSyncUpdate();
        });

        server.on('error', (error) => {
            log('ERROR', `[Cookie Sync] 本地同步服务异常: ${error.message}`);
        });
    };

    tryListen(0);
}

// ==================== 日志系统 ====================
function log(type, message) {
    const time = new Date().toLocaleTimeString();
    const logEntry = `[${time}] [${type}] ${message}`;
    console.log(logEntry);
    systemLogs.unshift({ time, type, message });
    if (systemLogs.length > 200) systemLogs.pop(); // 保留最近200条

    // 实时推送到前端
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('log-update', { time, type, message });
    }
}

// ==================== 配置管理 ====================
function loadConfig() {
    const defaults = {
        output_dir: path.join(require('os').homedir(), 'Downloads'),
        cookies_file: '',
        cookie_source: 'file',
        cookie_browser: '',
        cookie_sync_token: generatePairToken(),
        cookie_sync_port: COOKIE_SYNC_PORT,
        cookie_sync_browser: '',
        cookie_sync_last_sync: '',
        cookie_sync_last_count: 0,
        cookie_sync_paired_at: '',
        cookie_sync_last_mode: '',
        transcode_mode: 'auto',
        multi_thread_download: true,
        download_threads: 16,
        use_default_download_dir: true,
        last_selected_download_dir: '',
        clipboard_monitor: true
    };

    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const mergedConfig = {
                ...defaults,
                ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'))
            };

            if (['browser', 'login-browser', 'youtube-login'].includes(mergedConfig.cookie_source)) {
                mergedConfig.cookie_source = 'file';
                mergedConfig.cookie_browser = '';
            }

            return mergedConfig;
        }
    } catch (e) {
        log('ERROR', '加载配置失败: ' + e.message);
    }
    return defaults;
}

function saveConfig(cfg) {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf-8');
        return true;
    } catch (e) {
        log('ERROR', '保存配置失败: ' + e.message);
        return false;
    }
}

function loadTasks() {
    try {
        if (fs.existsSync(TASKS_FILE)) {
            return JSON.parse(fs.readFileSync(TASKS_FILE, 'utf-8'));
        }
    } catch (e) {
        log('ERROR', '加载任务失败: ' + e.message);
    }
    return [];
}

function saveTasks(tasks) {
    try {
        fs.writeFileSync(TASKS_FILE, JSON.stringify(tasks, null, 2), 'utf-8');
    } catch (e) {
        log('ERROR', '保存任务失败: ' + e.message);
    }
}

function isPathInside(rootPath, candidatePath) {
    const relativePath = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
    return relativePath !== ''
        && !relativePath.startsWith(`..${path.sep}`)
        && relativePath !== '..'
        && !path.isAbsolute(relativePath);
}

function getTrackedOutputRecords(task) {
    const records = [];
    const appendRecords = (item, fallbackOutputDir = '') => {
        if (!item) return;
        const outputDir = item.output_dir || fallbackOutputDir;
        const outputFiles = Array.isArray(item.output_files) ? item.output_files : [];
        outputFiles.forEach((filePath) => {
            if (outputDir && filePath) {
                records.push({ outputDir, filePath });
            }
        });
    };

    appendRecords(task);
    (Array.isArray(task?.entries) ? task.entries : []).forEach((entry) => {
        appendRecords(entry, task.output_dir || '');
    });
    return records;
}

function deleteTrackedOutputFiles(task) {
    const result = { deletedFiles: 0, missingFiles: 0, skippedFiles: 0 };
    const records = getTrackedOutputRecords(task);
    const seen = new Set();

    records.forEach(({ outputDir, filePath }) => {
        const resolvedOutputDir = path.resolve(outputDir);
        const resolvedFilePath = path.resolve(filePath);
        const pathKey = resolvedFilePath.toLowerCase();

        if (seen.has(pathKey)) return;
        seen.add(pathKey);

        if (!isPathInside(resolvedOutputDir, resolvedFilePath)) {
            result.skippedFiles += 1;
            log('WARN', `[Delete] 跳过下载目录外的文件: ${resolvedFilePath}`);
            return;
        }

        if (!fs.existsSync(resolvedFilePath)) {
            result.missingFiles += 1;
            return;
        }

        try {
            const stat = fs.lstatSync(resolvedFilePath);
            if (!stat.isFile() && !stat.isSymbolicLink()) {
                result.skippedFiles += 1;
                log('WARN', `[Delete] 跳过非文件路径: ${resolvedFilePath}`);
                return;
            }

            fs.unlinkSync(resolvedFilePath);
            result.deletedFiles += 1;
            log('INFO', `[Delete] 已删除文件: ${resolvedFilePath}`);
        } catch (error) {
            result.skippedFiles += 1;
            log('WARN', `[Delete] 删除文件失败: ${resolvedFilePath} - ${error.message}`);
        }
    });

    if (records.length === 0) {
        result.skippedFiles += 1;
        log('WARN', `[Delete] 任务 ${task?.task_id || 'unknown'} 没有精确文件路径，仅删除记录`);
    }

    return result;
}

// ==================== 剪贴板自动监控 ====================
let lastClipboardRaw = '';
const dismissedClipboardKeys = new Set();
let clipboardPollTimer = null;

function rememberClipboardKeyAsHandled(rawUrl) {
    const key = normalizeClipboardKey(rawUrl);
    if (!key) return;
    dismissedClipboardKeys.add(key);
    try {
        const current = clipboard.readText() || '';
        const currentDetected = detectSupportedClipboardMedia(current);
        if (currentDetected && currentDetected.normalizedKey === key) {
            lastClipboardRaw = current;
        }
    } catch {
        // 忽略读取剪贴板异常
    }
}

function checkClipboardForDownload() {
    if (config.clipboard_monitor === false) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;

    let rawText = '';
    try {
        rawText = clipboard.readText() || '';
    } catch {
        return;
    }

    if (!rawText || rawText === lastClipboardRaw) return;
    lastClipboardRaw = rawText;

    const detected = detectSupportedClipboardMedia(rawText);
    if (!detected) return;
    if (dismissedClipboardKeys.has(detected.normalizedKey)) return;

    const alreadyActive = Object.values(activeTasks).some((task) => {
        if (!['parsing', 'waiting', 'downloading', 'processing'].includes(task.status)) return false;
        return normalizeClipboardKey(task.url) === detected.normalizedKey;
    });
    if (alreadyActive) return;

    mainWindow.webContents.send('clipboard-link-detected', detected);
}

// ==================== 窗口创建 ====================
function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        minWidth: 1000,
        minHeight: 700,
        show: false,
        title: 'YT下载器',
        backgroundColor: '#F5F7FA',
        autoHideMenuBar: true, // 隐藏菜单栏
        icon: APP_ICON,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        }
    });

    let windowShown = false;
    const showWindow = () => {
        if (windowShown || !mainWindow || mainWindow.isDestroyed()) return;
        windowShown = true;
        mainWindow.show();
    };
    mainWindow.once('ready-to-show', showWindow);
    setTimeout(showWindow, 1500);

    mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

    // 记录启动时已有剪贴板内容作为基线，避免启动立刻对旧内容弹窗
    try {
        lastClipboardRaw = clipboard.readText() || '';
    } catch {
        lastClipboardRaw = '';
    }

    mainWindow.on('focus', checkClipboardForDownload);
    mainWindow.on('show', checkClipboardForDownload);
    if (clipboardPollTimer) clearInterval(clipboardPollTimer);
    clipboardPollTimer = setInterval(() => {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) {
            checkClipboardForDownload();
        }
    }, 1000);
    mainWindow.on('closed', () => {
        if (clipboardPollTimer) {
            clearInterval(clipboardPollTimer);
            clipboardPollTimer = null;
        }
    });

    // 开发模式下打开 DevTools
    if (!app.isPackaged) {
        // mainWindow.webContents.openDevTools(); // 用户请求关闭调试窗口
    }
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            if (!mainWindow.isVisible()) mainWindow.show();
            mainWindow.focus();
        }
    });

    // 统一的启动逻辑
    app.whenReady().then(() => {
        log('INFO', '应用启动');
        log('INFO', `APP_DIR: ${APP_DIR}`);
        log('INFO', `DATA_DIR: ${DATA_DIR}`);
        log('INFO', `YTDLP_EXE: ${getYtdlpExePath()}`);
        syncCookieFilePreference();

        // 检查版本
        checkYtdlpVersion();
        checkFFmpeg();
        checkAria2();
        checkNode();
        startCookieSyncServer();

        // 创建窗口
        createWindow();

        setTimeout(() => {
            warmUpCompletedThumbnails().catch((error) => {
                log('WARN', `[Thumbnail] 后台缓存历史缩略图失败: ${error.message}`);
            });
        }, 1500);

        // 修复 B站与小红书缩略图 referer 问题 - 拦截所有请求
        session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
            const url = details.url.toLowerCase();
            if (url.includes('hdslb.com') || url.includes('bilibili.com') || url.includes('bilivideo.com') || url.includes('biliimg.com')) {
                details.requestHeaders['Referer'] = 'https://www.bilibili.com/';
                details.requestHeaders['Origin'] = 'https://www.bilibili.com';
            } else if (url.includes('xhscdn.com') || url.includes('xiaohongshu.com')) {
                details.requestHeaders['Referer'] = XHS_REFERER;
                details.requestHeaders['Origin'] = XHS_ORIGIN;
            }
            callback({ requestHeaders: details.requestHeaders });
        });

        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                createWindow();
            }
        });
    });
}

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('before-quit', () => {
    if (cookieSyncServer) {
        cookieSyncServer.close();
        cookieSyncServer = null;
        cookieSyncServerPort = 0;
    }
});

function checkYtdlpVersion() {
    return new Promise((resolve) => {
        execFile(getYtdlpExePath(), ['--version'], { env: getChildProcessEnv() }, (error, stdout) => {
            if (error) {
                ytdlpVersion = '未检测到';
                log('ERROR', `yt-dlp 版本检测失败: ${error.message}`);
            } else {
                ytdlpVersion = stdout.trim();
                log('INFO', `检测到 yt-dlp 版本: ${ytdlpVersion}`);
            }
            resolve(ytdlpVersion);
        });
    });
}

function checkFFmpeg() {
    // 首先检查 RESOURCES_DIR 下的 ffmpeg.exe
    const ffmpegExe = path.join(RESOURCES_DIR, 'ffmpeg.exe');
    if (fs.existsSync(ffmpegExe)) {
        require('child_process').execFile(ffmpegExe, ['-version'], (error, stdout) => {
            if (error) {
                log('ERROR', `内置 FFmpeg 执行失败: ${error.message}`);
            } else {
                const match = stdout.match(/ffmpeg version (\S+)/);
                log('INFO', `FFmpeg 检测正常: ${match ? match[1] : '未知版本'}`);
            }
        });
        return;
    }

    // 回退到系统 PATH
    require('child_process').exec('ffmpeg -version', (error, stdout) => {
        if (error) {
            log('ERROR', '未检测到 FFmpeg! 高画质视频(4K/8K)可能无法解析或下载。请确保 ffmpeg 在环境变量中。');
            log('ERROR', `System PATH: ${process.env.PATH}`);
        } else {
            const match = stdout.match(/ffmpeg version (\S+)/);
            log('INFO', `FFmpeg 检测正常: ${match ? match[1] : '未知版本'}`);
        }
    });
}

function checkAria2() {
    if (!fs.existsSync(BUNDLED_ARIA2_EXE)) {
        log('WARN', '未检测到内置 aria2c.exe，将使用单线程模式下载');
        return;
    }

    execFile(BUNDLED_ARIA2_EXE, ['--version'], { windowsHide: true }, (error, stdout) => {
        if (error) {
            log('WARN', `aria2c 检测失败: ${error.message}`);
        } else {
            const match = stdout.match(/aria2 version (\S+)/i);
            log('INFO', `aria2c 多线程引擎就绪: ${match ? match[1] : '已安装'}`);
        }
    });
}

function checkNode() {
    const runtime = getPreferredJsRuntime();
    if (runtime) {
        const runtimeHint = runtime === 'node' && fs.existsSync(BUNDLED_NODE_EXE)
            ? ` (内置: ${BUNDLED_NODE_EXE})`
            : '';
        log('INFO', `JavaScript Runtime 检测正常: ${runtime}${runtimeHint}`);
    } else {
        log('INFO', '未检测到可用的 JavaScript Runtime（YouTube 解析可能受限）');
    }
}

// ==================== IPC 处理 ====================

// 获取日志
ipcMain.handle('get-logs', () => systemLogs);

// 获取 yt-dlp 版本
ipcMain.handle('get-ytdlp-version', () => ytdlpVersion);
ipcMain.handle('get-app-version', () => packageJson.version);

ipcMain.handle('check-app-update', async () => {
    try {
        const release = await fetchJson(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`);
        const latestVersion = normalizeVersion(release.tag_name || release.name || '');
        const currentVersion = normalizeVersion(packageJson.version);
        const installerAsset = Array.isArray(release.assets)
            ? release.assets.find(asset => /setup[.\s_-]*.*\.exe$/i.test(asset.name || ''))
            : null;

        if (!latestVersion) {
            return { success: false, message: '无法识别远程版本号' };
        }

        return {
            success: true,
            currentVersion,
            latestVersion,
            hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
            releaseUrl: release.html_url,
            downloadUrl: installerAsset ? installerAsset.browser_download_url : release.html_url,
            publishedAt: release.published_at || '',
            notes: release.body || ''
        };
    } catch (error) {
        log('ERROR', `[Update] 检查应用更新失败: ${error.message}`);
        return { success: false, message: error.message };
    }
});

// 更新 yt-dlp
ipcMain.handle('update-core', async () => {
    return new Promise((resolve) => {
        log('INFO', '正在手动更新 yt-dlp components...');
        require('child_process').execFile(getYtdlpExePath(), ['-U'], { env: getChildProcessEnv() }, (error, stdout, stderr) => {
            if (error) {
                log('ERROR', `更新失败: ${error.message}`);
                resolve({ success: false, message: error.message });
            } else {
                log('INFO', `更新输出: ${stdout}`);
                // 检测是否已是最新版本
                const isUpToDate = stdout.toLowerCase().includes('is up to date') ||
                    stdout.includes('已是最新') ||
                    stdout.includes('up-to-date');

                checkYtdlpVersion().then((version) => {
                    resolve({
                        success: true,
                        output: stdout,
                        isUpToDate: isUpToDate,
                        version
                    });
                });
            }
        });
    });
});

// 获取配置
ipcMain.handle('get-config', () => config);

// 设置下载目录
ipcMain.handle('set-output-dir', (event, dir) => {
    if (fs.existsSync(dir)) {
        config.output_dir = dir;
        saveConfig(config);
        return { success: true };
    }
    return { success: false, error: '无效的目录' };
});

ipcMain.handle('set-transcode-mode', (event, mode) => {
    if (!['auto', 'cpu', 'off'].includes(mode)) return { success: false };
    if (!saveConfig({ ...config, transcode_mode: mode })) return { success: false };
    config.transcode_mode = mode;
    return { success: true };
});

// 设置多线程下载开关与线程数
ipcMain.handle('set-multi-thread-download', (event, enabled, threads) => {
    const isEnabled = Boolean(enabled);
    const parsedThreads = Number.parseInt(threads, 10);
    config.multi_thread_download = isEnabled;
    if ([8, 16].includes(parsedThreads)) {
        config.download_threads = parsedThreads;
    }
    saveConfig(config);
    log('INFO', isEnabled
        ? `[Download] 已开启 aria2c 多线程加速（${config.download_threads || 16} 线程）`
        : '[Download] 已关闭多线程加速，回退原生下载');
    return { success: true, config };
});

// 设置是否使用默认下载目录
ipcMain.handle('set-use-default-download-dir', (event, enabled) => {
    config.use_default_download_dir = Boolean(enabled);
    saveConfig(config);
    log('INFO', config.use_default_download_dir
        ? `[Download] 已启用默认下载目录: ${config.output_dir}`
        : '[Download] 已关闭默认下载目录，每次下载将弹窗选择保存位置');
    return { success: true, config };
});

async function resolveDownloadOutputDir() {
    if (config.use_default_download_dir !== false) {
        return { success: true, outputDir: path.resolve(config.output_dir) };
    }

    const lastDir = String(config.last_selected_download_dir || '').trim();
    const defaultPath = (lastDir && fs.existsSync(lastDir)) ? lastDir : config.output_dir;
    const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择本次下载保存位置',
        properties: ['openDirectory'],
        defaultPath
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { success: false, cancelled: true };
    }

    const chosenDir = path.resolve(result.filePaths[0]);
    config.last_selected_download_dir = chosenDir;
    saveConfig(config);
    log('INFO', `[Download] 本次下载目录: ${chosenDir}`);
    return { success: true, outputDir: chosenDir };
}

// 选择目录
ipcMain.handle('choose-directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'],
        defaultPath: config.output_dir
    });
    if (!result.canceled && result.filePaths.length > 0) {
        const dir = result.filePaths[0];
        config.output_dir = dir;
        saveConfig(config);
        return { success: true, path: dir };
    }
    return { success: false, cancelled: true };
});

// 打开文件夹
ipcMain.handle('open-folder', () => {
    shell.openPath(config.output_dir);
    return { success: true };
});

ipcMain.handle('open-output-file-folder', async (event, taskId, filePath) => {
    const task = activeTasks[taskId] || completedTasks.find((item) => item.task_id === taskId);
    const trimmedFilePath = String(filePath || '').trim();
    if (!trimmedFilePath && task && task.output_dir) {
        const dirPath = path.resolve(String(task.output_dir));
        if (!fs.existsSync(dirPath)) {
            return { success: false, message: '保存目录不存在' };
        }
        const message = await shell.openPath(dirPath);
        return message ? { success: false, message } : { success: true };
    }
    const resolvedFilePath = path.resolve(trimmedFilePath);
    const record = getTrackedOutputRecords(task).find((item) => {
        return path.resolve(item.filePath).toLowerCase() === resolvedFilePath.toLowerCase()
            && isPathInside(item.outputDir, resolvedFilePath);
    });

    if (!record) {
        return { success: false, message: '文件不属于当前任务的已记录输出' };
    }

    if (fs.existsSync(resolvedFilePath)) {
        shell.showItemInFolder(resolvedFilePath);
        return { success: true };
    }

    const message = await shell.openPath(path.dirname(resolvedFilePath));
    return message ? { success: false, message } : { success: true };
});

ipcMain.handle('get-cookie-sync-status', () => getCookieSyncStatus());

ipcMain.handle('open-extension-folder', async () => {
    ensureExtensionFiles();
    const targetPath = fs.existsSync(EXTENSION_DIR) ? EXTENSION_DIR : APP_DIR;
    const result = await shell.openPath(targetPath);
    if (result) {
        return { success: false, message: result };
    }
    return { success: true, path: targetPath };
});

ipcMain.handle('reset-cookie-sync-token', () => {
    cookieSourcesStore = createEmptyStore();
    saveCookieSourcesStore(cookieSourcesStore);
    if (fs.existsSync(PLUGIN_COOKIE_FILE)) {
        try {
            fs.rmSync(PLUGIN_COOKIE_FILE, { force: true });
        } catch (error) {
            log('WARN', `[Cookie Sync] 清理聚合 Cookie 文件失败: ${error.message}`);
        }
    }
    config.cookie_sync_token = generatePairToken();
    config.cookie_sync_paired_at = '';
    config.cookie_sync_browser = '';
    config.cookie_sync_last_sync = '';
    config.cookie_sync_last_count = 0;
    config.cookie_sync_last_mode = '';
    saveConfig(config);
    log('INFO', '[Cookie Sync] 已重新生成配对码并清空多浏览器同步缓存');
    sendCookieSyncUpdate();
    return getCookieSyncStatus();
});

ipcMain.handle('activate-plugin-cookie-source', () => {
    const result = activatePluginCookieSource();
    log('INFO', '[Cookie Sync] 已切换为浏览器插件同步来源');
    return result;
});

// 获取任务列表
// 获取任务列表
ipcMain.handle('get-tasks', () => Object.values(activeTasks).map(createTaskSnapshot));
ipcMain.handle('get-completed-tasks', () => completedTasks.map(enrichTaskWithThumbnailCache));

// 清空已完成任务（支持同时删除文件）
ipcMain.handle('clear-completed-tasks', (event, deleteFiles = false) => {
    const deleteResult = { deletedFiles: 0, missingFiles: 0, skippedFiles: 0 };

    if (deleteFiles) {
        completedTasks.forEach((task) => {
            const taskResult = deleteTrackedOutputFiles(task);
            deleteResult.deletedFiles += taskResult.deletedFiles;
            deleteResult.missingFiles += taskResult.missingFiles;
            deleteResult.skippedFiles += taskResult.skippedFiles;
        });
    }

    completedTasks = [];
    saveTasks([]);
    pruneThumbnailCacheForAllTasks();
    return { success: true, ...deleteResult };
});

// 删除单个已完成任务（支持同时删除文件）
ipcMain.handle('delete-completed-task', (event, taskId, deleteFiles = false) => {
    const task = completedTasks.find(t => t.task_id === taskId);
    let deleteResult = { deletedFiles: 0, missingFiles: 0, skippedFiles: 0 };

    if (deleteFiles && task) {
        deleteResult = deleteTrackedOutputFiles(task);
    }

    completedTasks = completedTasks.filter(t => t.task_id !== taskId);
    saveTasks(completedTasks);
    pruneThumbnailCacheForAllTasks();
    return { success: true, ...deleteResult };
});

// 打开外部链接
ipcMain.handle('open-external', async (event, url) => {
    try {
        const parsedUrl = new URL(String(url || ''));
        if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
            return { success: false, message: '仅允许打开 HTTP/HTTPS 链接' };
        }
        await shell.openExternal(parsedUrl.toString());
        return { success: true };
    } catch (error) {
        return { success: false, message: '无效的外部链接' };
    }
});

// 从剪贴板粘贴
ipcMain.handle('paste-from-clipboard', () => {
    return { success: true, text: clipboard.readText() };
});

// 设置剪贴板自动监控开关
ipcMain.handle('set-clipboard-monitor', (event, enabled) => {
    config.clipboard_monitor = Boolean(enabled);
    saveConfig(config);
    if (config.clipboard_monitor) {
        try {
            lastClipboardRaw = clipboard.readText() || '';
        } catch {
            lastClipboardRaw = '';
        }
    }
    log('INFO', config.clipboard_monitor ? '[Clipboard] 已开启剪贴板自动监控' : '[Clipboard] 已关闭剪贴板自动监控');
    return { success: true, config };
});

// 忽略当前剪贴板检测到的链接
ipcMain.handle('dismiss-clipboard-url', (event, url) => {
    rememberClipboardKeyAsHandled(url);
    return { success: true };
});

// 选择 Cookie 文件
ipcMain.handle('choose-cookie-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [
            { name: 'Cookie 文件', extensions: ['txt'] }
        ]
    });
    if (!result.canceled && result.filePaths.length > 0) {
        const file = result.filePaths[0];
        config.cookies_file = file;
        config.cookie_source = 'file'; // Set source to file
        config.cookie_browser = '';
        saveConfig(config);
        console.log('[Cookie] 已设置 Cookie 文件:', file);
        return { success: true, message: 'Cookie 文件已设置', path: file };
    }
    return { success: false, cancelled: true };
});

// 设置 Cookie 浏览器 (废弃，保留兼容)
ipcMain.handle('set-cookie-browser', () => {
    return { success: false, message: '已移除本机浏览器直读，请改用浏览器插件同步' };
});

// 切换回本地文件（不重新上传）
ipcMain.handle('set-cookie-source-file', () => {
    config.cookie_source = 'file';
    config.cookie_browser = '';
    saveConfig(config);
    log('INFO', '[Cookie] 已切换回本地文件');
    return { success: true };
});

const TRACKING_QUERY_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'ref', 'tracking_source'];

function normalizeDownloadInputUrl(rawUrl, requireHttpProtocol = false) {
    const extracted = extractUrlFromInput(rawUrl);
    const urlObj = new URL(extracted);
    if (requireHttpProtocol && !['http:', 'https:'].includes(urlObj.protocol)) {
        const protocolErr = new Error('仅支持 HTTP/HTTPS 视频链接');
        protocolErr.isProtocolError = true;
        throw protocolErr;
    }
    urlObj.hostname = urlObj.hostname.toLowerCase();
    // 仅当实际包含追踪参数时才修改 searchParams，避免重编码 xsec_token 末尾 '=' 等原始参数
    if (TRACKING_QUERY_PARAMS.some((p) => urlObj.searchParams.has(p))) {
        TRACKING_QUERY_PARAMS.forEach((p) => urlObj.searchParams.delete(p));
    }
    return urlObj.toString().replace(/\/$/, '');
}

// 开始下载 (解析)
ipcMain.handle('start-download', async (event, url) => {
    if (!url || !url.trim()) {
        return { success: false, error: '请输入有效的 URL' };
    }

    // 支持直接粘贴分享文案，提取其中包含的 HTTP/HTTPS 链接并规范化
    let trimmedUrl;
    try {
        trimmedUrl = normalizeDownloadInputUrl(url, true);
    } catch (e) {
        return { success: false, error: e.isProtocolError ? e.message : '请输入有效的视频链接' };
    }

    log('INFO', `[start-download] 检查 URL: ${trimmedUrl}`);
    log('INFO', `[start-download] 当前活跃任务数: ${Object.keys(activeTasks).length}`);

    // 防重复：检查是否有相同 URL 的任务正在进行中
    const existingTask = Object.values(activeTasks).find(t => {
        let existingUrl = extractUrlFromInput(t.url);
        try {
            existingUrl = normalizeDownloadInputUrl(t.url, false);
        } catch (e) { }

        return existingUrl === trimmedUrl && ['parsing', 'waiting', 'downloading', 'processing'].includes(t.status);
    });

    if (existingTask) {
        log('WARN', `[start-download] URL 已存在进行中的任务: ${existingTask.task_id} (状态: ${existingTask.status})`);
        return { success: false, error: '该视频已在任务列表中' };
    }

    const taskId = Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
    const task = {
        task_id: taskId,
        url: trimmedUrl,
        title: '正在解析...',
        thumbnail: '',
        status: 'parsing',
        progress: 0,
        speed: '',
        eta: '',
        formats: [],
        error_message: '',
        cookie_source: config.cookie_source,
        cookie_browser: config.cookie_browser || '',
        _skipCookies: false,
        _parseRequestId: 0,
        _parseStartedAt: 0
    };

    rememberClipboardKeyAsHandled(trimmedUrl);
    activeTasks[taskId] = task;
    sendTaskUpdate(task);

    // 异步解析
    parseFormats(task);

    return { success: true, task_id: taskId };
});

// 选择格式并下载
ipcMain.handle('select-format-and-download', async (event, taskId, formatId) => {
    const task = activeTasks[taskId];
    if (!task) {
        return { success: false, error: '任务不存在' };
    }
    if (task.status !== 'waiting') {
        return { success: false, error: '当前任务状态不可开始下载' };
    }
    if (task._choosingOutputDir) {
        return { success: false, cancelled: true };
    }

    task._choosingOutputDir = true;
    let dirResult;
    try {
        dirResult = await resolveDownloadOutputDir();
    } finally {
        task._choosingOutputDir = false;
    }

    if (!dirResult.success) {
        return { success: false, cancelled: Boolean(dirResult.cancelled), error: dirResult.error || '' };
    }

    const latestTask = activeTasks[taskId];
    if (!latestTask || latestTask.status !== 'waiting') {
        return { success: false, error: '任务状态已变更' };
    }

    latestTask._selectedOutputDir = dirResult.outputDir;
    latestTask.output_dir = dirResult.outputDir;
    latestTask.format_id = formatId;
    latestTask._transcodeMode = config.transcode_mode;
    latestTask.status = 'downloading';
    sendTaskUpdate(latestTask);

    downloadVideo(latestTask);

    return { success: true };
});

// 取消任务
ipcMain.handle('cancel-task', async (event, taskId) => {
    const task = activeTasks[taskId];
    if (task) {
        if (!task._process && ['waiting', 'failed'].includes(task.status)) {
            delete activeTasks[taskId];
            log('INFO', `[Cancel] 已移除任务 ${taskId}`);
            return { success: true, removed: true };
        }

        task._cancelRequested = true;
        task.status = 'cancelled';
        const pid = task._process?.pid;
        task._cancelledProcessPid = pid || 0;
        task._parseRequestId = (task._parseRequestId || 0) + 1;
        log('INFO', `[Cancel] 请求取消任务 ${taskId}, pid=${pid || 'unknown'}`);
        let terminationResult = { success: true, message: '' };
        if (task._process) {
            terminationResult = terminateProcessTree(task._process, 'Cancel');
        }
        if (task._request) {
            task._request.abort();
        }
        if (task._downloadStream) {
            task._downloadStream.destroy();
        }
        if (task._behanceAuthWindow && !task._behanceAuthWindow.isDestroyed()) {
            try { task._behanceAuthWindow.close(); } catch { }
            task._behanceAuthWindow = null;
        }

        sendTaskUpdate(task);

        await delay(1200);
        if (!terminationResult.success || isPidRunning(pid)) {
            task.status = 'failed';
            task.error_message = `取消失败：${terminationResult.message || '后台进程仍在运行'}`;
            task._cancelRequested = false;
            log('ERROR', `[Cancel] 任务 ${taskId} 取消失败: ${task.error_message}`);
            sendTaskUpdate(task);
            return { success: false, error: task.error_message };
        }

        if (!task.formats || task.formats.length === 0) {
            delete activeTasks[taskId];
            log('INFO', `[Cancel] 解析任务 ${taskId} 已移除`);
            return { success: true, removed: true };
        }

        cleanupCancelledArtifacts(task);
        task._cancelRequested = false;
        task._process = null;
        task._request = null;
        task._downloadStream = null;
        task._selectedOutputDir = '';
        task.progress = 0;
        task.speed = '';
        task.eta = '';
        task.error_message = '';
        task.status = 'waiting';
        (Array.isArray(task.entries) ? task.entries : []).forEach((entry) => {
            if (entry.status === 'downloading') {
                entry.status = 'waiting';
                entry.progress = 0;
                entry.speed = '';
                entry.eta = '';
            }
        });
        log('INFO', `[Cancel] 任务 ${taskId} 已成功取消`);
        sendTaskUpdate(task);
        return { success: true, status: 'waiting' };
    }
    return { success: false, error: '任务不存在' };
});

// 重新解析任务
ipcMain.handle('retry-task', (event, taskId) => {
    const task = activeTasks[taskId];
    if (task && (task.status === 'failed' || task.status === 'parsing')) {
        if (task._process) {
            terminateProcessTree(task._process, 'Retry');
            task._process = null;
        }
        if (task._request) {
            task._request.abort();
            task._request = null;
        }
        if (task._behanceAuthWindow && !task._behanceAuthWindow.isDestroyed()) {
            try { task._behanceAuthWindow.close(); } catch { }
            task._behanceAuthWindow = null;
        }
        task._cancelRequested = false;
        task._skipCookies = false;
        task._selectedOutputDir = '';
        task._downloadUrl = '';
        task._referer = '';
        task._renditionUrls = null;
        task.status = 'parsing';
        task.error_message = '';
        sendTaskUpdate(task);
        parseFormats(task);
        return { success: true };
    }
    return { success: false, error: '任务不存在或状态不正确' };
});

// Behance: 更新视频选择状态
ipcMain.handle('update-behance-selection', (event, taskId, entryId, selected) => {
    const task = activeTasks[taskId];
    if (task && task.entries) {
        const entry = task.entries.find(e => e.id === entryId);
        if (entry) {
            entry.selected = selected;
            sendTaskUpdate(task);
            return { success: true };
        }
    }
    return { success: false, error: '未找到视频' };
});

// Behance: 更新视频格式
ipcMain.handle('update-behance-format', (event, taskId, entryId, formatId) => {
    const task = activeTasks[taskId];
    if (task && task.entries) {
        const entry = task.entries.find(e => e.id === entryId);
        if (entry) {
            entry.format_id = formatId;
            sendTaskUpdate(task);
            return { success: true };
        }
    }
    return { success: false, error: '未找到视频' };
});

// Behance: 开始下载选中视频
ipcMain.handle('download-behance-videos', async (event, taskId) => {
    const task = activeTasks[taskId];
    if (!task || !task.entries) {
        return { success: false, error: '任务不存在' };
    }
    if (task.status !== 'waiting') {
        return { success: false, error: '当前任务状态不可开始下载' };
    }

    const selectedEntries = task.entries.filter(e => e.selected);
    if (selectedEntries.length === 0) {
        return { success: false, error: '请至少选择一个视频' };
    }
    if (task._choosingOutputDir) {
        return { success: false, cancelled: true };
    }

    task._choosingOutputDir = true;
    let dirResult;
    try {
        dirResult = await resolveDownloadOutputDir();
    } finally {
        task._choosingOutputDir = false;
    }

    if (!dirResult.success) {
        return { success: false, cancelled: Boolean(dirResult.cancelled), error: dirResult.error || '' };
    }

    const latestTask = activeTasks[taskId];
    if (!latestTask || latestTask.status !== 'waiting') {
        return { success: false, error: '任务状态已变更' };
    }
    const latestSelected = (latestTask.entries || []).filter(e => e.selected);
    if (latestSelected.length === 0) {
        return { success: false, error: '请至少选择一个视频' };
    }

    latestTask._selectedOutputDir = dirResult.outputDir;
    latestTask.output_dir = dirResult.outputDir;
    latestTask._transcodeMode = config.transcode_mode;
    latestTask.status = 'downloading';
    latestTask.currentEntryIndex = 0;
    latestTask.totalEntries = latestSelected.length;
    sendTaskUpdate(latestTask);

    if (latestTask.isXiaohongshu) {
        downloadXiaohongshuEntries(latestTask);
    } else {
        downloadBehanceVideos(latestTask);
    }
    return { success: true };
});

const inFlightThumbnailCaches = new Map();

function fetchImageBuffer(url) {
    if (!url) return Promise.resolve(null);

    return new Promise((resolve) => {
        let settled = false;
        let timeout = null;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            if (timeout) clearTimeout(timeout);
            resolve(value);
        };

        try {
            let processedUrl = String(url).trim();
            if (processedUrl.startsWith('//')) {
                processedUrl = 'https:' + processedUrl;
            } else if (processedUrl.startsWith('http://')) {
                processedUrl = processedUrl.replace('http://', 'https://');
            }

            const parsedUrl = new URL(processedUrl);
            if (!isSafeProxyImageUrl(parsedUrl)) {
                log('WARN', `图片代理: 拒绝不安全地址 ${parsedUrl.hostname}`);
                finish(null);
                return;
            }

            const request = net.request(processedUrl);
            request.setHeader('Referer', getImageReferer(processedUrl));
            request.setHeader('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
            request.on('redirect', (statusCode, method, redirectUrl) => {
                try {
                    const parsedRedirect = new URL(redirectUrl);
                    if (!isSafeProxyImageUrl(parsedRedirect)) {
                        log('WARN', `图片代理: 拒绝不安全重定向 ${parsedRedirect.hostname}`);
                        request.abort();
                        finish(null);
                        return;
                    }
                    request.setHeader('Referer', getImageReferer(redirectUrl));
                    request.followRedirect();
                } catch (error) {
                    request.abort();
                    finish(null);
                }
            });
            timeout = setTimeout(() => {
                log('WARN', `图片代理: 请求超时 ${parsedUrl.hostname}`);
                request.abort();
                finish(null);
            }, PROXY_IMAGE_TIMEOUT_MS);

            request.on('response', (response) => {
                const contentTypeHeader = response.headers['content-type'];
                const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : (contentTypeHeader || '');
                const contentLengthHeader = response.headers['content-length'];
                const contentLength = Number(Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader);

                if (response.statusCode !== 200 || !String(contentType).toLowerCase().startsWith('image/')) {
                    log('WARN', `图片代理: 响应无效 ${response.statusCode} ${parsedUrl.hostname}`);
                    request.abort();
                    finish(null);
                    return;
                }
                if (Number.isFinite(contentLength) && contentLength > MAX_PROXY_IMAGE_BYTES) {
                    log('WARN', `图片代理: 图片超过大小限制 ${contentLength} 字节`);
                    request.abort();
                    finish(null);
                    return;
                }

                const chunks = [];
                let totalBytes = 0;
                response.on('data', (chunk) => {
                    if (settled) return;
                    totalBytes += chunk.length;
                    if (totalBytes > MAX_PROXY_IMAGE_BYTES) {
                        log('WARN', `图片代理: 图片超过大小限制 ${totalBytes} 字节`);
                        request.abort();
                        finish(null);
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('end', () => {
                    if (settled) return;
                    const buffer = Buffer.concat(chunks);
                    if (buffer.length === 0) {
                        finish(null);
                        return;
                    }
                    finish({ buffer, contentType });
                });
            });

            request.on('error', (error) => {
                log('ERROR', `图片代理: 网络错误 - ${error.message}`);
                finish(null);
            });

            request.end();
        } catch (e) {
            log('ERROR', `图片代理: 异常 - ${e.message}`);
            finish(null);
        }
    });
}

async function ensureThumbnailCached(url) {
    if (!url) return null;
    const existing = findCachedThumbnail(THUMBNAILS_DIR, url);
    if (existing) return existing;

    if (inFlightThumbnailCaches.has(url)) {
        return inFlightThumbnailCaches.get(url);
    }

    const promise = (async () => {
        try {
            const downloaded = await fetchImageBuffer(url);
            if (!downloaded) return null;
            return saveThumbnailBuffer(THUMBNAILS_DIR, url, downloaded.buffer, downloaded.contentType);
        } catch {
            return null;
        } finally {
            inFlightThumbnailCaches.delete(url);
        }
    })();

    inFlightThumbnailCaches.set(url, promise);
    return promise;
}

function enrichTaskWithThumbnailCache(task) {
    if (!task || typeof task !== 'object') return task;
    const enriched = { ...task };
    if (enriched.thumbnail) {
        const cached = findCachedThumbnail(THUMBNAILS_DIR, enriched.thumbnail);
        if (cached) {
            enriched.thumbnail_local = cached.fileUrl;
        }
    }
    if (Array.isArray(enriched.entries)) {
        enriched.entries = enriched.entries.map((entry) => {
            if (!entry || typeof entry !== 'object') return entry;
            const nextEntry = { ...entry };
            if (nextEntry.thumbnail) {
                const cached = findCachedThumbnail(THUMBNAILS_DIR, nextEntry.thumbnail);
                if (cached) {
                    nextEntry.thumbnail_local = cached.fileUrl;
                }
            }
            return nextEntry;
        });
    }
    return enriched;
}

function collectTaskThumbnailUrls(task, urls = []) {
    if (!task) return urls;
    if (task.thumbnail) urls.push(task.thumbnail);
    if (Array.isArray(task.entries)) {
        task.entries.forEach((entry) => {
            if (entry?.thumbnail) urls.push(entry.thumbnail);
        });
    }
    return urls;
}

function cacheTaskThumbnails(task) {
    const urls = [...new Set(collectTaskThumbnailUrls(task).filter(Boolean))];
    if (urls.length === 0) return Promise.resolve();
    return Promise.all(urls.map((u) => ensureThumbnailCached(u))).catch(() => {});
}

async function warmUpCompletedThumbnails() {
    const pendingUrls = [];
    const seen = new Set();
    completedTasks.forEach((task) => {
        collectTaskThumbnailUrls(task).forEach((url) => {
            if (!url || seen.has(url)) return;
            seen.add(url);
            if (!findCachedThumbnail(THUMBNAILS_DIR, url)) {
                pendingUrls.push(url);
            }
        });
    });

    if (pendingUrls.length === 0) return;
    let index = 0;
    const workers = Array.from({ length: Math.min(3, pendingUrls.length) }, async () => {
        while (index < pendingUrls.length) {
            const current = pendingUrls[index++];
            await ensureThumbnailCached(current);
        }
    });
    await Promise.all(workers);
}

function pruneThumbnailCacheForAllTasks() {
    const activeUrls = [];
    Object.values(activeTasks).forEach((task) => collectTaskThumbnailUrls(task, activeUrls));
    completedTasks.forEach((task) => collectTaskThumbnailUrls(task, activeUrls));
    const result = pruneUnusedThumbnails(THUMBNAILS_DIR, activeUrls);
    if (result.removedCount > 0) {
        log('INFO', `[Thumbnail] 已清理 ${result.removedCount} 个未引用的缩略图缓存`);
    }
}

// 图片代理下载 (优先读取本地永久缓存，其次拉取并落盘)
ipcMain.handle('download-image', async (event, url) => {
    if (!url) {
        log('WARN', '图片代理: URL 为空');
        return null;
    }

    const cachedDataUrl = readCachedThumbnailDataUrl(THUMBNAILS_DIR, url);
    if (cachedDataUrl) {
        return cachedDataUrl;
    }

    const cachedInfo = await ensureThumbnailCached(url);
    if (cachedInfo) {
        return readCachedThumbnailDataUrl(THUMBNAILS_DIR, url);
    }

    return null;
});

function isSafeProxyImageUrl(parsedUrl) {
    if (!parsedUrl || parsedUrl.protocol !== 'https:') return false;

    const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) return false;

    const ipVersion = nodeNet.isIP(hostname);
    if (ipVersion === 4) {
        const octets = hostname.split('.').map(Number);
        return !(octets[0] === 10
            || octets[0] === 127
            || octets[0] === 0
            || (octets[0] === 169 && octets[1] === 254)
            || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
            || (octets[0] === 192 && octets[1] === 168));
    }
    if (ipVersion === 6) {
        return hostname !== '::1'
            && !hostname.startsWith('fc')
            && !hostname.startsWith('fd')
            && !hostname.startsWith('fe80:');
    }

    return true;
}

function getImageReferer(imageUrl) {
    try {
        const hostname = new URL(imageUrl).hostname.toLowerCase();
        if (hostname.includes('vimeo.com') || hostname.includes('vimeocdn.com')) {
            return 'https://vimeo.com/';
        }
        if (hostname.includes('bilibili.com') || hostname.includes('hdslb.com')) {
            return 'https://www.bilibili.com/';
        }
        if (hostname.includes('ytimg.com') || hostname.includes('youtube.com') || hostname.includes('googlevideo.com')) {
            return 'https://www.youtube.com/';
        }
        if (hostname.includes('xhscdn.com') || hostname.includes('xiaohongshu.com')) {
            return XHS_REFERER;
        }
        return `https://${hostname}/`;
    } catch (error) {
        return 'https://www.bilibili.com/';
    }
}

// ==================== yt-dlp 封装 ====================

function sendTaskUpdate(task) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('task-update', createTaskSnapshot(task));
    }
}

function createTaskSnapshot(task) {
    const snapshot = { ...task };
    delete snapshot._process;
    delete snapshot._request;
    delete snapshot._downloadStream;
    delete snapshot._artlistAudioUrl;
    delete snapshot._xiaohongshuStreams;
    delete snapshot._tempFile;
    delete snapshot._selectedOutputDir;
    delete snapshot._choosingOutputDir;
    delete snapshot._outputListFile;
    delete snapshot._downloadUrl;
    delete snapshot._referer;
    delete snapshot._renditionUrls;
    delete snapshot._behanceAuthWindow;
    if (Array.isArray(snapshot.entries)) {
        snapshot.entries = snapshot.entries.map(({ _urls, _renditionUrls, ...rest }) => rest);
    }
    return enrichTaskWithThumbnailCache(snapshot);
}

function normalizeYtdlpErrorMessage(message, task) {
    const rawMessage = message || '';

    if (task?.status === 'cancelled') {
        return '已取消';
    }

    if (rawMessage.includes('Could not copy Chrome cookie database')) {
        const browserLabel = task?.cookie_browser === 'edge' || config.cookie_browser === 'edge' ? 'Edge' : 'Chrome';
        return `无法读取 ${browserLabel} 登录态，请先完全关闭 ${browserLabel} 后重试；如果仍失败，请改用 cookies.txt`;
    }

    if (rawMessage.includes('Could not copy Edge cookie database')) {
        return '无法读取 Edge 登录态，请先完全关闭 Edge 后重试；如果仍失败，请改用 cookies.txt';
    }

    if (rawMessage.includes('n challenge solving failed')) {
        if (getPreferredJsRuntime()) {
            return 'YouTube 解析失败：已检测到登录态，但 JS 挑战未完成，请先更新 yt-dlp 核心后重试';
        }
        return 'YouTube 解析失败：未检测到可用的 JavaScript Runtime，请安装 Node.js 后重试';
    }

    if (rawMessage.includes('Could not authenticate you') || rawMessage.includes('Could not retrieve guest token')) {
        return 'X (Twitter) 认证失败：请确认已在浏览器登录 x.com 并通过插件重新同步 Cookie 后重试';
    }

    if ((task?.isBehance || isBehanceUrl(task?.url)) && /HTTP Error 403|403 Forbidden/i.test(rawMessage)) {
        return 'Behance 访问受限（403）：请检查网络并点击重试，或在弹出窗口完成页面加载验证';
    }

    return rawMessage;
}

function executeArtlistNetRequest(task, {
    method = 'GET',
    url,
    headers = {},
    body = null,
    maxBytes = 20 * 1024 * 1024,
    timeoutMs = 45000,
    errorLabel = 'Artlist 请求'
}) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const chunks = [];
        let totalBytes = 0;
        const request = net.request({ method, url });
        task._request = request;

        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (task._request === request) task._request = null;
            if (error) reject(error);
            else resolve(value);
        };

        Object.entries(headers).forEach(([key, value]) => {
            request.setHeader(key, value);
        });

        request.on('redirect', (statusCode, redirectMethod, redirectUrl) => {
            if (method !== 'GET' || !isArtlistUrl(redirectUrl)) {
                request.abort();
                finish(new Error(`${errorLabel}重定向到了不受支持的地址`));
                return;
            }
            request.followRedirect();
        });

        request.on('response', (response) => {
            if (response.statusCode < 200 || response.statusCode >= 300) {
                request.abort();
                const error = new Error(`${errorLabel}失败（HTTP ${response.statusCode}）`);
                error.statusCode = response.statusCode;
                finish(error);
                return;
            }

            response.on('data', (chunk) => {
                totalBytes += chunk.length;
                if (totalBytes > maxBytes) {
                    request.abort();
                    finish(new Error(`${errorLabel}超过大小限制`));
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
            response.on('error', (error) => finish(error));
        });

        request.on('error', (error) => finish(error));
        timer = setTimeout(() => {
            request.abort();
            finish(new Error(`${errorLabel}超时`));
        }, timeoutMs);

        if (body !== null && body !== undefined) {
            request.write(body);
        }
        request.end();
    });
}

function requestArtlistPage(task) {
    return executeArtlistNetRequest(task, {
        method: 'GET',
        url: task.url,
        headers: {
            'User-Agent': ART_LIST_USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
        },
        maxBytes: 20 * 1024 * 1024,
        timeoutMs: 45000,
        errorLabel: 'Artlist 页面请求'
    });
}

async function queryArtlistGraphql(task, kind, id, requestId) {
    const payload = JSON.stringify(buildArtlistGraphqlRequest(kind, id));
    let lastError = null;

    for (const endpoint of ARTLIST_GRAPHQL_ENDPOINTS) {
        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) {
            return null;
        }
        try {
            const responseText = await executeArtlistNetRequest(task, {
                method: 'POST',
                url: endpoint,
                headers: {
                    'User-Agent': ART_LIST_USER_AGENT,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'Origin': 'https://artlist.io',
                    'Referer': 'https://artlist.io/'
                },
                body: payload,
                maxBytes: 5 * 1024 * 1024,
                timeoutMs: 30000,
                errorLabel: 'Artlist 接口请求'
            });
            return parseArtlistGraphqlResponse(JSON.parse(responseText), kind, task.url);
        } catch (error) {
            lastError = error;
            log('WARN', `[parseArtlistTask] ${endpoint} (${kind}) 查询失败: ${error.message}`);
        }
    }

    if (lastError) throw lastError;
    return null;
}

async function resolveArtlistTrack(task, requestId) {
    if (isSafeArtlistAudioUrl(task.url)) {
        return { title: 'artlist_audio', artist: '', songId: '', audioUrl: task.url, thumbnail: '' };
    }

    const trackInfo = extractArtlistTrackInfo(task.url);
    if (trackInfo) {
        let graphqlError = null;
        for (const kind of [trackInfo.primaryKind, trackInfo.fallbackKind].filter(Boolean)) {
            if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) {
                return null;
            }
            try {
                const parsed = await queryArtlistGraphql(task, kind, trackInfo.id, requestId);
                if (parsed) return parsed;
            } catch (error) {
                graphqlError = error;
            }
        }

        // GraphQL 未命中或异常时，仍尝试页面 HTML 解析作为兜底。
        try {
            if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) {
                return null;
            }
            return parseArtlistPage(await requestArtlistPage(task), task.url);
        } catch (pageError) {
            if (pageError.statusCode === 403 && graphqlError) {
                throw graphqlError;
            }
            if (pageError.statusCode === 403) {
                throw new Error('Artlist 未找到该曲目的试听音频，且网页端受站点验证拦截（HTTP 403）');
            }
            throw pageError;
        }
    }

    try {
        return parseArtlistPage(await requestArtlistPage(task), task.url);
    } catch (error) {
        if (error.statusCode === 403) {
            throw new Error('Artlist 页面受站点验证拦截（HTTP 403），请粘贴带曲目数字 ID 的音乐/音效链接或音频直链');
        }
        throw error;
    }
}

async function parseArtlistTask(task) {
    task._parseRequestId = (task._parseRequestId || 0) + 1;
    const requestId = task._parseRequestId;
    task._parseStartedAt = Date.now();
    task.error_message = '';
    log('INFO', `[parseArtlistTask] 开始解析: ${task.url}`);

    try {
        const parsed = await resolveArtlistTrack(task, requestId);
        if (!parsed || !activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;

        task.isArtlist = true;
        task.title = parsed.artist ? `${parsed.title} - ${parsed.artist}` : parsed.title;
        task.artist = parsed.artist;
        task.song_id = parsed.songId;
        task.thumbnail = parsed.thumbnail || '';
        task._artlistAudioUrl = parsed.audioUrl;
        task.formats = [{
            format_id: 'artlist-preview',
            resolution: 'Artlist 试听音频',
            ext: guessArtlistExtension(parsed.audioUrl),
            filesize: '自动',
            hasAudio: true,
            mp4Compatible: false
        }];
        task.status = 'waiting';
        sendTaskUpdate(task);
        cacheTaskThumbnails(task);
        log('INFO', `[parseArtlistTask] 解析成功: ${task.title} - ${task.artist}`);
    } catch (error) {
        if (!activeTasks[task.task_id] || task._cancelRequested) return;
        task.status = 'failed';
        task.error_message = error.message || 'Artlist 解析失败';
        log('ERROR', `[parseArtlistTask] ${task.error_message}`);
        sendTaskUpdate(task);
    } finally {
        if (task._request && task._parseRequestId === requestId) task._request = null;
    }
}

function requestXiaohongshuSingleHop(task, url, cookieHeader) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const chunks = [];
        let totalBytes = 0;
        const request = net.request({ method: 'GET', url });
        task._request = request;

        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (task._request === request) task._request = null;
            if (error) reject(error);
            else resolve(value);
        };

        request.setHeader('User-Agent', XHS_USER_AGENT);
        request.setHeader('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8');
        request.setHeader('Accept-Language', 'zh-CN,zh;q=0.9,en;q=0.8');
        request.setHeader('Referer', XHS_REFERER);
        if (cookieHeader) {
            request.setHeader('Cookie', cookieHeader);
        }

        request.on('redirect', (statusCode, method, redirectUrl) => {
            request.abort();
            finish(null, { redirected: true, redirectUrl });
        });

        request.on('response', (response) => {
            if (response.statusCode < 200 || response.statusCode >= 300) {
                request.abort();
                const error = new Error(`小红书页面请求失败（HTTP ${response.statusCode}）`);
                error.statusCode = response.statusCode;
                finish(error);
                return;
            }
            response.on('data', (chunk) => {
                totalBytes += chunk.length;
                if (totalBytes > 20 * 1024 * 1024) {
                    request.abort();
                    finish(new Error('小红书页面超过大小限制'));
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', () => finish(null, {
                redirected: false,
                finalUrl: url,
                html: Buffer.concat(chunks).toString('utf8')
            }));
            response.on('error', finish);
        });

        request.on('error', finish);
        timer = setTimeout(() => {
            request.abort();
            finish(new Error('小红书页面请求超时'));
        }, 30000);
        request.end();
    });
}

async function requestXiaohongshuPage(task, initialUrl, maxRedirects = 8) {
    let currentUrl = initialUrl;
    const activeCookieFile = resolveActiveCookieFile();

    for (let step = 0; step <= maxRedirects; step += 1) {
        if (!activeTasks[task.task_id] || task._cancelRequested) {
            throw new Error('已取消');
        }
        if (!isXiaohongshuUrl(currentUrl)) {
            throw new Error('小红书页面跳转到了不受支持的地址');
        }

        const cookieHeader = buildCookieHeaderFromNetscapeFile(activeCookieFile, currentUrl);
        const hopResult = await requestXiaohongshuSingleHop(task, currentUrl, cookieHeader);
        if (!hopResult.redirected) {
            return { html: hopResult.html, finalUrl: hopResult.finalUrl };
        }

        const nextUrl = new URL(hopResult.redirectUrl, currentUrl).toString();
        currentUrl = nextUrl;
    }

    throw new Error('小红书页面重定向次数过多');
}

async function parseXiaohongshuTask(task) {
    task._parseRequestId = (task._parseRequestId || 0) + 1;
    const requestId = task._parseRequestId;
    task._parseStartedAt = Date.now();
    task.error_message = '';
    log('INFO', `[parseXiaohongshuTask] 开始解析: ${task.url}`);

    try {
        let { html, finalUrl } = await requestXiaohongshuPage(task, task.url);
        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;

        let noteIdHint = extractNoteIdFromUrl(finalUrl) || extractNoteIdFromUrl(task.url);
        let parsed;
        try {
            parsed = parseXiaohongshuNote(html, finalUrl, noteIdHint);
        } catch (firstError) {
            const fallbackUrl = buildExploreFallbackUrl(finalUrl) || buildExploreFallbackUrl(task.url);
            if (!fallbackUrl) throw firstError;

            log('INFO', `[parseXiaohongshuTask] 尝试 /explore 路径回退解析: ${fallbackUrl}`);
            const fallbackPage = await requestXiaohongshuPage(task, fallbackUrl);
            if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;
            finalUrl = fallbackPage.finalUrl;
            noteIdHint = extractNoteIdFromUrl(finalUrl) || noteIdHint;
            parsed = parseXiaohongshuNote(fallbackPage.html, finalUrl, noteIdHint);
        }

        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;

        task.isXiaohongshu = true;
        task._isXhsVideo = parsed.mediaType === 'video';
        task.author = parsed.author || '';
        task.title = parsed.author && !parsed.title.includes(parsed.author)
            ? `${parsed.title} - ${parsed.author}`
            : parsed.title;
        task.thumbnail = parsed.thumbnail || '';

        if (parsed.mediaType === 'video') {
            task.isMultiEntry = false;
            delete task.entries;
            task.formats = parsed.formats;
            task._xiaohongshuStreams = parsed.streamMap;
        } else if (parsed.mediaType === 'image') {
            const single = parsed.entries[0];
            task.isMultiEntry = false;
            delete task.entries;
            task.formats = single.formats;
            task._xiaohongshuStreams = { [single.format_id]: single.urls };
        } else {
            task.isMultiEntry = true;
            task.multiEntryUnit = '个媒体';
            task.entries = parsed.entries.map((entry) => ({
                id: entry.id,
                kind: entry.kind,
                title: entry.title,
                thumbnail: entry.thumbnail,
                formats: entry.formats,
                format_id: entry.format_id,
                selected: entry.selected,
                ext: entry.ext,
                _urls: entry.urls
            }));
            task.formats = task.entries[0]?.formats || [];
            delete task._xiaohongshuStreams;
        }

        task.status = 'waiting';
        sendTaskUpdate(task);
        cacheTaskThumbnails(task);
        log('INFO', `[parseXiaohongshuTask] 解析成功: ${task.title} (${parsed.mediaType})`);
    } catch (error) {
        if (!activeTasks[task.task_id] || task._cancelRequested) return;
        task.status = 'failed';
        task.error_message = error.message || '小红书解析失败';
        log('ERROR', `[parseXiaohongshuTask] ${task.error_message}`);
        sendTaskUpdate(task);
    } finally {
        if (task._request && task._parseRequestId === requestId) task._request = null;
    }
}

function isTwitterUrl(rawUrl) {
    try {
        const hostname = new URL(String(rawUrl || '')).hostname.toLowerCase();
        return ['x.com', 'twitter.com', 't.co'].some((d) => hostname === d || hostname.endsWith(`.${d}`));
    } catch (error) {
        return false;
    }
}

function getBehanceSession() {
    return session.fromPartition('persist:behance');
}

async function syncSyncedBehanceCookiesToSession(behanceSession) {
    const cookieFile = resolveActiveCookieFile();
    if (!cookieFile || !fs.existsSync(cookieFile)) return;

    let rawContent = '';
    try {
        rawContent = fs.readFileSync(cookieFile, 'utf8');
    } catch {
        return;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const lines = rawContent.split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const fields = line.split('\t');
        if (fields.length < 7) continue;

        const rawDomain = fields[0].trim().toLowerCase();
        const hostOnly = fields[1].trim().toUpperCase() === 'FALSE' && !rawDomain.startsWith('.');
        const cleanDomain = rawDomain.replace(/^\./, '');
        if (!cleanDomain.endsWith('behance.net') && !cleanDomain.endsWith('adobe.com')) continue;

        const cookiePath = fields[2].trim() || '/';
        const secure = fields[3].trim().toUpperCase() === 'TRUE';
        const expires = parseInt(fields[4].trim(), 10) || 0;
        const name = fields[5].trim();
        const value = fields.slice(6).join('\t');
        if (!name || (expires !== 0 && expires <= nowSeconds)) continue;

        try {
            const existing = await behanceSession.cookies.get({ name, domain: cleanDomain });
            if (Array.isArray(existing) && existing.length > 0) continue;

            const cookieUrl = `https://${cleanDomain}${cookiePath.startsWith('/') ? cookiePath : '/'}`;
            const cookieDetails = {
                url: cookieUrl,
                name,
                value,
                path: cookiePath,
                secure
            };
            if (!hostOnly) cookieDetails.domain = `.${cleanDomain}`;
            if (expires > 0) cookieDetails.expirationDate = expires;
            await behanceSession.cookies.set(cookieDetails);
        } catch {
            // 忽略受限制前导或无效域 Cookie
        }
    }
}

function fetchBehanceHtmlWithSession(targetUrl, behanceSession, refererUrl = '') {
    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const chunks = [];
        let totalBytes = 0;

        const finish = (value) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(value);
        };

        try {
            const request = net.request({ method: 'GET', url: targetUrl, session: behanceSession });
            request.setHeader('User-Agent', BEHANCE_USER_AGENT);
            request.setHeader('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8');
            request.setHeader('Accept-Language', 'zh-CN,zh;q=0.9,en;q=0.8');
            if (refererUrl) {
                request.setHeader('Referer', refererUrl);
            }

            request.on('response', (response) => {
                response.on('data', (chunk) => {
                    totalBytes += chunk.length;
                    if (totalBytes > 20 * 1024 * 1024) {
                        request.abort();
                        finish({ statusCode: 0, html: '', error: '页面超过大小限制' });
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('end', () => {
                    finish({
                        statusCode: response.statusCode,
                        html: Buffer.concat(chunks).toString('utf8')
                    });
                });
                response.on('error', (err) => finish({ statusCode: 0, html: '', error: err.message }));
            });

            request.on('error', (err) => finish({ statusCode: 0, html: '', error: err.message }));
            timer = setTimeout(() => {
                request.abort();
                finish({ statusCode: 0, html: '', error: '请求超时' });
            }, 25000);
            request.end();
        } catch (err) {
            finish({ statusCode: 0, html: '', error: err.message });
        }
    });
}

function openBehanceVerificationWindow(task, targetUrl, behanceSession, requestId) {
    return new Promise((resolve, reject) => {
        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) {
            reject(new Error('已取消'));
            return;
        }

        let settled = false;
        let pollTimer = null;
        let timeoutTimer = null;

        const authWin = new BrowserWindow({
            width: 1080,
            height: 760,
            parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
            show: true,
            title: 'Behance 安全验证 — 页面加载出作品后将自动解析',
            autoHideMenuBar: true,
            icon: APP_ICON,
            webPreferences: {
                session: behanceSession,
                contextIsolation: true,
                nodeIntegration: false
            }
        });
        task._behanceAuthWindow = authWin;

        const cleanup = () => {
            if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
            if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
            if (task._behanceAuthWindow === authWin) {
                task._behanceAuthWindow = null;
            }
        };

        const finishSuccess = (projectData) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (!authWin.isDestroyed()) {
                authWin.close();
            }
            resolve(projectData);
        };

        const finishError = (message) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (!authWin.isDestroyed()) {
                authWin.close();
            }
            reject(new Error(message));
        };

        let checking = false;
        const inspectLoadedState = async () => {
            if (settled || checking || authWin.isDestroyed()) return;
            if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) {
                finishError('已取消');
                return;
            }
            checking = true;
            try {
                // 仅只读读取自然加载完成的 DOM 数据节点，不注入任何模拟交互或验证脚本
                const rawJson = await authWin.webContents.executeJavaScript(
                    "document.getElementById('beconfig-store_state')?.textContent || ''"
                );
                if (rawJson) {
                    const projectData = extractBehanceStoreState(`<script id="beconfig-store_state">${rawJson}</script>`);
                    if (projectData && (Array.isArray(projectData.modules) || projectData.name || projectData.title)) {
                        log('INFO', '[Behance] 可见窗口已成功获取作品数据，自动关闭验证窗口');
                        finishSuccess(projectData);
                    }
                }
            } catch {
                // 页面仍在跳转或加载中，忽略等待下次事件
            } finally {
                checking = false;
            }
        };

        authWin.webContents.on('did-finish-load', inspectLoadedState);
        authWin.webContents.on('did-navigate-in-page', inspectLoadedState);
        pollTimer = setInterval(inspectLoadedState, 1000);
        timeoutTimer = setTimeout(() => {
            finishError('Behance 页面验证超时，请点击重试并在弹出窗口中完成页面加载');
        }, 180000);

        authWin.on('closed', () => {
            if (!settled) {
                finishError('已取消 Behance 页面验证，如需下载请点击重试并在弹出窗口中加载作品页');
            }
        });

        authWin.loadURL(targetUrl, { userAgent: BEHANCE_USER_AGENT }).catch((err) => {
            if (!settled) {
                log('WARN', `[Behance] 验证窗口加载通知: ${err.message}`);
            }
        });
    });
}

function probeEmbedVideoWithYtdlp(embedUrl, refererUrl) {
    return new Promise((resolve) => {
        const args = ['-J', '--no-playlist', '--no-cache-dir', '--no-update'];
        if (refererUrl) {
            args.push('--referer', refererUrl);
        }
        appendPreferredJsRuntime(args);
        const activeCookieFile = resolveActiveCookieFile();
        if (config.cookie_source === 'browser' && config.cookie_browser) {
            args.push('--cookies-from-browser', config.cookie_browser);
        } else if (activeCookieFile) {
            args.push('--cookies', activeCookieFile);
        }
        args.push('--', embedUrl);

        execFile(getYtdlpExePath(), args, {
            maxBuffer: 25 * 1024 * 1024,
            timeout: 22000,
            env: getChildProcessEnv()
        }, (error, stdout) => {
            if (error || !stdout) {
                resolve(null);
                return;
            }
            try {
                resolve(JSON.parse(stdout));
            } catch {
                resolve(null);
            }
        });
    });
}

async function parseBehanceTask(task) {
    task._parseRequestId = (task._parseRequestId || 0) + 1;
    const requestId = task._parseRequestId;
    task._parseStartedAt = Date.now();
    task.error_message = '';
    log('INFO', `[parseBehanceTask] 开始解析: ${task.url}`);

    try {
        const behanceSession = getBehanceSession();
        await syncSyncedBehanceCookiesToSession(behanceSession);
        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;

        let projectData = null;
        const pageRes = await fetchBehanceHtmlWithSession(task.url, behanceSession);
        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;

        if (!isBehanceChallengeResponse(pageRes.statusCode, pageRes.html)) {
            projectData = extractBehanceStoreState(pageRes.html);
        }

        if (!projectData) {
            log('WARN', `[parseBehanceTask] 后台请求受限 (HTTP ${pageRes.statusCode})，弹出可见窗口等待加载或验证`);
            projectData = await openBehanceVerificationWindow(task, task.url, behanceSession, requestId);
            if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;
        }

        const media = extractBehanceProjectMedia(projectData, task.url);
        if (!media.items || media.items.length === 0) {
            throw new Error('该 Behance 作品页中未检测到可下载的视频');
        }

        const entries = [];
        for (const item of media.items) {
            if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;

            if (item.kind === 'adobe_video') {
                let ccvSources = null;
                if (item.ccvEmbedUrl) {
                    const ccvRes = await fetchBehanceHtmlWithSession(item.ccvEmbedUrl, behanceSession, BEHANCE_REFERER);
                    if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;
                    if (ccvRes.statusCode >= 200 && ccvRes.statusCode < 400 && ccvRes.html) {
                        ccvSources = extractCcvVideoSources(ccvRes.html);
                    }
                }
                const renditionInfo = buildAdobeRenditionFormats(item.renditions, ccvSources);
                if (!renditionInfo.defaultUrl || renditionInfo.formats.length === 0) continue;

                entries.push({
                    id: entries.length,
                    title: item.title,
                    thumbnail: ccvSources?.posterUrl || item.thumbnail || media.thumbnail || '',
                    url: renditionInfo.defaultUrl,
                    referer: task.url,
                    formats: renditionInfo.formats,
                    selected: true,
                    format_id: renditionInfo.defaultFormatId,
                    _renditionUrls: renditionInfo.renditionUrlMap
                });
            } else if (item.kind === 'embed_video' && item.embedUrl) {
                const embedInfo = await probeEmbedVideoWithYtdlp(item.embedUrl, task.url);
                if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;

                const parsedFormats = embedInfo?.formats?.length
                    ? parseVideoFormats(embedInfo.formats)
                    : [{ format_id: 'bestvideo+bestaudio/best', resolution: '🔥 最高画质', ext: 'auto', filesize: '自动', hasAudio: true }];

                const resolvedTitle = (item.title && !item.title.includes(' - 视频 '))
                    ? item.title
                    : (embedInfo?.title || item.title);

                entries.push({
                    id: entries.length,
                    title: resolvedTitle,
                    thumbnail: item.thumbnail || pickBestThumbnail(embedInfo) || media.thumbnail || '',
                    url: item.embedUrl,
                    referer: task.url,
                    formats: parsedFormats,
                    selected: true,
                    format_id: parsedFormats[0]?.format_id || 'bestvideo+bestaudio/best'
                });
            }
        }

        if (entries.length === 0) {
            throw new Error('已找到视频模块，但未能提取到可下载的视频流地址');
        }

        task.isBehance = true;
        task.title = media.author && !media.title.includes(media.author)
            ? `${media.title} - ${media.author}`
            : media.title;
        task.thumbnail = media.thumbnail || entries[0]?.thumbnail || '';
        task.entries = entries;
        task.formats = entries[0]?.formats || [];

        if (entries.length === 1) {
            // 修复单视频项目：直接绑定解析出的真实视频地址与 Referer
            task._downloadUrl = entries[0].url;
            task._referer = entries[0].referer || task.url;
            task._renditionUrls = entries[0]._renditionUrls || null;
        } else {
            task._downloadUrl = '';
            task._referer = task.url;
            task._renditionUrls = null;
        }

        task.status = 'waiting';
        sendTaskUpdate(task);
        cacheTaskThumbnails(task);
        log('INFO', `[parseBehanceTask] 解析成功: ${task.title}（共 ${entries.length} 个视频）`);
    } catch (error) {
        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== requestId) return;
        task.status = 'failed';
        task.error_message = error.message || 'Behance 解析失败';
        log('ERROR', `[parseBehanceTask] ${task.error_message}`);
        sendTaskUpdate(task);
    }
}

function parseFormats(task, attempt = 1) {
    if (!task || task._cancelRequested) return;

    if (isArtlistUrl(task.url)) {
        parseArtlistTask(task);
        return;
    }

    if (isXiaohongshuUrl(task.url)) {
        parseXiaohongshuTask(task);
        return;
    }

    if (isBehanceUrl(task.url)) {
        parseBehanceTask(task);
        return;
    }

    task._parseRequestId = (task._parseRequestId || 0) + 1;
    task._parseStartedAt = Date.now();
    const currentParseRequestId = task._parseRequestId;
    log('INFO', `[parseFormats] 开始解析: ${task.url}`);

    // 检测是否为 Behance URL（Behance 页面可能包含多个视频）
    const isBehance = task.url.includes('behance.net');

    // 对 Behance 不使用 --no-playlist，以获取所有视频
    const args = isBehance
        ? ['-J', '--no-cache-dir', '--no-update', task.url]
        : ['-J', '--no-playlist', '--no-cache-dir', '--no-update', task.url];
    appendPreferredJsRuntime(args);

    // Cookie logic (same as downloadVideo)
    const activeCookieFile = resolveActiveCookieFile();
    const usedCookies = !task._skipCookies && Boolean((config.cookie_source === 'browser' && config.cookie_browser) || activeCookieFile);
    if (!task._skipCookies) {
        if (config.cookie_source === 'browser' && config.cookie_browser) {
            args.push('--cookies-from-browser', config.cookie_browser);
        } else if (activeCookieFile) {
            args.push('--cookies', activeCookieFile);
        }
    }

    log('INFO', `[parseFormats] 执行命令: yt-dlp ${args.join(' ')}`);

    const child = execFile(getYtdlpExePath(), args, { maxBuffer: 50 * 1024 * 1024, env: getChildProcessEnv() }, async (error, stdout, stderr) => {
        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== currentParseRequestId) {
            log('INFO', `[parseFormats] 忽略过期解析结果: ${task.task_id}`);
            return;
        }

        log('INFO', '[parseFormats] 执行完成');
        if (error) {
            log('ERROR', `[parseFormats] 错误: ${error.message}`);
            if (stderr) log('ERROR', `[parseFormats] stderr: ${stderr}`);
            log('ERROR', `[parseFormats] System PATH: ${process.env.PATH}`);

            const rawMessage = `${stderr || ''}\n${error.message || ''}`;
            const isRetriableXAuth = attempt === 1
                && usedCookies
                && isTwitterUrl(task.url)
                && /Could not authenticate you|No video could be found|HTTP Error 40[13]/i.test(rawMessage);
            if (isRetriableXAuth) {
                log('WARN', '[parseFormats] X (Twitter) Cookie 认证失败，自动切换访客模式重试一次');
                task._skipCookies = true;
                if (activeTasks[task.task_id] && !task._cancelRequested && task._parseRequestId === currentParseRequestId) {
                    parseFormats(task, attempt + 1);
                }
                return;
            }

            const isRetriableVimeo503 = attempt === 1
                && task.url.includes('vimeo.com')
                && /503|service unavailable/i.test(rawMessage);
            if (isRetriableVimeo503) {
                log('WARN', '[parseFormats] Vimeo 解析遇到 503，1200ms 后自动重试一次');
                await delay(1200);
                if (activeTasks[task.task_id] && !task._cancelRequested && task._parseRequestId === currentParseRequestId) {
                    parseFormats(task, attempt + 1);
                }
                return;
            }

            task.status = 'failed';
            task.error_message = normalizeYtdlpErrorMessage(stderr || error.message, task);
            sendTaskUpdate(task);
            return;
        }

        try {
            const info = JSON.parse(stdout);

            // 检测是否为多视频（Behance playlist）
            const isBehance = task.url.includes('behance.net');
            const hasEntries = info.entries && Array.isArray(info.entries) && info.entries.length > 0;

            if (isBehance && hasEntries) {
                // Behance 多视频处理
                log('INFO', `[parseFormats] Behance 多视频检测: ${info.entries.length} 个视频`);

                task.isBehance = true;
                task.title = info.title || info.entries[0]?.title || task.url;
                task.thumbnail = pickBestThumbnail(info) || pickBestThumbnail(info.entries[0]) || '';

                // 解析每个视频
                task.entries = info.entries.map((entry, index) => {
                    const entryFormats = parseVideoFormats(entry.formats || []);
                    return {
                        id: index,
                        title: entry.title || `视频 ${index + 1}`,
                        thumbnail: pickBestThumbnail(entry) || '',
                        url: entry.webpage_url || entry.url || task.url,
                        formats: entryFormats,
                        selected: true,  // 默认全选
                        format_id: 'bestvideo+bestaudio/best'  // 默认最高画质
                    };
                });

                // 第一个视频的格式作为主格式（向后兼容）
                task.formats = task.entries[0]?.formats || [];
                task.status = 'waiting';
                sendTaskUpdate(task);
                cacheTaskThumbnails(task);
            } else {
                // 单视频处理（原有逻辑）
                task.title = info.title || task.url;
                task.thumbnail = pickBestThumbnail(info) || '';
                task.formats = parseVideoFormats(info.formats || []);
                task.status = 'waiting';
                sendTaskUpdate(task);
                cacheTaskThumbnails(task);
            }
        } catch (e) {
            task.status = 'failed';
            task.error_message = '解析失败: ' + e.message;
            sendTaskUpdate(task);
        }
    });

    task._process = child;
    const parseTimeout = setTimeout(() => {
        if (!activeTasks[task.task_id] || task._cancelRequested || task._parseRequestId !== currentParseRequestId) {
            return;
        }

        log('WARN', `[parseFormats] 解析超时: ${task.task_id}`);
        terminateProcessTree(child, 'Parse Timeout');

        if (activeTasks[task.task_id] && !task._cancelRequested && task._parseRequestId === currentParseRequestId) {
            task.status = 'failed';
            task.error_message = '解析超时，请重试';
            sendTaskUpdate(task);
        }
    }, 45000);

    child.on('close', () => {
        clearTimeout(parseTimeout);
        if (task._process === child) {
            task._process = null;
        }
    });

    child.on('error', () => {
        clearTimeout(parseTimeout);
        if (task._process === child) {
            task._process = null;
        }
    });
}

function pickBestThumbnail(info) {
    if (!info || typeof info !== 'object') return '';

    const directThumbnail = String(info.thumbnail || '').trim();
    if (directThumbnail) return directThumbnail;

    const thumbnails = Array.isArray(info.thumbnails) ? info.thumbnails : [];
    if (thumbnails.length === 0) return '';

    const sorted = [...thumbnails]
        .filter((item) => item && item.url)
        .sort((left, right) => {
            const leftScore = (left.preference || 0) * 1000000 + (left.width || 0) * (left.height || 0);
            const rightScore = (right.preference || 0) * 1000000 + (right.width || 0) * (right.height || 0);
            return rightScore - leftScore;
        });

    return sorted[0]?.url || '';
}

// 辅助函数：解析视频格式列表
function parseVideoFormats(allFormats) {
    const formats = [
        { format_id: 'bestvideo+bestaudio/best', resolution: '🔥 最高画质', ext: 'auto', filesize: '自动', hasAudio: true }
    ];

    const seenHeights = new Set();
    const hasMp4CompatibleAudio = allFormats.some((f) => {
        if (!f || f.acodec === 'none') return false;
        const ext = String(f.ext || '').toLowerCase();
        const acodec = String(f.acodec || '').toLowerCase();
        return ['m4a', 'mp4', 'aac'].includes(ext) || acodec.includes('mp4a') || acodec.includes('aac');
    });
    log('INFO', `[parseVideoFormats] 收到 ${allFormats.length} 个原始格式`);

    const rawFormats = allFormats
        .filter(f => f.height && f.vcodec !== 'none')
        .sort((a, b) => {
            const hDiff = (b.height || 0) - (a.height || 0);
            if (hDiff !== 0) return hDiff;
            const aHasAudio = a.acodec && a.acodec !== 'none' ? 1 : 0;
            const bHasAudio = b.acodec && b.acodec !== 'none' ? 1 : 0;
            if (bHasAudio !== aHasAudio) return bHasAudio - aHasAudio;
            const aIsMp4 = a.ext === 'mp4' ? 1 : 0;
            const bIsMp4 = b.ext === 'mp4' ? 1 : 0;
            if (bIsMp4 !== aIsMp4) return bIsMp4 - aIsMp4;
            return (b.tbr || 0) - (a.tbr || 0);
        });

    // 回退逻辑：针对可能没有 height 属性的站点
    if (rawFormats.length === 0 && allFormats.length > 0) {
        const fallbackFormats = allFormats
            .filter(f => f.vcodec !== 'none' || f.format_id?.includes('hls'))
            .sort((a, b) => (b.tbr || 0) - (a.tbr || 0));

        fallbackFormats.forEach(f => {
            if (!rawFormats.includes(f)) rawFormats.push(f);
        });
    }

    for (const f of rawFormats) {
        const key = f.height || f.format_id;
        if (seenHeights.has(key)) continue;
        seenHeights.add(key);

        let resolution = f.height ? `${f.height}p` : (f.resolution || f.format_note || '默认画质');
        if (f.height >= 2160) resolution += ' (4K)';
        else if (f.height >= 1440) resolution += ' (2K)';

        let extra = f.ext || 'mp4';
        if (f.vcodec && (f.vcodec.includes('av01') || f.vcodec.includes('vp9'))) {
            extra += ' (高效)';
        }
        if (f.fps > 30) extra += ` ${f.fps}fps`;

        const hasAudio = Boolean(f.acodec && f.acodec !== 'none');
        const extLower = String(f.ext || '').toLowerCase();
        const acodecLower = String(f.acodec || '').toLowerCase();
        const mp4Compatible = hasAudio
            ? (extLower === 'mp4' || acodecLower.includes('mp4a') || acodecLower.includes('aac'))
            : hasMp4CompatibleAudio;

        formats.push({
            format_id: f.format_id,
            resolution,
            ext: extra,
            filesize: f.filesize ? formatBytes(f.filesize) : '未知',
            hasAudio,
            mp4Compatible
        });
    }

    return formats;
}

function extractFormatHeight(value) {
    const text = String(value || '');
    const pMatch = text.match(/(\d+)p/i);
    if (pMatch) {
        return parseInt(pMatch[1], 10);
    }

    const dimensionMatch = text.match(/(\d{3,4})\s*[xX]\s*(\d{3,4})/);
    if (dimensionMatch) {
        return parseInt(dimensionMatch[2], 10);
    }

    return 0;
}

function normalizeFormatExt(ext) {
    const text = String(ext || '').trim();
    if (!text) return '';
    return text.split(/\s+/)[0].toLowerCase();
}

function getFormatSummary(task) {
    const selectedFormat = (task.formats || []).find(f => f.format_id === task.format_id);
    if (selectedFormat) {
        if (task.format_id === 'bestvideo+bestaudio/best') {
            const numericHeights = (task.formats || [])
                .map(f => extractFormatHeight(f.resolution))
                .filter(Boolean);
            const bestHeight = numericHeights.length > 0 ? `${Math.max(...numericHeights)}p` : '最高画质';
            return `${bestHeight} · ${getPreferredContainer(task)}`;
        }

        const resolutionText = selectedFormat.resolution || task.format_id;
        const extText = normalizeFormatExt(selectedFormat.ext) || getPreferredContainer(task);
        return `${resolutionText} · ${extText}`;
    }

    if (task.format_id === 'bestvideo+bestaudio/best') {
        return `最高画质 · ${getPreferredContainer(task)}`;
    }

    return task.format_id || '';
}

function getPreferredContainer(task) {
    const selectedFormat = (task.formats || []).find(f => f.format_id === task.format_id);
    if (!selectedFormat) return 'mkv';

    const height = extractFormatHeight(selectedFormat.resolution);
    if (height > 0 && height <= 1080 && selectedFormat.mp4Compatible !== false) {
        return 'mp4';
    }

    return 'mkv';
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function isPidRunning(pid) {
    if (!pid) return false;
    if (process.platform !== 'win32') {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            return false;
        }
    }

    const result = spawnSync('tasklist', ['/FI', `PID eq ${pid}`], {
        windowsHide: true,
        encoding: 'utf8'
    });
    return (result.stdout || '').includes(String(pid));
}

function getWindowsDescendantPids(rootPid) {
    if (process.platform !== 'win32' || !rootPid) return [];

    const script = [
        `$rootProcessId = ${Number(rootPid)}`,
        '$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId',
        '$queue = [System.Collections.Generic.Queue[int]]::new()',
        '$queue.Enqueue($rootProcessId)',
        '$result = [System.Collections.Generic.List[int]]::new()',
        'while ($queue.Count -gt 0) {',
        '  $current = $queue.Dequeue()',
        '  foreach ($child in $all | Where-Object { $_.ParentProcessId -eq $current }) {',
        '    $childId = [int]$child.ProcessId',
        '    $result.Add($childId)',
        '    $queue.Enqueue($childId)',
        '  }',
        '}',
        '$result | ForEach-Object { Write-Output $_ }'
    ].join('\n');

    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 10000
    });
    if (result.error) {
        log('WARN', `[Process] 无法枚举子进程: ${result.error.message}`);
        return [];
    }

    return (result.stdout || '')
        .split(/\r?\n/)
        .map(line => parseInt(line.trim(), 10))
        .filter(pid => Number.isInteger(pid) && pid > 0 && pid !== rootPid);
}

function terminateProcessTree(child, contextLabel = 'Process') {
    const pid = child?.pid;
    let descendantPids = [];
    if (!pid) {
        return { success: true, pid: 0, message: '进程已退出' };
    }

    try {
        if (process.platform === 'win32') {
            descendantPids = getWindowsDescendantPids(pid);
            // 必须先按 PID 杀进程树，不能先终止父进程，否则 ffmpeg 可能变成孤儿进程。
            const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true,
                encoding: 'utf8',
                timeout: 10000
            });
            const stdout = (result.stdout || '').trim();
            const stderr = (result.stderr || '').trim();
            if (stdout) log('INFO', `[${contextLabel}] taskkill: ${stdout}`);
            if (stderr && isPidRunning(pid)) log('WARN', `[${contextLabel}] taskkill: ${stderr}`);

            // 某些启动方式会让后代进程在父进程退出后脱离进程树，因此再按取消前记录的 PID 清理。
            [...descendantPids].reverse().forEach((descendantPid) => {
                if (!isPidRunning(descendantPid)) return;
                spawnSync('taskkill', ['/PID', String(descendantPid), '/T', '/F'], {
                    windowsHide: true,
                    encoding: 'utf8',
                    timeout: 10000
                });
            });

            const remainingPids = [pid, ...descendantPids].filter(isPidRunning);
            if (remainingPids.length === 0) {
                return { success: true, pid };
            }
            log('WARN', `[${contextLabel}] 仍有进程未退出: ${remainingPids.join(', ')}`);
        } else {
            child.kill('SIGTERM');
            if (!isPidRunning(pid)) {
                return { success: true, pid };
            }
            child.kill('SIGKILL');
        }
    } catch (error) {
        log('WARN', `[${contextLabel}] 终止进程树失败: ${error.message}`);
    }

    try {
        if (isPidRunning(pid)) {
            child.kill('SIGKILL');
        }
        if (process.platform === 'win32') {
            [...descendantPids].reverse().forEach((descendantPid) => {
                if (isPidRunning(descendantPid)) {
                    spawnSync('taskkill', ['/PID', String(descendantPid), '/T', '/F'], {
                        windowsHide: true,
                        encoding: 'utf8',
                        timeout: 10000
                    });
                }
            });
        }
    } catch (error) {
        log('WARN', `[${contextLabel}] 最终终止失败: ${error.message}`);
    }

    const remainingPids = [pid, ...descendantPids].filter(isPidRunning);
    return {
        success: remainingPids.length === 0,
        pid,
        message: remainingPids.length > 0 ? `后台进程仍在运行: ${remainingPids.join(', ')}` : ''
    };
}

function createYtdlpOutputParser(target, onLine) {
    let buffer = '';

    const processLine = (line) => {
        const markerIndex = line.indexOf(YTDLP_OUTPUT_MARKER);
        if (markerIndex >= 0) {
            const outputPath = line.slice(markerIndex + YTDLP_OUTPUT_MARKER.length).trim();
            recordTaskOutputFile(target, outputPath);
            return;
        }
        onLine(line);
    };

    return {
        push(text) {
            buffer += text;
            const lines = buffer.split(/[\r\n]+/);
            buffer = lines.pop() || '';
            lines.forEach(processLine);
        },
        flush() {
            if (buffer) {
                processLine(buffer);
                buffer = '';
            }
        }
    };
}

function recordTaskOutputFile(target, filePath) {
    if (!target || !filePath) return;

    const outputDir = path.resolve(target.output_dir || config.output_dir);
    const resolvedFilePath = path.resolve(filePath);
    if (!isPathInside(outputDir, resolvedFilePath)) {
        log('WARN', `[Download] 忽略下载目录外的输出路径: ${resolvedFilePath}`);
        return;
    }

    if (!Array.isArray(target.output_files)) {
        target.output_files = [];
    }
    if (!target.output_files.includes(resolvedFilePath)) {
        target.output_files.push(resolvedFilePath);
        log('INFO', `[Download] 已记录输出文件: ${resolvedFilePath}`);
    }
}

function removeFileSafely(targetPath, retryOnBusy = true) {
    if (!targetPath) return;
    try {
        if (fs.existsSync(targetPath)) {
            fs.rmSync(targetPath, { force: true });
            log('INFO', `[Cancel] 已清理临时文件: ${targetPath}`);
        }
    } catch (error) {
        if (retryOnBusy) {
            setTimeout(() => removeFileSafely(targetPath, false), 300);
        } else {
            log('WARN', `[Cancel] 清理临时文件失败: ${error.message}`);
        }
    }
}

function cleanupCancelledArtifacts(task) {
    try {
        if (task._tempFile) {
            removeFileSafely(task._tempFile);
            task._tempFile = null;
        }
        if (task._outputListFile) {
            cleanupOutputListFile(task._outputListFile);
            task._outputListFile = '';
        }

        const safeBaseName = sanitizeFileBase(task.title);
        const outputDir = task.output_dir || config.output_dir;
        if (!outputDir || !fs.existsSync(outputDir)) return;

        const entries = fs.readdirSync(outputDir);
        entries.forEach((name) => {
            const lowerName = name.toLowerCase();
            const matchesBase = name.startsWith(safeBaseName);
            const isTemp = lowerName.endsWith('.part') || lowerName.endsWith('.ytdl') || lowerName.endsWith('.temp') || lowerName.endsWith('.aria2');
            if (matchesBase && isTemp) {
                removeFileSafely(path.join(outputDir, name));
            }
        });
    } catch (error) {
        log('WARN', `[Cancel] 清理临时文件失败: ${error.message}`);
    }
}

function sanitizeFileBase(name) {
    return String(name || 'video')
        .replace(/[<>:"/\\|?*]/g, '')
        .replace(/[\u0000-\u001f]/g, '')
        .replace(/\s+/g, ' ')
        .trim() || 'video';
}

function createUniqueOutputTemplate(title, preferredExt, targetDir = config.output_dir) {
    const outputDir = path.resolve(targetDir || config.output_dir);
    const safeBaseName = sanitizeFileBase(title);
    let candidateBase = safeBaseName;
    let suffix = 1;

    const extensions = new Set([preferredExt, 'mp4', 'mkv', 'webm', 'mov', 'flv', 'avi', 'ts']);
    while ([...extensions].some(ext => fs.existsSync(path.join(outputDir, candidateBase + '.' + ext)))) {
        candidateBase = `${safeBaseName}_${suffix}`;
        suffix += 1;
    }

    return path.join(outputDir, `${candidateBase}.%(ext)s`);
}

function isCompletedFileNameBusy(baseName, preferredExt, targetDir = config.output_dir) {
    const outputDir = path.resolve(targetDir || config.output_dir);
    return fs.existsSync(path.join(outputDir, `${baseName}.${preferredExt}`));
}

function buildDownloadFormatSelector(task, preferredContainer) {
    const selectedFormatId = task.format_id || 'bestvideo+bestaudio/best';
    const selectedFormat = (task.formats || []).find(f => f.format_id === selectedFormatId);
    if (selectedFormatId === 'bestvideo+bestaudio/best') {
        if (preferredContainer === 'mp4') {
            return 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/bestvideo+bestaudio/best';
        }
        return 'bestvideo+bestaudio/best';
    }

    if (selectedFormat?.hasAudio) {
        return selectedFormatId;
    }

    if (preferredContainer === 'mp4') {
        return `${selectedFormatId}+bestaudio[ext=m4a]/${selectedFormatId}+bestaudio/best[ext=mp4]/best`;
    }

    return `${selectedFormatId}+bestaudio/best`;
}

function createUniqueArtlistOutputPath(task, extension) {
    const artist = task.artist && !task.title.toLowerCase().includes(task.artist.toLowerCase())
        ? ` - ${task.artist}`
        : '';
    const baseName = sanitizeFileBase(`${task.title}${artist}`).slice(0, 180);
    let candidate = path.join(task.output_dir, `${baseName}.${extension}`);
    let suffix = 1;
    while (fs.existsSync(candidate) || fs.existsSync(`${candidate}.part`)) {
        candidate = path.join(task.output_dir, `${baseName} (${suffix}).${extension}`);
        suffix += 1;
    }
    return candidate;
}

function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '';
    const rounded = Math.ceil(seconds);
    const minutes = Math.floor(rounded / 60);
    const remaining = rounded % 60;
    return `${minutes.toString().padStart(2, '0')}:${remaining.toString().padStart(2, '0')}`;
}

function downloadArtlistAudio(task) {
    if (!isSafeArtlistAudioUrl(task._artlistAudioUrl)) {
        task.status = 'failed';
        task.error_message = 'Artlist 音频地址无效或不受支持';
        sendTaskUpdate(task);
        return;
    }

    const outputDir = path.resolve(task._selectedOutputDir || task.output_dir || config.output_dir);
    fs.mkdirSync(outputDir, { recursive: true });
    task.output_dir = outputDir;
    task.output_files = [];
    task.startTime = Date.now();
    task.progress = 0;
    task.totalSize = '';

    const request = net.request({ method: 'GET', url: task._artlistAudioUrl });
    task._request = request;
    let settled = false;
    let timer = null;
    let outputPath = '';
    let tempPath = '';
    let stream = null;
    let receivedBytes = 0;
    const startedAt = Date.now();

    const cleanupTemp = () => {
        removeFileSafely(tempPath);
    };

    const finishError = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const activeStream = stream;
        if (activeStream) {
            activeStream.close(() => cleanupTemp());
        } else {
            cleanupTemp();
        }
        if (task._request === request) task._request = null;
        if (task._downloadStream === stream) task._downloadStream = null;
        if (task._tempFile === tempPath) task._tempFile = null;
        if (!task._cancelRequested) {
            task.status = 'failed';
            task.error_message = error.message || 'Artlist 音频下载失败';
            sendTaskUpdate(task);
        }
    };

    request.setHeader('User-Agent', ART_LIST_USER_AGENT);
    request.setHeader('Referer', 'https://artlist.io/');
    request.setHeader('Origin', 'https://artlist.io');
    request.setHeader('Accept', '*/*');
    request.on('redirect', (statusCode, method, redirectUrl) => {
        if (!isSafeArtlistAudioUrl(redirectUrl)) {
            request.abort();
            finishError(new Error('Artlist 音频重定向到了不受支持的地址'));
            return;
        }
        request.followRedirect();
    });
    request.on('response', (response) => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
            request.abort();
            finishError(new Error(`Artlist 音频请求失败（HTTP ${response.statusCode}）`));
            return;
        }

        const contentTypeHeader = response.headers['content-type'];
        const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : (contentTypeHeader || '');
        const contentLengthHeader = response.headers['content-length'];
        const contentLength = Number(Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader);
        const extension = guessArtlistExtension(task._artlistAudioUrl, contentType);
        outputPath = createUniqueArtlistOutputPath(task, extension);
        tempPath = `${outputPath}.part`;
        task._tempFile = tempPath;
        task.totalSize = Number.isFinite(contentLength) && contentLength > 0 ? formatBytes(contentLength) : '';

        try {
            stream = fs.createWriteStream(tempPath);
            task._downloadStream = stream;
        } catch (error) {
            finishError(error);
            return;
        }

        response.on('data', (chunk) => {
            if (settled || task._cancelRequested) return;
            receivedBytes += chunk.length;
            if (!stream.write(chunk)) response.pause();

            if (contentLength > 0) task.progress = Math.min(99.9, receivedBytes / contentLength * 100);
            const elapsedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.1);
            task.speed = `${formatBytes(receivedBytes / elapsedSeconds)}/s`;
            if (contentLength > 0) task.eta = formatEta((contentLength - receivedBytes) / (receivedBytes / elapsedSeconds));
            task.status = 'downloading';
            sendTaskUpdate(task);
        });
        stream.on('drain', () => response.resume());
        response.on('end', () => {
            if (settled || task._cancelRequested) {
                cleanupTemp();
                return;
            }
            stream.end(() => {
                try {
                    fs.renameSync(tempPath, outputPath);
                    recordTaskOutputFile(task, outputPath);
                    settled = true;
                    if (timer) clearTimeout(timer);
                    if (task._request === request) task._request = null;
                    if (task._downloadStream === stream) task._downloadStream = null;
                    if (task._tempFile === tempPath) task._tempFile = null;
                    task.progress = 100;
                    task.status = 'completed';
                    task.finishTime = Date.now();
                    const durationMs = Date.now() - task.startTime;
                    task.duration = `${Math.floor(durationMs / 60000).toString().padStart(2, '0')}:${Math.floor((durationMs % 60000) / 1000).toString().padStart(2, '0')}`;
                    task.format_summary = `Artlist 试听音频 · ${extension.toUpperCase()}`;
                    completedTasks.unshift({
                        task_id: task.task_id,
                        title: task.title,
                        artist: task.artist,
                        url: task.url,
                        thumbnail: task.thumbnail,
                        status: 'completed',
                        isArtlist: true,
                        format_id: task.format_id,
                        format_summary: task.format_summary,
                        totalSize: task.totalSize,
                        duration: task.duration,
                        finishTime: task.finishTime,
                        output_dir: task.output_dir,
                        output_files: task.output_files
                    });
                    saveTasks(completedTasks);
                    delete activeTasks[task.task_id];
                    sendTaskUpdate(task);
                } catch (error) {
                    finishError(error);
                }
            });
        });
        response.on('error', finishError);
        stream.on('error', finishError);
    });
    request.on('error', finishError);
    timer = setTimeout(() => {
        request.abort();
        finishError(new Error('Artlist 音频下载超时'));
    }, 10 * 60 * 1000);
    request.end();
}

function createUniqueMediaOutputPath(outputDir, rawBaseName, extension) {
    const baseName = sanitizeFileBase(rawBaseName).slice(0, 180);
    let candidate = path.join(outputDir, `${baseName}.${extension}`);
    let suffix = 1;
    while (fs.existsSync(candidate) || fs.existsSync(`${candidate}.part`)) {
        candidate = path.join(outputDir, `${baseName} (${suffix}).${extension}`);
        suffix += 1;
    }
    return candidate;
}

function downloadSingleMediaUrl(task, mediaUrl, {
    outputDir,
    baseName,
    fallbackExt = 'mp4',
    resolveExtension,
    recordTarget,
    onProgress
}) {
    return new Promise((resolve, reject) => {
        if (!isSafeXiaohongshuMediaUrl(mediaUrl)) {
            reject(new Error('小红书媒体地址无效或不受支持'));
            return;
        }

        const request = net.request({ method: 'GET', url: mediaUrl });
        task._request = request;
        let settled = false;
        let timer = null;
        let outputPath = '';
        let tempPath = '';
        let stream = null;
        let receivedBytes = 0;
        const startedAt = Date.now();

        const cleanupTemp = () => {
            removeFileSafely(tempPath);
        };

        const finishError = (error) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            const activeStream = stream;
            if (activeStream) {
                activeStream.close(() => cleanupTemp());
            } else {
                cleanupTemp();
            }
            if (task._request === request) task._request = null;
            if (task._downloadStream === stream) task._downloadStream = null;
            if (task._tempFile === tempPath) task._tempFile = null;
            reject(error);
        };

        request.setHeader('User-Agent', XHS_USER_AGENT);
        request.setHeader('Referer', XHS_REFERER);
        request.setHeader('Origin', XHS_ORIGIN);
        request.setHeader('Accept', '*/*');

        request.on('redirect', (statusCode, method, redirectUrl) => {
            const nextUrl = new URL(redirectUrl, mediaUrl).toString();
            if (!isSafeXiaohongshuMediaUrl(nextUrl)) {
                request.abort();
                finishError(new Error('小红书媒体重定向到了不受支持的地址'));
                return;
            }
            request.followRedirect();
        });

        request.on('response', (response) => {
            if (response.statusCode < 200 || response.statusCode >= 300) {
                request.abort();
                finishError(new Error(`媒体请求失败（HTTP ${response.statusCode}）`));
                return;
            }

            const contentTypeHeader = response.headers['content-type'];
            const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : (contentTypeHeader || '');
            const contentLengthHeader = response.headers['content-length'];
            const contentLength = Number(Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader);
            const extension = resolveExtension(mediaUrl, contentType, fallbackExt);
            outputPath = createUniqueMediaOutputPath(outputDir, baseName, extension);
            tempPath = `${outputPath}.part`;
            task._tempFile = tempPath;
            const totalSize = Number.isFinite(contentLength) && contentLength > 0 ? formatBytes(contentLength) : '';

            try {
                stream = fs.createWriteStream(tempPath);
                task._downloadStream = stream;
            } catch (error) {
                finishError(error);
                return;
            }

            response.on('data', (chunk) => {
                if (settled || task._cancelRequested) return;
                receivedBytes += chunk.length;
                if (!stream.write(chunk)) response.pause();

                const progress = contentLength > 0 ? Math.min(99.9, receivedBytes / contentLength * 100) : 0;
                const elapsedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.1);
                const speed = `${formatBytes(receivedBytes / elapsedSeconds)}/s`;
                const eta = contentLength > 0 ? formatEta((contentLength - receivedBytes) / (receivedBytes / elapsedSeconds)) : '';
                onProgress({ progress, speed, eta, totalSize: totalSize || formatBytes(receivedBytes) });
            });
            stream.on('drain', () => response.resume());

            response.on('end', () => {
                if (settled || task._cancelRequested) {
                    cleanupTemp();
                    finishError(new Error('已取消'));
                    return;
                }
                stream.end(() => {
                    try {
                        fs.renameSync(tempPath, outputPath);
                        recordTaskOutputFile(recordTarget, outputPath);
                        settled = true;
                        if (timer) clearTimeout(timer);
                        if (task._request === request) task._request = null;
                        if (task._downloadStream === stream) task._downloadStream = null;
                        if (task._tempFile === tempPath) task._tempFile = null;

                        const durationMs = Date.now() - startedAt;
                        const duration = `${Math.floor(durationMs / 60000).toString().padStart(2, '0')}:${Math.floor((durationMs % 60000) / 1000).toString().padStart(2, '0')}`;
                        resolve({
                            outputPath,
                            extension,
                            totalSize: totalSize || formatBytes(receivedBytes),
                            duration
                        });
                    } catch (error) {
                        finishError(error);
                    }
                });
            });

            response.on('error', finishError);
            stream.on('error', finishError);
        });

        request.on('error', finishError);
        timer = setTimeout(() => {
            request.abort();
            finishError(new Error('小红书媒体下载超时'));
        }, 10 * 60 * 1000);
        request.end();
    });
}

async function downloadDirectMediaUrls(task, urls, options) {
    const safeUrls = (Array.isArray(urls) ? urls : []).filter((url) => isSafeXiaohongshuMediaUrl(url));
    if (safeUrls.length === 0) {
        throw new Error('未找到可用的小红书媒体地址');
    }

    let lastError = null;
    for (const candidateUrl of safeUrls) {
        if (task._cancelRequested || task.status === 'cancelled') {
            throw new Error('已取消');
        }
        try {
            return await downloadSingleMediaUrl(task, candidateUrl, options);
        } catch (error) {
            lastError = error;
            if (task._cancelRequested || task.status === 'cancelled') {
                throw error;
            }
            log('WARN', `[Xiaohongshu] 候选地址下载失败，尝试备用地址: ${error.message}`);
        }
    }

    throw lastError || new Error('小红书媒体下载失败');
}

async function finalizeVideo(task, target = task) {
    if (task._transcodeMode === 'off') return '';
    const cancelled = () => task._cancelRequested || task.status === 'cancelled' || activeTasks[task.task_id] !== task;
    const files = target.output_files;
    if (!files?.length) throw new Error('未找到下载文件，无法检查编码');
    let summary = '';
    const originals = [];
    const onProgress = (label, percent) => {
        if (cancelled()) return;
        task.status = 'processing';
        task.processingLabel = label;
        target.progress = percent;
        target.speed = '';
        target.eta = '';
        sendTaskUpdate(task);
    };
    try {
        for (let i = 0; i < files.length; i++) {
            if (cancelled()) return '';
            const file = files[i];
            onProgress('检查视频编码', 0);
            const result = await convertVideo(file, {
                resources: RESOURCES_DIR,
                mode: task._transcodeMode,
                cancelled, onProgress,
                onProcess: child => { task._process = child; },
                log: (level, message) => log(level, '[转码] ' + message)
            });
            files[i] = result.file;
            if (result.keptOriginal) originals.push(file);
            if (result.summary) summary = result.summary;
        }
        files.push(...originals);
        target.totalSize = formatBytes(computeOutputFilesTotalBytes(files));
        return summary;
    } catch (err) {
        if (cancelled()) return '';
        log('ERROR', '[转码] ' + err.message);
        throw new Error('转码失败，已保留原文件。' + err.message);
    } finally {
        task.processingLabel = '';
        if (!cancelled() && task !== target) task.status = 'downloading';
    }
}

function collectDownloadedFiles(target, outputListFile) {
    // Windows 控制台可能用系统编码，优先使用 yt-dlp 写入的 UTF-8 文件清单。
    const paths = readOutputPathsFromFile(outputListFile);
    if (paths.length) {
        target.output_files = [];
        paths.forEach(p => recordTaskOutputFile(target, p));
    }
    cleanupOutputListFile(outputListFile);
}

async function downloadXiaohongshuSingle(task) {
    const outputDir = path.resolve(task._selectedOutputDir || task.output_dir || config.output_dir);
    fs.mkdirSync(outputDir, { recursive: true });
    task.output_dir = outputDir;
    task.output_files = [];
    task.startTime = Date.now();
    task.progress = 0;
    task.totalSize = '';
    task._cancelRequested = false;

    const selectedFormat = (task.formats || []).find((item) => item.format_id === task.format_id) || task.formats?.[0];
    const formatId = selectedFormat?.format_id || task.format_id;
    const urls = task._xiaohongshuStreams?.[formatId] || Object.values(task._xiaohongshuStreams || {})[0] || [];
    const fallbackExt = selectedFormat?.ext || 'mp4';

    try {
        const result = await downloadDirectMediaUrls(task, urls, {
            outputDir,
            baseName: task.title || '小红书笔记',
            fallbackExt,
            resolveExtension: guessXiaohongshuExtension,
            recordTarget: task,
            onProgress: ({ progress, speed, eta, totalSize }) => {
                if (task._cancelRequested) return;
                task.progress = progress;
                task.speed = speed;
                task.eta = eta;
                task.totalSize = totalSize;
                task.status = 'downloading';
                sendTaskUpdate(task);
            }
        });

        if (task._cancelRequested || task.status === 'cancelled') return;

        const summary = task._isXhsVideo ? await finalizeVideo(task) : '';
        if (task._cancelRequested || task.status === 'cancelled') return;
        task.progress = 100;
        task.status = 'completed';
        task.finishTime = Date.now();
        task.duration = result.duration;
        if (!summary) task.totalSize = result.totalSize;
        const label = selectedFormat?.resolution || '原格式';
        task.format_summary = summary ? '小红书 · ' + summary : `小红书 · ${label} · ${result.extension.toUpperCase()}`;

        completedTasks.unshift({
            task_id: task.task_id,
            title: task.title,
            url: task.url,
            thumbnail: task.thumbnail,
            status: 'completed',
            isXiaohongshu: true,
            format_id: task.format_id,
            format_summary: task.format_summary,
            totalSize: task.totalSize,
            duration: task.duration,
            finishTime: task.finishTime,
            output_dir: task.output_dir,
            output_files: task.output_files
        });
        saveTasks(completedTasks);
        delete activeTasks[task.task_id];
        sendTaskUpdate(task);
    } catch (error) {
        if (task._cancelRequested || task.status === 'cancelled') return;
        task.status = 'failed';
        task.error_message = error.message || '小红书下载失败';
        sendTaskUpdate(task);
    }
}

async function downloadXiaohongshuEntries(task) {
    const selectedEntries = (task.entries || []).filter((e) => e.selected);
    const outputDir = path.resolve(task._selectedOutputDir || task.output_dir || config.output_dir);
    fs.mkdirSync(outputDir, { recursive: true });
    task.output_dir = outputDir;
    task.startTime = Date.now();
    task._cancelRequested = false;
    task._cancelledProcessPid = 0;

    if (selectedEntries.length === 0) {
        task.status = 'failed';
        task.error_message = '请至少选择一个媒体文件';
        sendTaskUpdate(task);
        return;
    }

    selectedEntries.forEach((entry) => {
        entry.status = 'waiting';
        entry.progress = 0;
        entry.speed = '';
        entry.eta = '';
    });

    for (let index = 0; index < selectedEntries.length; index += 1) {
        if (task._cancelRequested || task.status === 'cancelled') {
            return;
        }

        const entry = selectedEntries[index];
        entry.status = 'downloading';
        entry.progress = 0;
        entry.output_dir = outputDir;
        entry.output_files = [];
        task.currentEntryIndex = index;
        task.currentEntryTitle = entry.title;
        sendTaskUpdate(task);

        const baseName = `${sanitizeFileBase(task.title)}_${String(index + 1).padStart(2, '0')}`;
        try {
            const result = await downloadDirectMediaUrls(task, entry._urls, {
                outputDir,
                baseName,
                fallbackExt: entry.ext || 'webp',
                resolveExtension: guessXiaohongshuExtension,
                recordTarget: entry,
                onProgress: ({ progress, speed, eta, totalSize }) => {
                    if (task._cancelRequested) return;
                    entry.progress = progress;
                    entry.speed = speed;
                    entry.eta = eta;
                    entry.totalSize = totalSize;
                    const totalProgress = selectedEntries.reduce((acc, item) => acc + (item.progress || 0), 0);
                    task.progress = Math.round(totalProgress / selectedEntries.length);
                    sendTaskUpdate(task);
                }
            });

            if (task._cancelRequested || task.status === 'cancelled') return;

            const summary = entry.kind === 'livephoto' ? await finalizeVideo(task, entry) : '';
            if (task._cancelRequested || task.status === 'cancelled') return;
            entry.status = 'completed';
            entry.progress = 100;
            entry.duration = result.duration;
            if (!summary) entry.totalSize = result.totalSize;
            entry.finishTime = Date.now();
        } catch (error) {
            if (task._cancelRequested || task.status === 'cancelled') return;
            log('ERROR', `[Xiaohongshu] 条目下载失败 (${entry.title}): ${error.message}`);
            entry.status = 'failed';
            entry.error_message = error.message || '下载失败';
        }
    }

    if (task._cancelRequested || task.status === 'cancelled') return;

    const completedEntries = selectedEntries.filter((entry) => entry.status === 'completed');
    if (completedEntries.length === 0) {
        task.status = 'failed';
        task.error_message = '选中内容全部下载失败';
        sendTaskUpdate(task);
        return;
    }

    const durationMs = Date.now() - task.startTime;
    task.duration = `${Math.floor(durationMs / 60000).toString().padStart(2, '0')}:${Math.floor((durationMs % 60000) / 1000).toString().padStart(2, '0')}`;
    task.status = 'completed';
    task.finishTime = Date.now();
    task.progress = 100;
    task.format_summary = `小红书图文 · ${completedEntries.length}/${selectedEntries.length} 个文件`;

    completedTasks.unshift({
        task_id: task.task_id,
        title: task.title,
        url: task.url,
        thumbnail: task.thumbnail,
        status: 'completed',
        format_summary: task.format_summary,
        duration: task.duration,
        finishTime: task.finishTime,
        isXiaohongshu: true,
        isMultiEntry: true,
        multiEntryUnit: '个媒体',
        output_dir: task.output_dir,
        entries: selectedEntries.map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            title: entry.title,
            thumbnail: entry.thumbnail,
            status: entry.status,
            totalSize: entry.totalSize,
            duration: entry.duration,
            finishTime: entry.finishTime,
            output_dir: entry.output_dir,
            output_files: entry.output_files
        }))
    });
    saveTasks(completedTasks);
    delete activeTasks[task.task_id];
    sendTaskUpdate(task);
}

async function resolveAria2Args(targetUrl) {
    if (config.multi_thread_download === false || !fs.existsSync(BUNDLED_ARIA2_EXE)) {
        return [];
    }

    try {
        const rawProxy = await session.defaultSession.resolveProxy(targetUrl);
        const proxyInfo = parseChromiumProxyString(rawProxy);
        if (!proxyInfo.supported) {
            log('INFO', `[Download] 当前为纯 SOCKS 代理，回退原生单连接下载`);
            return [];
        }

        const threads = [8, 16].includes(Number(config.download_threads))
            ? Number(config.download_threads)
            : 16;
        const aria2Args = buildAria2DownloaderArgs({
            connections: threads,
            proxyUrl: proxyInfo.proxyUrl
        });
        log('INFO', `[Download] 已启用 aria2c ${threads} 线程加速 (${proxyInfo.mode})`);
        return aria2Args;
    } catch (error) {
        log('WARN', `[Download] 代理检测异常，跳过 aria2c: ${error.message}`);
        return [];
    }
}

function applyProgressLineToTarget(task, target, line, onUpdated) {
    const aria2Progress = parseAria2ProgressLine(line);
    if (aria2Progress) {
        if (task._cancelRequested) return true;
        target.progress = aria2Progress.progress;
        target.status = 'downloading';
        if (aria2Progress.totalSize) target.totalSize = aria2Progress.totalSize;
        if (aria2Progress.speed) target.speed = aria2Progress.speed;
        if (aria2Progress.eta) target.eta = aria2Progress.eta;
        onUpdated();
        return true;
    }

    const match = line.match(/\[download\]\s+([\d.]+)%/);
    if (match) {
        if (task._cancelRequested) return true;
        target.progress = parseFloat(match[1]);
        target.status = 'downloading';

        const sizeMatch = line.match(/of\s+~?([\d\.]+[KMG]iB)/);
        if (sizeMatch) target.totalSize = sizeMatch[1];

        const speedMatch = line.match(/at\s+([^\s]+)/);
        if (speedMatch) target.speed = speedMatch[1];

        const etaMatch = line.match(/ETA\s+([^\s]+)/);
        if (etaMatch) target.eta = etaMatch[1];

        onUpdated();
        return true;
    }

    return false;
}

async function downloadVideo(task) {
    if (task.isArtlist) {
        downloadArtlistAudio(task);
        return;
    }
    if (task.isXiaohongshu) {
        downloadXiaohongshuSingle(task);
        return;
    }

    const outputDir = path.resolve(task._selectedOutputDir || task.output_dir || config.output_dir);
    fs.mkdirSync(outputDir, { recursive: true });
    const preferredContainer = getPreferredContainer(task);
    const selectedRenditionUrl = task._renditionUrls?.[task.format_id];
    const targetDownloadUrl = selectedRenditionUrl || task._downloadUrl || task.url;
    const formatStr = selectedRenditionUrl
        ? 'best/bestvideo+bestaudio'
        : buildDownloadFormatSelector(task, preferredContainer);
    const outputTemplate = createUniqueOutputTemplate(task.title, preferredContainer, outputDir);
    const outputListFile = createOutputListFilePath(task.task_id, 'video');
    task._outputListFile = outputListFile;
    task.startTime = Date.now();
    task.output_dir = outputDir;
    task.output_files = [];
    task._cancelRequested = false;
    task._cancelledProcessPid = 0;

    const args = buildDownloadArgs({
        url: targetDownloadUrl, format: formatStr, outputTemplate, outputListFile,
        container: preferredContainer,
        runtime: getPreferredJsRuntime(),
        cookieBrowser: !task._skipCookies && config.cookie_source === 'browser' && config.cookie_browser,
        cookieFile: !task._skipCookies && resolveActiveCookieFile(),
        aria2Args: await resolveAria2Args(targetDownloadUrl),
        referer: task._referer || ''
    });
    if (!activeTasks[task.task_id] || task._cancelRequested || task.status === 'cancelled') {
        return;
    }

    const proc = spawn(getYtdlpExePath(), args, { env: getChildProcessEnv(), windowsHide: true });
    task._process = proc;
    let stderrOutput = '';

    const outputParser = createYtdlpOutputParser(task, (line) => {
        if (/^\[(?:Merger|VideoRemuxer|ExtractAudio|EmbedThumbnail|Fixup[^\]]*)\]/.test(line.trim())) {
            if (!task._cancelRequested && task.status !== 'processing') {
                task.status = 'processing';
                task.progress = 100;
                task.speed = '';
                task.eta = '';
                sendTaskUpdate(task);
            }
            return;
        }

        applyProgressLineToTarget(task, task, line, () => sendTaskUpdate(task));
    });
    proc.stdout.on('data', (data) => {
        outputParser.push(data.toString());
    });

    proc.stderr.on('data', (data) => {
        const text = data.toString();
        stderrOutput += text;
        text.split(/[\r\n]+/).forEach((line) => {
            if (line) applyProgressLineToTarget(task, task, line, () => sendTaskUpdate(task));
        });
        console.error('yt-dlp stderr:', text);
    });

    proc.on('close', async (code) => {
        outputParser.flush();
        collectDownloadedFiles(task, outputListFile);
        if (task._outputListFile === outputListFile) {
            task._outputListFile = '';
        }
        if (task._process === proc) {
            task._process = null;
        }

        if (task._cancelRequested || task.status === 'cancelled' || task._cancelledProcessPid === proc.pid) {
            return;
        }

        if (code === 0) {
            try {
                task.format_summary = await finalizeVideo(task) || getFormatSummary(task);
            } catch (err) {
                task.status = 'failed';
                task.error_message = err.message;
                sendTaskUpdate(task);
                return;
            }
            if (task._cancelRequested || task.status === 'cancelled') return;
            task.status = 'completed';
            task.progress = 100;

            const realBytes = computeOutputFilesTotalBytes(task.output_files);
            if (realBytes > 0) {
                task.totalSize = formatBytes(realBytes);
            }

            // Calculate Duration
            const durationMs = Date.now() - (task.startTime || Date.now());
            const minutes = Math.floor(durationMs / 60000);
            const seconds = Math.floor((durationMs % 60000) / 1000);
            task.duration = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
            task.finishTime = Date.now();


            // 添加到已完成列表
            completedTasks.unshift({
                task_id: task.task_id,
                title: task.title,
                url: task.url,
                thumbnail: task.thumbnail,
                status: 'completed',
                format_id: task.format_id,
                format_summary: task.format_summary,
                totalSize: task.totalSize,
                duration: task.duration,
                finishTime: task.finishTime,
                output_dir: task.output_dir,
                output_files: task.output_files
            });
            saveTasks(completedTasks);
        } else if (task.status !== 'cancelled') {
            task.status = 'failed';
            task.error_message = normalizeYtdlpErrorMessage(stderrOutput || '下载失败', task);
        } else {
            return;
        }

        delete activeTasks[task.task_id];
        sendTaskUpdate(task);
    });
}

// Behance 多视频下载
function downloadBehanceVideos(task) {
    const selectedEntries = task.entries.filter(e => e.selected);
    const outputDir = path.resolve(task._selectedOutputDir || task.output_dir || config.output_dir);
    fs.mkdirSync(outputDir, { recursive: true });
    task.output_dir = outputDir;
    if (selectedEntries.length === 0) {
        task.status = 'completed';
        task.finishTime = new Date().toISOString();
        sendTaskUpdate(task);
        return;
    }

    // 初始化选中的 entry 状态
    task._cancelRequested = false;
    task._cancelledProcessPid = 0;
    selectedEntries.forEach(e => {
        e.status = 'waiting';
        e.progress = 0;
    });

    let currentIndex = 0;

    async function downloadNextEntry() {
        if (task._cancelRequested || task.status === 'cancelled') {
            return;
        }

        if (currentIndex >= selectedEntries.length) {
            const completedEntries = selectedEntries.filter(e => e.status === 'completed');
            if (completedEntries.length === 0) {
                task.status = 'failed';
                task.error_message = '选中视频全部下载失败';
                sendTaskUpdate(task);
                return;
            }

            const totalRealBytes = computeOutputFilesTotalBytes(selectedEntries.flatMap((e) => e.output_files || []));
            if (totalRealBytes > 0) {
                task.totalSize = formatBytes(totalRealBytes);
            }

            // 全部或部分下载完成
            task.status = 'completed';
            task.finishTime = new Date().toISOString();
            task.progress = 100;
            sendTaskUpdate(task);

            // 添加到已完成列表（保存完整 entries 数据）
            completedTasks.unshift({
                task_id: task.task_id,
                title: task.title,
                url: task.url,
                thumbnail: task.thumbnail,
                status: 'completed',
                format_summary: '多视频下载',
                totalSize: task.totalSize,
                finishTime: task.finishTime,
                isBehance: true,
                videoCount: selectedEntries.length,
                output_dir: task.output_dir,
                entries: selectedEntries.map(e => ({
                    id: e.id,
                    title: e.title,
                    thumbnail: e.thumbnail,
                    status: e.status,
                    totalSize: e.totalSize,
                    duration: e.duration,
                    finishTime: e.finishTime,
                    output_dir: e.output_dir,
                    output_files: e.output_files
                }))
            });
            saveTasks(completedTasks);
            delete activeTasks[task.task_id];
            return;
        }

        const entry = selectedEntries[currentIndex];
        entry.status = 'downloading';
        entry.progress = 0;
        entry.startTime = Date.now(); // 记录开始时间

        task.currentEntryIndex = currentIndex;
        task.currentEntryTitle = entry.title;
        // 使用 entry 进度的加权平均
        const totalProgress = selectedEntries.reduce((acc, e) => acc + (e.progress || 0), 0);
        task.progress = Math.round(totalProgress / selectedEntries.length);
        sendTaskUpdate(task);

        log('INFO', `[Behance] 下载视频 ${currentIndex + 1}/${selectedEntries.length}: ${entry.title}`);

        // 构建下载参数（支持 Adobe 原生直链分段映射与内嵌视频 Referer 透传）
        const selectedEntryRenditionUrl = entry._renditionUrls?.[entry.format_id];
        const entryTargetUrl = selectedEntryRenditionUrl || entry.url;
        let formatStr = selectedEntryRenditionUrl
            ? 'best/bestvideo+bestaudio'
            : (entry.format_id || 'bestvideo+bestaudio/best');
        if (!selectedEntryRenditionUrl && /^\d+$/.test(formatStr)) {
            formatStr = `${formatStr}+bestaudio/best`;
        }

        const outputTemplate = createUniqueOutputTemplate(`${entry.title}_${currentIndex + 1}`, 'mp4', outputDir);
        const outputListFile = createOutputListFilePath(task.task_id, `e${currentIndex}`);
        task._outputListFile = outputListFile;
        entry.output_dir = outputDir;
        entry.output_files = [];
        const args = buildDownloadArgs({
            url: entryTargetUrl, format: formatStr, outputTemplate, outputListFile,
            embedThumbnail: true,
            runtime: getPreferredJsRuntime(),
            cookieFile: resolveActiveCookieFile(),
            aria2Args: await resolveAria2Args(entryTargetUrl),
            referer: entry.referer || task.url || ''
        });
        if (!activeTasks[task.task_id] || task._cancelRequested || task.status === 'cancelled') {
            return;
        }

        const proc = spawn(getYtdlpExePath(), args, { env: getChildProcessEnv(), windowsHide: true });
        task._process = proc;
        task._cancelledProcessPid = 0;
        let stderrOutput = '';

        const updateBehanceEntryProgress = () => {
            const totalProgress = selectedEntries.reduce((acc, e) => acc + (e.progress || 0), 0);
            task.progress = Math.round(totalProgress / selectedEntries.length);
            sendTaskUpdate(task);
        };

        const outputParser = createYtdlpOutputParser(entry, (line) => {
            if (applyProgressLineToTarget(task, entry, line, updateBehanceEntryProgress)) {
                return;
            }
            const progressMatch = line.match(/(\d+\.?\d*)%/);
            if (progressMatch) {
                if (task._cancelRequested) return;
                entry.progress = parseFloat(progressMatch[1]);
                updateBehanceEntryProgress();
            }
        });
        proc.stdout.on('data', (data) => {
            outputParser.push(data.toString());
        });

        proc.stderr.on('data', (data) => {
            const line = data.toString();
            stderrOutput += line;
            line.split(/[\r\n]+/).forEach((part) => {
                if (part) applyProgressLineToTarget(task, entry, part, updateBehanceEntryProgress);
            });
            if (line.includes('ERROR')) {
                log('ERROR', `[Behance] ${entry.title}: ${line}`);
            }
        });

        proc.on('close', async (code) => {
            outputParser.flush();
            collectDownloadedFiles(entry, outputListFile);
            if (task._outputListFile === outputListFile) {
                task._outputListFile = '';
            }
            if (task._process === proc) {
                task._process = null;
            }

            if (task._cancelRequested || task.status === 'cancelled' || task._cancelledProcessPid === proc.pid) {
                return;
            }

            if (code === 0) {
                try {
                    await finalizeVideo(task, entry);
                } catch (err) {
                    entry.status = 'failed';
                    entry.error_message = err.message;
                    currentIndex++;
                    downloadNextEntry();
                    return;
                }
                if (task._cancelRequested || task.status === 'cancelled') return;
                log('INFO', `[Behance] 完成下载: ${entry.title}`);
                entry.status = 'completed';
                entry.progress = 100;
                const entryRealBytes = computeOutputFilesTotalBytes(entry.output_files);
                if (entryRealBytes > 0) {
                    entry.totalSize = formatBytes(entryRealBytes);
                }
                // 计算耗时
                const durationMs = Date.now() - (entry.startTime || Date.now());
                const minutes = Math.floor(durationMs / 60000);
                const seconds = Math.floor((durationMs % 60000) / 1000);
                entry.duration = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
                entry.finishTime = new Date().toISOString();
                currentIndex++;
                downloadNextEntry();
            } else if (task.status !== 'cancelled') {
                log('ERROR', `[Behance] 下载失败: ${entry.title}`);
                entry.status = 'failed';
                entry.error_message = normalizeYtdlpErrorMessage(stderrOutput || '下载失败', task);
                currentIndex++;
                downloadNextEntry();
            }
        });
    }

    downloadNextEntry();
}

function formatBytes(bytes) {
    if (!bytes) return '未知';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (bytes >= 1024 && i < units.length - 1) {
        bytes /= 1024;
        i++;
    }
    return `${bytes.toFixed(1)} ${units[i]}`;
}
