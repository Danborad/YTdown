const YTDLP_OUTPUT_MARKER = '__YTDLP_FILE__:';

function buildDownloadArgs({
    url, format, outputTemplate, outputListFile, container = 'mp4',
    embedThumbnail = false, runtime, cookieBrowser, cookieFile, aria2Args = [], referer = ''
}) {
    const args = [
        '--format', format,
        '--output', outputTemplate,
        '--no-playlist', '--no-cache-dir', '--no-update',
        '--no-simulate', '--progress', '--newline',
        '--print', `after_move:${YTDLP_OUTPUT_MARKER}%(filepath)s`,
        '--print-to-file', 'after_move:%(filepath)s', outputListFile,
        '--merge-output-format', container
    ];
    if (container === 'mp4') args.push('--remux-video', 'mp4');
    if (embedThumbnail) args.push('--embed-thumbnail');
    if (runtime) args.push('--js-runtimes', runtime);
    if (cookieBrowser) args.push('--cookies-from-browser', cookieBrowser);
    else if (cookieFile) args.push('--cookies', cookieFile);
    if (referer) args.push('--referer', referer);

    // 保持选项和值成对追加，最后才放入唯一的下载地址。
    args.push('--concurrent-fragments', '8', '--throttled-rate', '100K', ...aria2Args);
    args.push('--', url);
    return args;
}

module.exports = { buildDownloadArgs, YTDLP_OUTPUT_MARKER };
