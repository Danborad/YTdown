function parseChromiumProxyString(proxyStr) {
    const raw = String(proxyStr || '').trim();
    if (!raw) {
        return { supported: true, mode: 'direct', proxyUrl: '' };
    }

    const directives = raw
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean);

    let sawSocksOnly = false;
    for (const directive of directives) {
        if (/^DIRECT$/i.test(directive)) {
            return { supported: true, mode: 'direct', proxyUrl: '' };
        }

        const proxyMatch = directive.match(/^PROXY\s+([^\s;]+)$/i);
        if (proxyMatch) {
            return { supported: true, mode: 'http-proxy', proxyUrl: `http://${proxyMatch[1]}` };
        }

        const httpsMatch = directive.match(/^HTTPS\s+([^\s;]+)$/i);
        if (httpsMatch) {
            return { supported: true, mode: 'http-proxy', proxyUrl: `https://${httpsMatch[1]}` };
        }

        if (/^SOCKS/i.test(directive)) {
            sawSocksOnly = true;
        }
    }

    if (sawSocksOnly) {
        return { supported: false, mode: 'socks-fallback', proxyUrl: '' };
    }

    return { supported: true, mode: 'direct', proxyUrl: '' };
}

function buildAria2DownloaderArgs({ connections = 16, proxyUrl = '' } = {}) {
    const numeric = Number.parseInt(connections, 10);
    const n = Number.isFinite(numeric) ? Math.min(16, Math.max(1, numeric)) : 16;

    const aria2Flags = [
        '-x', String(n),
        '-s', String(n),
        '-k', '1M',
        '--min-split-size=1M',
        '--file-allocation=none',
        '--summary-interval=1',
        '--console-log-level=warn',
        '--show-console-readout=true',
        '--retry-wait=2',
        '--max-tries=5'
    ];

    const cleanProxy = String(proxyUrl || '').trim();
    if (cleanProxy) {
        aria2Flags.push(`--all-proxy=${cleanProxy}`);
    }

    return [
        '--downloader', 'http:aria2c',
        '--downloader', 'https:aria2c',
        '--downloader-args', `aria2c:${aria2Flags.join(' ')}`
    ];
}

function formatAria2Eta(rawEta) {
    const text = String(rawEta || '').trim().toLowerCase();
    if (!text) return '';

    const hours = Number((text.match(/(\d+)h/) || [])[1] || 0);
    const minutes = Number((text.match(/(\d+)m/) || [])[1] || 0);
    const seconds = Number((text.match(/(\d+)s/) || [])[1] || 0);
    if (!hours && !minutes && !seconds && !/^0+s$/.test(text)) {
        return text;
    }

    const totalSeconds = hours * 3600 + minutes * 60 + seconds;
    const hh = Math.floor(totalSeconds / 3600);
    const mm = Math.floor((totalSeconds % 3600) / 60);
    const ss = totalSeconds % 60;

    if (hh > 0) {
        return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    }
    return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function parseAria2ProgressLine(line) {
    const text = String(line || '').trim();
    if (!text.startsWith('[#')) return null;

    const sizeMatch = text.match(/\/([0-9.]+[A-Za-z]+)\((\d+(?:\.\d+)?)%\)/);
    if (!sizeMatch) return null;

    const totalSize = sizeMatch[1];
    const progress = Number.parseFloat(sizeMatch[2]);
    if (!Number.isFinite(progress)) return null;

    const speedMatch = text.match(/DL:([0-9.]+[A-Za-z]+(?:\/s)?)/i);
    let speed = '';
    if (speedMatch) {
        speed = speedMatch[1].toLowerCase().endsWith('/s')
            ? speedMatch[1]
            : `${speedMatch[1]}/s`;
    }

    const etaMatch = text.match(/ETA:([0-9hms]+)/i);
    const eta = etaMatch ? formatAria2Eta(etaMatch[1]) : '';

    return {
        progress,
        totalSize,
        speed,
        eta
    };
}

module.exports = {
    parseChromiumProxyString,
    buildAria2DownloaderArgs,
    formatAria2Eta,
    parseAria2ProgressLine
};
