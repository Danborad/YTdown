const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDownloadArgs } = require('../lib/ytdlp_args');
const { buildAria2DownloaderArgs } = require('../lib/aria2_helper');

const base = {
    url: 'https://www.bilibili.com/video/BV1Zs411P7Bi/?p=1&from=search',
    format: 'bestvideo+bestaudio/best',
    outputTemplate: 'video.%(ext)s',
    outputListFile: 'result.txt'
};
const cookieFile = 'test directory/cookies.txt';

for (const accelerated of [true, false]) {
    for (const mode of ['file', 'browser', 'none']) {
        test(`cookie=${mode}, aria2=${accelerated}`, () => {
            const aria2Args = accelerated ? buildAria2DownloaderArgs() : [];
            const args = buildDownloadArgs({
                ...base, aria2Args,
                cookieFile: mode !== 'none' && cookieFile,
                cookieBrowser: mode === 'browser' && 'edge'
            });
            const start = args.indexOf('--remux-video');
            const cookies = mode === 'file' ? ['--cookies', cookieFile]
                : mode === 'browser' ? ['--cookies-from-browser', 'edge'] : [];
            assert.deepEqual(args.slice(start), [
                '--remux-video', 'mp4', ...cookies,
                '--concurrent-fragments', '8', '--throttled-rate', '100K',
                ...aria2Args, '--', base.url
            ]);
            assert.equal(args.filter(arg => arg === base.url).length, 1);
        });
    }
}

test('multi-entry thumbnail and file options stay separate', () => {
    const args = buildDownloadArgs({ ...base, cookieFile, embedThumbnail: true });
    assert.ok(args.includes('--embed-thumbnail'));
    assert.equal(args[args.indexOf('--cookies') + 1], cookieFile);
    assert.deepEqual(args.slice(-2), ['--', base.url]);
});

test('other containers keep their merge format without MP4 remux', () => {
    const args = buildDownloadArgs({ ...base, container: 'mkv', runtime: 'node' });
    assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mkv');
    assert.equal(args[args.indexOf('--js-runtimes') + 1], 'node');
    assert.ok(!args.includes('--remux-video'));
});
