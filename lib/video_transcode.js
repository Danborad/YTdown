const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { spawn } = require('child_process');

const ENCODERS = [
    { name: 'h264_nvenc', label: 'NVIDIA NVENC', options: ['-preset', 'p5', '-rc', 'vbr', '-cq', '18', '-b:v', '0'] },
    { name: 'h264_qsv', label: 'Intel QSV', options: ['-preset', 'medium', '-global_quality', '18'] },
    { name: 'h264_amf', label: 'AMD AMF', options: ['-quality', 'quality', '-rc', 'cqp', '-qp_i', '18', '-qp_p', '20'] }
];
const CPU = { name: 'libx264', label: 'CPU', options: ['-preset', 'medium', '-crf', '18'] };
const COPY = { name: 'copy', label: '封装 MP4', options: [] };
const available = new Map();

function checkCancelled(ctx) {
    if (ctx.cancelled()) throw new Error('已取消');
}

function run(ctx, exe, args, onProgress, timeout = 0) {
    checkCancelled(ctx);
    return new Promise((resolve, reject) => {
        const bundled = path.join(ctx.resources, exe);
        const executable = exe === 'ffprobe.exe' && !fs.existsSync(bundled)
            ? path.join(ctx.resources, 'node_modules', '@ffprobe-installer', 'win32-x64', exe)
            : bundled;
        const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        ctx.onProcess(child);
        const timer = timeout ? setTimeout(() => child.kill(), timeout) : null;
        let stdout = '', stderr = '', startError;
        child.on('error', err => { startError = err; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
        child.stdout.setEncoding('utf8').on('data', chunk => {
            stdout += chunk;
            if (!onProgress) return;
            const lines = stdout.split(/\r?\n/);
            stdout = lines.pop();
            for (const line of lines) {
                if (line.startsWith('out_time_us=')) onProgress(Number(line.slice(12)) / 1e6);
            }
        });
        child.once('close', code => {
            clearTimeout(timer);
            ctx.onProcess(null);
            if (ctx.cancelled()) reject(new Error('已取消'));
            else if (code !== 0) reject(startError || new Error(stderr.trim() || exe + ' 退出码 ' + code));
            else resolve(stdout);
        });
    });
}

async function probe(ctx, file) {
    const raw = await run(ctx, 'ffprobe.exe', [
        '-v', 'error', '-show_entries',
        'stream=index,codec_type,codec_name,width,height,color_transfer:stream_disposition=attached_pic:format=duration,format_name',
        '-of', 'json', file
    ], null, 30000);
    const { streams, format } = JSON.parse(raw);
    const videos = streams.filter(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const audio = streams.filter(s => s.codec_type === 'audio');
    const covers = streams.filter(s => s.disposition?.attached_pic && ['mjpeg', 'png'].includes(s.codec_name));
    const video = videos[0];
    return {
        video, audio, covers, duration: Number(format.duration),
        mp4: format.format_name.split(',').includes('mp4'),
        extraTracks: streams.length > 1 + audio.length + covers.length,
        hdr: ['smpte2084', 'arib-std-b67'].includes(video?.color_transfer)
    };
}

// 编码器在编译列表中出现不代表当前机器的驱动和硬件能用。每次启动后按需试编码。
async function supports(ctx, encoder) {
    if (!available.has(encoder.name)) {
        ctx.onProgress('检测显卡 · ' + encoder.label, 0);
        try {
            await run(ctx, 'ffmpeg.exe', [
                '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=size=640x360:rate=30',
                '-frames:v', '3', '-c:v', encoder.name, ...encoder.options, '-f', 'null', '-'
            ], null, 10000);
            available.set(encoder.name, true);
        } catch (err) {
            checkCancelled(ctx);
            available.set(encoder.name, false);
        }
        ctx.log('INFO', encoder.label + (available.get(encoder.name) ? ' 可用' : ' 不可用'));
    }
    return available.get(encoder.name);
}

function encodeArgs(input, output, media, encoder) {
    const { video, audio, covers, hdr } = media;
    const args = ['-v', 'error', '-nostdin', '-n', '-xerror', '-nostats', '-progress', 'pipe:1',
        '-noautorotate', '-i', input, '-map', '0:' + video.index, '-map', '0:a?',
        '-c:v:0', encoder.name, ...encoder.options];
    if (encoder !== COPY) {
        if (hdr) {
            args.push('-filter:v:0', 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=2,zscale=t=bt709:m=bt709:r=tv');
        }
        // 不缩放、不裁剪。奇数宽高不能使用 4:2:0。
        args.push('-pix_fmt:v:0', video.width % 2 || video.height % 2 ? 'yuv444p' : 'yuv420p', '-fps_mode:v:0', 'passthrough');
    }
    audio.forEach((track, i) => {
        if (track.codec_name === 'aac') args.push('-c:a:' + i, 'copy');
        else args.push('-c:a:' + i, 'aac', '-b:a:' + i, '192k');
    });
    covers.forEach((cover, i) => args.push('-map', '0:' + cover.index, '-c:v:' + (i + 1), 'copy', '-disposition:v:' + (i + 1), 'attached_pic'));
    return [...args, '-movflags', '+faststart', '-f', 'mp4', output];
}

function validate(media, result) {
    const { width, height } = media.video;
    if (!result.mp4 || result.video?.codec_name !== 'h264' ||
        result.video.width !== width || result.video.height !== height ||
        result.audio.length !== media.audio.length || result.audio.some(a => a.codec_name !== 'aac') ||
        result.covers.length !== media.covers.length ||
        (media.duration > 0 && !(result.duration >= media.duration - 0.5))) {
        throw new Error('输出文件的编码、尺寸、音轨或时长校验失败');
    }
}

function publish(ctx, input, temp, keep) {
    const { dir, name, ext } = path.parse(input);
    if (!keep && ext.toLowerCase() === '.mp4') {
        fs.renameSync(temp, input);
        return input;
    }
    let dest = path.join(dir, name + '.mp4');
    for (let i = 1; fs.existsSync(dest); i++) dest = path.join(dir, name + ' (' + i + ').mp4');
    fs.renameSync(temp, dest);
    if (!keep) {
        try { fs.unlinkSync(input); }
        catch (err) { ctx.log('WARN', '已输出 MP4，原文件未清理 ' + err.message); }
    }
    return dest;
}

async function convertVideo(input, options) {
    const ctx = { cancelled: () => false, onProgress() {}, onProcess() {}, log() {}, ...options };
    if (ctx.mode === 'off') return { file: input };
    const media = await probe(ctx, input);
    const { video, audio } = media;
    if (!video) return { file: input };
    const summary = video.width + '×' + video.height + ' · H.264 MP4';
    const copyVideo = video.codec_name === 'h264';
    if (copyVideo && media.mp4 && path.extname(input).toLowerCase() === '.mp4' && audio.every(a => a.codec_name === 'aac')) {
        return { file: input, summary, encoder: 'skip' };
    }
    const odd = video.width % 2 || video.height % 2;
    const candidates = copyVideo ? [COPY] : ctx.mode === 'cpu' || odd ? [CPU] : [...ENCODERS, CPU];
    const temp = path.join(path.dirname(input), '.yt-' + randomUUID() + '.part');
    for (const encoder of candidates) {
        checkCancelled(ctx);
        if (ENCODERS.includes(encoder) && !await supports(ctx, encoder)) continue;
        const label = copyVideo ? '封装 MP4' : '转码 · ' + encoder.label;
        ctx.onProgress(label, 0);
        ctx.log('INFO', label + ' · ' + summary);
        try {
            await run(ctx, 'ffmpeg.exe', encodeArgs(input, temp, media, encoder), seconds => {
                if (media.duration > 0 && Number.isFinite(seconds)) {
                    ctx.onProgress(label, Math.max(0, Math.min(99, Math.floor(seconds * 100 / media.duration))));
                }
            });
            validate(media, await probe(ctx, temp));
        } catch (err) {
            fs.rmSync(temp, { force: true });
            checkCancelled(ctx);
            if (encoder === CPU || encoder === COPY) throw err;
            ctx.log('WARN', encoder.label + ' 编码失败，尝试下一种编码器。' + err.message);
            continue;
        }
        try {
            checkCancelled(ctx);
            const keep = media.extraTracks || media.hdr;
            const file = publish(ctx, input, temp, keep);
            if (keep) ctx.log('INFO', '已另外保留含 HDR 或附加轨道的原文件');
            return { file, summary, encoder: encoder.name, keptOriginal: keep };
        } finally {
            if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
        }
    }
}

module.exports = { convertVideo };
