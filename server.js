'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const CHANNEL_ID = process.env.YOUTUBE_CHANNEL_ID || 'UCFyKGu3v7FzIL8xb6K-RlJA';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const LINKS_FILE = path.join(DATA_DIR, 'links.json');
const CHAT_FILE = path.join(DATA_DIR, 'chat.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1024 * 64) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function fetchHttpsText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'AI-Video-Channel-Hub/1.0' } }, resp => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        return resolve(fetchHttpsText(resp.headers.location));
      }
      if (resp.statusCode !== 200) {
        resp.resume();
        return reject(new Error('HTTP ' + resp.statusCode));
      }
      let data = '';
      resp.setEncoding('utf8');
      resp.on('data', chunk => data += chunk);
      resp.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

function decodeXml(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseYoutubeRss(xml) {
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  return entries.map(entry => {
    const id = (entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || '';
    const title = decodeXml((entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '無題の動画');
    const pub = (entry.match(/<published>([^<]+)<\/published>/) || [])[1] || '';
    const desc = decodeXml((entry.match(/<media:description>([\s\S]*?)<\/media:description>/) || [])[1] || '').trim();
    const link = id ? `https://www.youtube.com/watch?v=${id}` : '';
    const thumb = id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '';
    return {
      id,
      title,
      date: pub ? pub.slice(0, 10) : '',
      desc: desc || `「${title}」— YouTubeチャンネルの最新アップロード動画です。`,
      url: link,
      thumb,
      type: /#shorts?|ショート/i.test(`${title} ${desc}`) ? 'short' : 'regular'
    };
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function getOrigin(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function makeCode() {
  return crypto.randomBytes(4).toString('base64url').replace(/[_-]/g, '').slice(0, 6);
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, getOrigin(req));
  const pathname = reqUrl.pathname;

  try {
    // Health check
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, time: new Date().toISOString() });
    }

    // Real URL Shortener redirect: GET /s/:code
    if (pathname.startsWith('/s/') && req.method === 'GET') {
      const code = pathname.slice(3).trim();
      const links = readJson(LINKS_FILE, {});
      const target = links[code];
      if (!target) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('短縮URLが見つかりませんでした。');
      }
      res.writeHead(302, { Location: target });
      return res.end();
    }

    // Create Short URL: POST /api/shorten
    if (pathname === '/api/shorten' && req.method === 'POST') {
      const body = await readBody(req);
      let raw = String(body.url || '').trim();
      if (!raw) return sendJson(res, 400, { error: 'URLが空です' });
      if (!/^https?:\/\//i.test(raw) && raw.includes('.')) raw = 'https://' + raw;
      let parsed;
      try {
        parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('invalid');
      } catch (e) {
        return sendJson(res, 400, { error: '有効なURLではありません' });
      }
      const links = readJson(LINKS_FILE, {});
      let code = makeCode();
      while (links[code]) code = makeCode();
      links[code] = parsed.href;
      writeJson(LINKS_FILE, links);
      return sendJson(res, 201, {
        code,
        shortUrl: `${getOrigin(req)}/s/${code}`,
        origUrl: parsed.href
      });
    }

    // YouTube RSS Proxy: GET /api/videos
    if (pathname === '/api/videos' && req.method === 'GET') {
      const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`;
      const xml = await fetchHttpsText(rssUrl);
      const items = parseYoutubeRss(xml);
      return sendJson(res, 200, {
        channelId: CHANNEL_ID,
        totalCount: items.length,
        items
      });
    }

    // Global World Chat: GET / POST /api/chat
    if (pathname === '/api/chat' && req.method === 'GET') {
      const messages = readJson(CHAT_FILE, []);
      return sendJson(res, 200, { messages });
    }
    if (pathname === '/api/chat' && req.method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '').trim().slice(0, 200);
      if (!text) return sendJson(res, 400, { error: 'メッセージが空です' });
      const messages = readJson(CHAT_FILE, []);
      const now = new Date();
      const msg = {
        id: 'msg_' + Date.now() + '_' + makeCode(),
        country: ['JP', 'US', 'KR', 'GB', 'BR', 'FR'].includes(body.country) ? body.country : 'JP',
        name: String(body.name || 'Viewer').trim().slice(0, 20) || 'Viewer',
        text,
        time: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
        likes: 0,
        liked: false
      };
      messages.push(msg);
      const trimmed = messages.slice(-150);
      writeJson(CHAT_FILE, trimmed);
      return sendJson(res, 201, { message: msg });
    }

    // Static file serving
    let safePath = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[\/\\])+/, '');
    let filePath = path.join(PUBLIC_DIR, safePath);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400'
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Server error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`AI動画専門チャンネル 本番サーバー起動: http://localhost:${PORT}`);
});
