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

// Google reCAPTCHA v2 settings (set in Render -> Environment to enable)
const RECAPTCHA_SITE_KEY = (process.env.RECAPTCHA_SITE_KEY || '').trim();
const RECAPTCHA_SECRET_KEY = (process.env.RECAPTCHA_SECRET_KEY || '').trim();
const RECAPTCHA_ENABLED = Boolean(RECAPTCHA_SITE_KEY && RECAPTCHA_SECRET_KEY);
// Google検索に載せるため、デフォルトではトップページを公開(false)。全画面ロックに戻す場合のみ RECAPTCHA_GATE_ALL=true
const RECAPTCHA_GATE_ALL = String(process.env.RECAPTCHA_GATE_ALL || '').toLowerCase() === 'true';
const RECAPTCHA_COOKIE_NAME = 'avc_rc_ok';
const RECAPTCHA_COOKIE_MAX_AGE = Math.max(60, parseInt(process.env.RECAPTCHA_COOKIE_MAX_AGE || '86400', 10) || 86400);
const RECAPTCHA_SIGNING_KEY = (process.env.RECAPTCHA_COOKIE_SECRET || '').trim()
  || (RECAPTCHA_SECRET_KEY
    ? crypto.createHash('sha256').update('avc-rc:' + RECAPTCHA_SECRET_KEY).digest('hex')
    : crypto.randomBytes(32).toString('hex'));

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

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, extraHeaders || {}));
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

function verifyRecaptchaToken(token, remoteIp) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams();
    params.set('secret', RECAPTCHA_SECRET_KEY);
    params.set('response', token);
    if (remoteIp) params.set('remoteip', remoteIp);
    const postData = params.toString();

    const req = https.request({
      hostname: 'www.google.com',
      path: '/recaptcha/api/siteverify',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData)
      }
    }, resp => {
      let data = '';
      resp.setEncoding('utf8');
      resp.on('data', chunk => data += chunk);
      resp.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error('reCAPTCHA response parse error'));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy(new Error('reCAPTCHA verification timeout'));
    });
    req.write(postData);
    req.end();
  });
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  header.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  });
  return out;
}

function signRecaptchaValue(expiresMs) {
  const payload = String(expiresMs);
  const sig = crypto.createHmac('sha256', RECAPTCHA_SIGNING_KEY).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function isRecaptchaVerified(req) {
  if (!RECAPTCHA_ENABLED) return true;
  const cookies = parseCookies(req);
  const raw = cookies[RECAPTCHA_COOKIE_NAME];
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const expiresStr = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!/^\d+$/.test(expiresStr) || !/^[a-f0-9]{64}$/i.test(sig)) return false;
  const expiresMs = parseInt(expiresStr, 10);
  if (Date.now() > expiresMs) return false;
  const expected = crypto.createHmac('sha256', RECAPTCHA_SIGNING_KEY).update(expiresStr).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  } catch (e) {
    return false;
  }
}

function isHttpsRequest(req) {
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function buildRecaptchaCookie(req) {
  const expiresMs = Date.now() + RECAPTCHA_COOKIE_MAX_AGE * 1000;
  const value = signRecaptchaValue(expiresMs);
  const parts = [
    `${RECAPTCHA_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${RECAPTCHA_COOKIE_MAX_AGE}`,
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderRecaptchaGateHtml() {
  const siteKeyEsc = escapeHtmlAttr(RECAPTCHA_SITE_KEY);
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>アクセス認証 | AI動画専門チャンネル</title>
  <script src="https://www.google.com/recaptcha/api.js" async defer></script>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif;
      background:
        radial-gradient(circle at 20% 15%, rgba(6, 182, 212, 0.22), transparent 45%),
        radial-gradient(circle at 80% 85%, rgba(139, 92, 246, 0.22), transparent 45%),
        #04060b;
      color: #f8fafc;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: rgba(15, 23, 42, 0.82);
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 24px;
      padding: 32px 26px;
      backdrop-filter: blur(18px);
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
      text-align: center;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      color: #67e8f9;
      background: rgba(6, 182, 212, 0.14);
      border: 1px solid rgba(34, 211, 238, 0.35);
      margin-bottom: 14px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 22px;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0 0 22px;
      font-size: 14px;
      line-height: 1.6;
      color: #cbd5e1;
    }
    .recaptcha-wrap {
      display: flex;
      justify-content: center;
      min-height: 78px;
      margin-bottom: 18px;
    }
    button {
      width: 100%;
      padding: 13px 18px;
      border: none;
      border-radius: 14px;
      font-size: 15px;
      font-weight: 700;
      color: #fff;
      cursor: pointer;
      background: linear-gradient(135deg, #06b6d4, #8b5cf6);
      transition: transform 0.15s ease, opacity 0.15s ease;
    }
    button:hover:not(:disabled) { transform: translateY(-1px); }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .msg {
      margin-top: 14px;
      font-size: 13px;
      min-height: 1.4em;
      color: #94a3b8;
    }
    .msg.error { color: #fda4af; }
    .msg.ok { color: #6ee7b7; }
    .note {
      margin-top: 18px;
      font-size: 11px;
      color: #64748b;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">🛡️ セキュリティ確認</div>
    <h1>AI動画専門チャンネル</h1>
    <p>ボット対策のため、下の「私はロボットではありません」にチェックを入れてからサイトへ進んでください。</p>
    <div class="recaptcha-wrap">
      <div class="g-recaptcha" data-theme="dark" data-sitekey="${siteKeyEsc}" data-callback="onCaptchaOk" data-expired-callback="onCaptchaExpired"></div>
    </div>
    <button id="enterBtn" type="button" disabled>認証してサイトを開く</button>
    <div id="statusMsg" class="msg">チェックを完了するとボタンが有効になります。</div>
    <div class="note">認証は最大24時間ブラウザに保持されます。</div>
  </main>

  <script>
    const enterBtn = document.getElementById('enterBtn');
    const statusMsg = document.getElementById('statusMsg');
    let lastToken = '';

    function setMsg(text, cls) {
      statusMsg.textContent = text;
      statusMsg.className = 'msg' + (cls ? ' ' + cls : '');
    }

    window.onCaptchaOk = function(token) {
      lastToken = token || '';
      enterBtn.disabled = !lastToken;
      setMsg('チェック完了！「認証してサイトを開く」を押してください。', 'ok');
    };

    window.onCaptchaExpired = function() {
      lastToken = '';
      enterBtn.disabled = true;
      setMsg('有効期限が切れました。もう一度チェックしてください。', 'error');
    };

    enterBtn.addEventListener('click', async () => {
      const token = (window.grecaptcha && grecaptcha.getResponse()) || lastToken;
      if (!token) {
        setMsg('先に「私はロボットではありません」にチェックしてください。', 'error');
        return;
      }
      enterBtn.disabled = true;
      setMsg('確認中です...', '');
      try {
        const res = await fetch('/api/verify-recaptcha', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          if (window.grecaptcha) grecaptcha.reset();
          lastToken = '';
          setMsg(data.error || '認証に失敗しました。もう一度お試しください。', 'error');
          return;
        }
        setMsg('認証OK！サイトへ移動しています...', 'ok');
        window.location.reload();
      } catch (e) {
        enterBtn.disabled = false;
        setMsg('通信エラーが発生しました。もう一度お試しください。', 'error');
      }
    });
  </script>
</body>
</html>`;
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
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function getOrigin(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '';
}

function makeCode() {
  return crypto.randomBytes(4).toString('base64url').replace(/[_-]/g, '').slice(0, 6);
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, getOrigin(req));
  const pathname = reqUrl.pathname;

  try {
    // Health check (always public for Render)
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, recaptchaEnabled: RECAPTCHA_ENABLED, time: new Date().toISOString() });
    }

    // reCAPTCHA status check (always public)
    if (pathname === '/api/recaptcha-status' && req.method === 'GET') {
      return sendJson(res, 200, {
        enabled: RECAPTCHA_ENABLED,
        verified: isRecaptchaVerified(req)
      });
    }

    // Verify Google reCAPTCHA token (always public)
    if (pathname === '/api/verify-recaptcha' && req.method === 'POST') {
      if (!RECAPTCHA_ENABLED) {
        return sendJson(res, 200, { ok: true, disabled: true });
      }
      const body = await readBody(req);
      const token = String(body.token || '').trim();
      if (!token) {
        return sendJson(res, 400, { ok: false, error: 'reCAPTCHAトークンがありません。' });
      }
      const verify = await verifyRecaptchaToken(token, getClientIp(req));
      if (!verify || verify.success !== true) {
        return sendJson(res, 403, { ok: false, error: 'reCAPTCHAの認証に失敗しました。もう一度お試しください。' });
      }
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildRecaptchaCookie(req) });
    }

    // Real URL Shortener redirect: GET /s/:code (public so shared short links keep working)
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

    // Require reCAPTCHA verification for protected APIs only when full-page gate is enabled
    if (RECAPTCHA_GATE_ALL && pathname.startsWith('/api/') && !isRecaptchaVerified(req)) {
      return sendJson(res, 401, { error: 'reCAPTCHA認証が必要です。ページを再読み込みしてください。' });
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

    // Static file serving (with reCAPTCHA gate for all HTML pages)
    let safePath = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[\/\\])+/, '');
    let filePath = path.join(PUBLIC_DIR, safePath);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();

    const baseName = path.basename(filePath);
    const isGoogleVerifyFile = /^google[a-z0-9]+\.html$/i.test(baseName);
    if (RECAPTCHA_GATE_ALL && ext === '.html' && !isGoogleVerifyFile && !isRecaptchaVerified(req)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      return res.end(renderRecaptchaGateHtml());
    }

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
  if (RECAPTCHA_ENABLED && RECAPTCHA_GATE_ALL) {
    console.log('[reCAPTCHA] 全画面ゲート有効（RECAPTCHA_GATE_ALL=true）');
  } else if (RECAPTCHA_ENABLED) {
    console.log('[reCAPTCHA] Google検索対応モード：トップページは公開中（全画面ロックに戻すには RECAPTCHA_GATE_ALL=true）');
  } else {
    console.log('[reCAPTCHA] 未設定（Google検索のクロール可能）');
  }
});
