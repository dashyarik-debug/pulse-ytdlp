const http = require('http');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 10000;
const CACHE_DIR = '/tmp/ytdlp-cache';
const COOKIES_PATH = '/etc/secrets/cookies.txt';
fs.mkdirSync(CACHE_DIR, { recursive: true });

const BAD_WORDS = /\b(cover|кавер|remix|ремикс|live|концерт|unplugged|acoustic|акустик|slowed|sped\s*up|nightcore|instrumental|минусовка|karaoke|караоке|demo|radio\s*edit)\b/i;

function buildYoutubeWatchUrl(id) {
  const u = new URL('https://youtube.com');
  u.pathname = '/watch';
  u.searchParams.set('v', id);
  return u.toString();
}

function getCookieArgs() {
  if (fs.existsSync(COOKIES_PATH)) {
    const tmpCookies = '/tmp/yt-cookies.txt';
    try {
      fs.copyFileSync(COOKIES_PATH, tmpCookies);
      return ['--cookies', tmpCookies];
    } catch {
      return ['--cookies', COOKIES_PATH];
    }
  }
  return [];
}

function runYtDlpJson(query) {
  return new Promise((resolve) => {
    execFile(
      'yt-dlp',
      [
        ...getCookieArgs(), '--js-runtimes', 'node',
        '--dump-single-json',
        '--flat-playlist',
        '--no-warnings',
        '--extractor-args', 'youtube:player_client=tv_embedded,web_music,android_vr',
        query,
      ],
      { timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err || !stdout) {
          if (stderr) console.error('yt-dlp search error:', stderr.slice(0, 300));
          return resolve([]);
        }
        try {
          const data = JSON.parse(stdout);
          resolve(Array.isArray(data.entries) ? data.entries : [data]);
        } catch {
          resolve([]);
        }
      }
    );
  });
}

function downloadBestStudioAudio(videoUrl, outTemplate) {
  return new Promise((resolve) => {
    execFile(
      'yt-dlp',
      [
        ...getCookieArgs(),
        '--js-runtimes', 'node',
        '-f', 'bestaudio/best',
        '-x',
        '--audio-format', 'm4a',
        '--audio-quality', '128K',
        '--no-playlist',
        '--no-warnings',
        '--extractor-args', 'youtube:player_client=tv_embedded,web_music,android_vr',
        '-o', outTemplate,
        videoUrl,
      ],

      { timeout: 45000 },
      (err, _stdout, stderr) => {
        if (err) {
          if (stderr) console.error('yt-dlp download error:', stderr.slice(0, 300));
          return resolve(null);
        }
        const dir = path.dirname(outTemplate);
        const base = path.basename(outTemplate).replace('.%(ext)s', '');
        const found = fs.readdirSync(dir).find((f) => f.startsWith(base + '.') && !f.endsWith('.part'));
        resolve(found ? path.join(dir, found) : null);
      }
    );
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/' || url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, engine: 'yt-dlp', hasCookies: fs.existsSync(COOKIES_PATH) }));
  }

  if (url.pathname !== '/stream') {
    res.writeHead(404);
    return res.end('Not found');
  }

  const artist = (url.searchParams.get('artist') || '').trim();
  const title = (url.searchParams.get('title') || '').trim();
  const duration = Number(url.searchParams.get('duration')) || 0;
  const videoId = (url.searchParams.get('videoId') || '').trim();

  if (!title && !videoId) {
    res.writeHead(400);
    return res.end('Missing title or videoId');
  }

  const cacheKey = Buffer.from(`${artist}|${title}|${duration}|${videoId}`).toString('base64url').slice(0, 64);
  const existing = fs.readdirSync(CACHE_DIR).find((f) => f.startsWith(cacheKey + '.'));
  let filePath = existing ? path.join(CACHE_DIR, existing) : null;

  if (!filePath) {
    const wantsAlt = BAD_WORDS.test(`${artist} ${title}`);
    let targetUrl = videoId ? buildYoutubeWatchUrl(videoId) : null;

    if (!targetUrl) {
      const cleanTitle = title.replace(/\s*[\(\[][^)\]]*[\)\]]/g, '').trim() || title;
      const entries = await runYtDlpJson(`ytsearch6:${artist} - ${cleanTitle} official audio`);

      let best = null;
      let bestScore = -9999;

      for (const item of entries) {
        if (!item || !item.id) continue;
        const itemTitle = item.title || '';
        const channel = item.channel || item.uploader || '';
        const itemDur = Number(item.duration) || 0;

        if (!wantsAlt && BAD_WORDS.test(`${itemTitle} ${channel}`)) continue;
        if (duration > 40 && itemDur > 0 && Math.abs(itemDur - duration) > 6) continue;

        let score = 0;
        if (channel.endsWith('- Topic')) score += 100;
        if (/official audio/i.test(itemTitle)) score += 40;
        if (artist && channel.toLowerCase().includes(artist.toLowerCase())) score += 30;
        if (duration > 40 && itemDur > 0) {
          const diff = Math.abs(itemDur - duration);
          if (diff <= 2) score += 80;
          else score += 20;
        }

        if (score > bestScore) {
          bestScore = score;
          best = item;
        }
      }

      if (best && best.id) {
        targetUrl = buildYoutubeWatchUrl(best.id);
      }
    }

    if (targetUrl) {
      filePath = await downloadBestStudioAudio(targetUrl, path.join(CACHE_DIR, `${cacheKey}.%(ext)s`));
    }
  }

  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    return res.end('Track not found');
  }

  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = ext === '.m4a' || ext === '.mp4' ? 'audio/mp4' : ext === '.webm' ? 'audio/webm' : 'audio/mpeg';
  const range = req.headers.range;

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    const start = match && match[1] ? parseInt(match[1], 10) : 0;
    const end = match && match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
    res.writeHead(206, {
      'Content-Type': mimeType,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
      'Content-Length': stat.size,
    });
    fs.createReadStream(filePath).pipe(res);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Pulse yt-dlp server listening on port ${PORT} (cookies: ${fs.existsSync(COOKIES_PATH)})`);
});
