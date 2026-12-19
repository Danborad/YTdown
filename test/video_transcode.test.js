const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { convertVideo } = require('../lib/video_transcode');

const resources = path.resolve(__dirname, '..');
function fixture(t, name, codec, audio, size = '640x360') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-video-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, name);
    const args = ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=' + size + ':rate=24'];
    if (audio) args.push('-f', 'lavfi', '-i', 'sine', '-c:a', audio);
    if (codec === 'libx265') args.push('-x265-params', 'log-level=error:pools=2', '-preset', 'ultrafast');
    execFileSync(path.join(resources, 'ffmpeg.exe'), [...args, '-c:v', codec, '-t', '0.5', file]);
    return file;
}

function verify(file, width, height, audio = true) {
    const raw = execFileSync(require.resolve('@ffprobe-installer/win32-x64/ffprobe.exe'), [
        '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file
    ]);
    const { streams, format } = JSON.parse(raw);
    assert.match(format.format_name, /mp4/);
    assert.equal(streams[0].codec_name, 'h264');
    assert.equal(streams[0].width, width);
    assert.equal(streams[0].height, height);
    assert.equal(streams[0].nb_frames, '12');
    assert.equal(streams[1]?.codec_name, audio ? 'aac' : undefined);
    execFileSync(path.join(resources, 'ffmpeg.exe'), ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-']);
}

test('HEVC MKV to 4K H.264 MP4 with automatic encoder selection', async t => {
    const input = fixture(t, '原画 测试.mkv', 'libx265', 'aac', '3840x2160');
    const out = await convertVideo(input, { resources });
    t.diagnostic(out.encoder);
    assert.equal(fs.existsSync(input), false);
    verify(out.file, 3840, 2160);
});

test('H.264 MKV remux, no overwrite of a different MP4', async t => {
    const input = fixture(t, 'clip.mkv', 'libx264', 'aac');
    const existing = path.join(path.dirname(input), 'clip.mp4');
    fs.writeFileSync(existing, 'keep');
    const out = await convertVideo(input, { resources });
    assert.equal(out.encoder, 'copy');
    assert.equal(fs.readFileSync(existing, 'utf8'), 'keep');
    verify(out.file, 640, 360);
    const bytes = fs.readFileSync(out.file);
    assert.equal((await convertVideo(out.file, { resources })).encoder, 'skip');
    assert.deepEqual(fs.readFileSync(out.file), bytes);
});

test('CPU, silent HEVC MP4, same filename', async t => {
    const input = fixture(t, 'clip.mp4', 'libx265');
    const out = await convertVideo(input, { resources, mode: 'cpu' });
    assert.equal(out.encoder, 'libx264');
    assert.equal(input, out.file);
    verify(input, 640, 360, false);
});

test('VP9 and Opus WebM, hardware unavailable, falls back to CPU', async t => {
    const input = fixture(t, 'clip.webm', 'libvpx-vp9', 'libopus');
    const out = await convertVideo(input, {
        resources,
        onProcess(child) {
            if (child?.spawnargs.some(s => /^h264_(nvenc|amf|qsv)$/.test(s))) child.kill();
        }
    });
    assert.equal(out.encoder, 'libx264');
    verify(out.file, 640, 360);
});

test('off and cancellation leave original intact, no partial output', async t => {
    const input = fixture(t, 'clip.mp4', 'libx265', 'aac');
    const bytes = fs.readFileSync(input);
    await convertVideo(input, { resources, mode: 'off', onProcess() { assert.fail('should not start'); } });
    let cancelled = false;
    await assert.rejects(convertVideo(input, {
        resources, mode: 'cpu', cancelled: () => cancelled,
        onProcess(child) {
            if (child?.spawnargs.includes('libx264')) {
                cancelled = true;
                child.kill();
            }
        }
    }), /已取消/);
    assert.deepEqual(fs.readFileSync(input), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(input)), ['clip.mp4']);
});
