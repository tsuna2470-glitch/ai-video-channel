'use strict';

const express = require('express');
const multer = require('multer');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const CHANNEL_ID = process.env.YOUTUBE_CHANNEL_ID || 'UCFyKGu3v7FzIL8xb6K-RlJA';

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const LINKS_FILE = path.join(DATA_DIR, 'links.json');
const CHAT_FILE = path.join(DATA_DIR, 'chat.json');

// Aiちゅうぶ 専用データ・アップロード保存先（既存サイトと完全分離）
const AITUBE_DATA_DIR = path.join(DATA_DIR, 'aitube');
const AITUBE_VIDEOS_FILE = path.join(AITUBE_DATA_DIR, 'videos.json');
const AITUBE_USERS_FILE = path.join(AITUBE_DATA_DIR, 'users.json');
const AITUBE_SESSIONS_FILE = path.join(AITUBE_DATA_DIR, 'sessions.json');
const AITUBE_UPLOAD_DIR = path.join(__dirname, 'uploads', 'aitube');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(AITUBE_DATA_DIR, { recursive: true });
fs.mkdirSync(AITUBE_UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(AITUBE_VIDEOS_FILE)) fs.writeFileSync(AITUBE_VIDEOS_FILE, '[]', 'utf8');
if (!fs.existsSync(AITUBE_USERS_FILE)) fs.writeFileSync(AITUBE_USERS_FILE, '[]', 'utf8');
if (!fs.existsSync(AITUBE_SESSIONS_FILE)) fs.writeFileSync(AITUBE_SESSIONS_FILE, '{}', 'utf8');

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

function fetchHttpsText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'AI-Video-Channel-Hub/2.0' } }, resp => {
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
    req.setTimeout(10000, () => req.destroy(new Error('reCAPTCHA verification timeout')));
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
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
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
  const raw = parseCookies(req)[RECAPTCHA_COOKIE_NAME];
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const expiresStr = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!/^\d+$/.test(expiresStr) || !/^[a-f0-9]{64}$/i.test(sig)) return false;
  if (Date.now() > parseInt(expiresStr, 10)) return false;
  const expected = crypto.createHmac('sha256', RECAPTCHA_SIGNING_KEY).update(expiresStr).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  } catch (e) {
    return false;
  }
}

function isHttpsRequest(req) {
  return (req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
}

function buildRecaptchaCookie(req) {
  const expiresMs = Date.now() + RECAPTCHA_COOKIE_MAX_AGE * 1000;
  const parts = [
    `${RECAPTCHA_COOKIE_NAME}=${encodeURIComponent(signRecaptchaValue(expiresMs))}`,
    'Path=/',
    `Max-Age=${RECAPTCHA_COOKIE_MAX_AGE}`,
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function escapeHtmlAttr(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif; background: radial-gradient(circle at 20% 15%, rgba(6, 182, 212, 0.22), transparent 45%), radial-gradient(circle at 80% 85%, rgba(139, 92, 246, 0.22), transparent 45%), #04060b; color: #f8fafc; }
    .card { width: 100%; max-width: 440px; background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(148, 163, 184, 0.22); border-radius: 24px; padding: 32px 26px; backdrop-filter: blur(18px); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55); text-align: center; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 600; color: #67e8f9; background: rgba(6, 182, 212, 0.14); border: 1px solid rgba(34, 211, 238, 0.35); margin-bottom: 14px; }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { margin: 0 0 22px; font-size: 14px; line-height: 1.6; color: #cbd5e1; }
    .recaptcha-wrap { display: flex; justify-content: center; min-height: 78px; margin-bottom: 18px; }
    button { width: 100%; padding: 13px 18px; border: none; border-radius: 14px; font-size: 15px; font-weight: 700; color: #fff; cursor: pointer; background: linear-gradient(135deg, #06b6d4, #8b5cf6); }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .msg { margin-top: 14px; font-size: 13px; min-height: 1.4em; color: #94a3b8; }
    .msg.error { color: #fda4af; }
    .msg.ok { color: #6ee7b7; }
    .note { margin-top: 18px; font-size: 11px; color: #64748b; }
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
    function setMsg(text, cls) { statusMsg.textContent = text; statusMsg.className = 'msg' + (cls ? ' ' + cls : ''); }
    window.onCaptchaOk = function(token) { lastToken = token || ''; enterBtn.disabled = !lastToken; setMsg('チェック完了！「認証してサイトを開く」を押してください。', 'ok'); };
    window.onCaptchaExpired = function() { lastToken = ''; enterBtn.disabled = true; setMsg('有効期限が切れました。もう一度チェックしてください。', 'error'); };
    enterBtn.addEventListener('click', async () => {
      const token = (window.grecaptcha && grecaptcha.getResponse()) || lastToken;
      if (!token) { setMsg('先に「私はロボットではありません」にチェックしてください。', 'error'); return; }
      enterBtn.disabled = true; setMsg('確認中です...', '');
      try {
        const res = await fetch('/api/verify-recaptcha', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) { if (window.grecaptcha) grecaptcha.reset(); lastToken = ''; setMsg(data.error || '認証に失敗しました。', 'error'); return; }
        setMsg('認証OK！サイトへ移動しています...', 'ok');
        window.location.reload();
      } catch (e) { enterBtn.disabled = false; setMsg('通信エラーが発生しました。', 'error'); }
    });
  </script>
</body>
</html>`;
}

function decodeXml(str) {
  return String(str || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function parseYoutubeRss(xml) {
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  return entries.map(entry => {
    const id = (entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || '';
    const title = decodeXml((entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '無題の動画');
    const pub = (entry.match(/<published>([^<]+)<\/published>/) || [])[1] || '';
    const desc = decodeXml((entry.match(/<media:description>([\s\S]*?)<\/media:description>/) || [])[1] || '').trim();
    return {
      id,
      title,
      date: pub ? pub.slice(0, 10) : '',
      desc: desc || `「${title}」— YouTubeチャンネルの最新アップロード動画です。`,
      url: id ? `https://www.youtube.com/watch?v=${id}` : '',
      thumb: id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '',
      type: /#shorts?|ショート/i.test(`${title} ${desc}`) ? 'short' : 'regular'
    };
  });
}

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

// Express middleware
app.use(express.json({ limit: '2mb' }));

// Always public endpoints
app.get('/api/health', (req, res) => {
  res.json({ ok: true, recaptchaEnabled: RECAPTCHA_ENABLED, gateAll: RECAPTCHA_GATE_ALL, time: new Date().toISOString() });
});

app.get('/api/recaptcha-status', (req, res) => {
  res.json({ enabled: RECAPTCHA_ENABLED, gateAll: RECAPTCHA_GATE_ALL, verified: isRecaptchaVerified(req) });
});

app.post('/api/verify-recaptcha', async (req, res) => {
  try {
    if (!RECAPTCHA_ENABLED) return res.json({ ok: true, disabled: true });
    const token = String((req.body && req.body.token) || '').trim();
    if (!token) return res.status(400).json({ ok: false, error: 'reCAPTCHAトークンがありません。' });
    const verify = await verifyRecaptchaToken(token, getClientIp(req));
    if (!verify || verify.success !== true) {
      return res.status(403).json({ ok: false, error: 'reCAPTCHAの認証に失敗しました。もう一度お試しください。' });
    }
    res.setHeader('Set-Cookie', buildRecaptchaCookie(req));
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Server error' });
  }
});

// Real URL Shortener redirect: GET /s/:code (always public)
app.get('/s/:code', (req, res) => {
  const code = String(req.params.code || '').trim();
  const links = readJson(LINKS_FILE, {});
  const target = links[code];
  if (!target) return res.status(404).type('text/plain; charset=utf-8').send('短縮URLが見つかりませんでした。');
  return res.redirect(302, target);
});

// Optional full-page reCAPTCHA gate for /api/* (when RECAPTCHA_GATE_ALL=true)
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/recaptcha-status' || req.path === '/verify-recaptcha') return next();
  if (RECAPTCHA_GATE_ALL && !isRecaptchaVerified(req)) {
    return res.status(401).json({ error: 'reCAPTCHA認証が必要です。ページを再読み込みしてください。' });
  }
  return next();
});

// --- Existing AI動画専門チャンネル API ---
app.post('/api/shorten', (req, res) => {
  let raw = String((req.body && req.body.url) || '').trim();
  if (!raw) return res.status(400).json({ error: 'URLが空です' });
  if (!/^https?:\/\//i.test(raw) && raw.includes('.')) raw = 'https://' + raw;
  let parsed;
  try {
    parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('invalid');
  } catch (e) {
    return res.status(400).json({ error: '有効なURLではありません' });
  }
  const links = readJson(LINKS_FILE, {});
  let code = makeCode();
  while (links[code]) code = makeCode();
  links[code] = parsed.href;
  writeJson(LINKS_FILE, links);
  return res.status(201).json({ code, shortUrl: `${getOrigin(req)}/s/${code}`, origUrl: parsed.href });
});

app.get('/api/videos', async (req, res) => {
  try {
    const xml = await fetchHttpsText(`https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`);
    const items = parseYoutubeRss(xml);
    return res.json({ channelId: CHANNEL_ID, totalCount: items.length, items });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'YouTube RSS fetch failed' });
  }
});

app.get('/api/chat', (req, res) => {
  return res.json({ messages: readJson(CHAT_FILE, []) });
});

app.post('/api/chat', (req, res) => {
  const body = req.body || {};
  const text = String(body.text || '').trim().slice(0, 200);
  if (!text) return res.status(400).json({ error: 'メッセージが空です' });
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
  writeJson(CHAT_FILE, messages.slice(-150));
  return res.status(201).json({ message: msg });
});

// --- Aiちゅうぶ API (/api/aitube/*) & Uploads (/aitube-uploads/*) ---
app.use('/aitube-uploads', express.static(AITUBE_UPLOAD_DIR));

function hashPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const computed = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

function publicUser(u) {
  return {
    id: u.id,
    displayName: u.displayName,
    handle: u.handle,
    email: u.email,
    likedIds: u.likedIds || [],
    watchLaterIds: u.watchLaterIds || [],
    subscribedChannels: u.subscribedChannels || [],
    historyIds: u.historyIds || [],
    createdAt: u.createdAt
  };
}

function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
}

function requireAitubeAuth(req, res, next) {
  const token = getBearerToken(req);
  if (!token) return res.status(401).json({ error: 'ログインが必要です' });
  const sessions = readJson(AITUBE_SESSIONS_FILE, {});
  const userId = sessions[token];
  if (!userId) return res.status(401).json({ error: 'セッションが無効か期限切れです' });
  const user = readJson(AITUBE_USERS_FILE, []).find(u => u.id === userId);
  if (!user) return res.status(401).json({ error: 'アカウントが見つかりません' });
  req.aitubeUser = user;
  req.aitubeToken = token;
  return next();
}

app.post('/api/aitube/auth/register', (req, res) => {
  const body = req.body || {};
  const displayName = String(body.displayName || '').trim().slice(0, 30);
  const handle = String(body.handle || '').trim().toLowerCase();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');

  if (!displayName) return res.status(400).json({ error: '表示名を入力してください' });
  if (!/^[a-z0-9_]{3,24}$/.test(handle)) return res.status(400).json({ error: 'ユーザーIDは半角英数字・_で3〜24文字にしてください' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: '有効なメールアドレスを入力してください' });
  if (password.length < 8) return res.status(400).json({ error: 'パスワードは8文字以上にしてください' });

  const users = readJson(AITUBE_USERS_FILE, []);
  if (users.some(u => u.email === email)) return res.status(409).json({ error: 'このメールアドレスは既に登録されています' });
  if (users.some(u => u.handle === handle)) return res.status(409).json({ error: 'このユーザーIDは既に使われています' });

  const { salt, hash } = hashPassword(password);
  const newUser = {
    id: 'usr_' + crypto.randomBytes(8).toString('hex'),
    displayName, handle, email, salt, passwordHash: hash,
    likedIds: [], watchLaterIds: [], subscribedChannels: [], historyIds: [],
    createdAt: new Date().toISOString()
  };
  users.push(newUser);
  writeJson(AITUBE_USERS_FILE, users);

  const token = crypto.randomBytes(32).toString('hex');
  const sessions = readJson(AITUBE_SESSIONS_FILE, {});
  sessions[token] = newUser.id;
  writeJson(AITUBE_SESSIONS_FILE, sessions);
  return res.status(201).json({ token, user: publicUser(newUser) });
});

app.post('/api/aitube/auth/login', (req, res) => {
  const body = req.body || {};
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const user = readJson(AITUBE_USERS_FILE, []).find(u => u.email === email);
  if (!user || !verifyPassword(password, user.salt, user.passwordHash)) {
    return res.status(401).json({ error: 'メールアドレスまたはパスワードが正しくありません' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = readJson(AITUBE_SESSIONS_FILE, {});
  sessions[token] = user.id;
  writeJson(AITUBE_SESSIONS_FILE, sessions);
  return res.json({ token, user: publicUser(user) });
});

app.post('/api/aitube/auth/logout', (req, res) => {
  const token = getBearerToken(req);
  if (token) {
    const sessions = readJson(AITUBE_SESSIONS_FILE, {});
    delete sessions[token];
    writeJson(AITUBE_SESSIONS_FILE, sessions);
  }
  return res.json({ ok: true });
});

app.get('/api/aitube/auth/me', requireAitubeAuth, (req, res) => {
  return res.json({ user: publicUser(req.aitubeUser) });
});

app.post('/api/aitube/user/like', requireAitubeAuth, (req, res) => {
  const videoId = String((req.body && req.body.videoId) || '');
  if (!videoId) return res.status(400).json({ error: 'videoIdが必要です' });
  const users = readJson(AITUBE_USERS_FILE, []);
  const u = users.find(x => x.id === req.aitubeUser.id);
  if (!u) return res.status(404).json({ error: 'ユーザーが見つかりません' });
  u.likedIds = u.likedIds || [];
  u.likedIds = u.likedIds.includes(videoId) ? u.likedIds.filter(x => x !== videoId) : [...u.likedIds, videoId];
  writeJson(AITUBE_USERS_FILE, users);
  return res.json({ likedIds: u.likedIds });
});

app.post('/api/aitube/user/watchlater', requireAitubeAuth, (req, res) => {
  const videoId = String((req.body && req.body.videoId) || '');
  if (!videoId) return res.status(400).json({ error: 'videoIdが必要です' });
  const users = readJson(AITUBE_USERS_FILE, []);
  const u = users.find(x => x.id === req.aitubeUser.id);
  if (!u) return res.status(404).json({ error: 'ユーザーが見つかりません' });
  u.watchLaterIds = u.watchLaterIds || [];
  u.watchLaterIds = u.watchLaterIds.includes(videoId) ? u.watchLaterIds.filter(x => x !== videoId) : [...u.watchLaterIds, videoId];
  writeJson(AITUBE_USERS_FILE, users);
  return res.json({ watchLaterIds: u.watchLaterIds });
});

app.post('/api/aitube/user/subscribe', requireAitubeAuth, (req, res) => {
  const channel = String((req.body && req.body.channel) || '').trim();
  if (!channel) return res.status(400).json({ error: 'channelが必要です' });
  const users = readJson(AITUBE_USERS_FILE, []);
  const u = users.find(x => x.id === req.aitubeUser.id);
  if (!u) return res.status(404).json({ error: 'ユーザーが見つかりません' });
  u.subscribedChannels = u.subscribedChannels || [];
  u.subscribedChannels = u.subscribedChannels.includes(channel) ? u.subscribedChannels.filter(x => x !== channel) : [...u.subscribedChannels, channel];
  writeJson(AITUBE_USERS_FILE, users);
  return res.json({ subscribedChannels: u.subscribedChannels });
});

const aitubeStorage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, AITUBE_UPLOAD_DIR),
  filename: (_, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin';
    cb(null, `${Date.now()}_${crypto.randomBytes(8).toString('hex')}${ext}`);
  }
});

const aitubeUpload = multer({
  storage: aitubeStorage,
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (_, file, cb) => {
    const ok = file.mimetype.startsWith('video/') || file.mimetype.startsWith('image/');
    cb(ok ? null : new Error('動画または画像ファイルのみアップロードできます'), ok);
  }
});

app.get('/api/aitube/videos', (req, res) => {
  const list = readJson(AITUBE_VIDEOS_FILE, []).map(v => {
    const safe = { ...v };
    delete safe._videoFile;
    delete safe._thumbFile;
    return safe;
  });
  return res.json(list);
});

app.post('/api/aitube/videos', requireAitubeAuth, aitubeUpload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'thumbnail', maxCount: 1 }
]), (req, res) => {
  const videoFile = req.files && req.files.video && req.files.video[0];
  if (!videoFile) return res.status(400).json({ error: '動画ファイルが必要です' });
  const thumbFile = req.files && req.files.thumbnail && req.files.thumbnail[0];
  const newVideo = {
    id: 'srv_' + crypto.randomBytes(6).toString('hex'),
    ownerId: req.aitubeUser.id,
    ownerHandle: req.aitubeUser.handle,
    title: String(req.body.title || '無題の動画').trim().slice(0, 80),
    channel: req.aitubeUser.displayName,
    avatarText: req.aitubeUser.displayName.slice(0, 2).toUpperCase(),
    avatarColor: 'from-pink-500 to-violet-500',
    subscribers: 1,
    category: String(req.body.category || '生成アート').trim(),
    style: 'cyber',
    model: 'マイ動画アップロード',
    thumbnail: thumbFile ? `/aitube-uploads/${thumbFile.filename}` : '',
    videoUrl: `/aitube-uploads/${videoFile.filename}`,
    isUserUploaded: true,
    isServerVideo: true,
    duration: Math.max(1, Math.min(7200, parseInt(req.body.duration, 10) || 60)),
    views: 0,
    uploaded: 'たった今',
    likes: 0,
    description: String(req.body.description || 'アップロードされた動画です。').trim().slice(0, 2000),
    prompt: String(req.body.prompt || '').trim().slice(0, 500),
    comments: [],
    createdAt: new Date().toISOString(),
    _videoFile: videoFile.filename,
    _thumbFile: thumbFile ? thumbFile.filename : null
  };
  const videos = readJson(AITUBE_VIDEOS_FILE, []);
  videos.unshift(newVideo);
  writeJson(AITUBE_VIDEOS_FILE, videos);
  const safe = { ...newVideo };
  delete safe._videoFile;
  delete safe._thumbFile;
  return res.status(201).json(safe);
});

app.post('/api/aitube/videos/:id/comments', requireAitubeAuth, (req, res) => {
  const videos = readJson(AITUBE_VIDEOS_FILE, []);
  const idx = videos.findIndex(v => v.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: '動画が見つかりません' });
  const text = String((req.body && req.body.text) || '').trim().slice(0, 500);
  if (!text) return res.status(400).json({ error: 'コメントが空です' });
  const comment = {
    id: 'c_' + Date.now(),
    author: req.aitubeUser.displayName,
    authorId: req.aitubeUser.id,
    text,
    time: 'たった今',
    likes: 0
  };
  if (!Array.isArray(videos[idx].comments)) videos[idx].comments = [];
  videos[idx].comments.unshift(comment);
  writeJson(AITUBE_VIDEOS_FILE, videos);
  return res.status(201).json(comment);
});

app.delete('/api/aitube/videos/:id', requireAitubeAuth, (req, res) => {
  const videos = readJson(AITUBE_VIDEOS_FILE, []);
  const target = videos.find(v => v.id === req.params.id);
  if (!target) return res.status(404).json({ error: '動画が見つかりません' });
  if (target.ownerId !== req.aitubeUser.id) return res.status(403).json({ error: '自分が投稿した動画のみ削除できます' });
  [target._videoFile, target._thumbFile].filter(Boolean).forEach(fname => {
    const p = path.join(AITUBE_UPLOAD_DIR, path.basename(fname));
    if (fs.existsSync(p)) { try { fs.unlinkSync(p); } catch (e) {} }
  });
  writeJson(AITUBE_VIDEOS_FILE, videos.filter(v => v.id !== req.params.id));
  return res.json({ ok: true });
});

// Static file serving with optional RECAPTCHA_GATE_ALL (always allowing google*.html)
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const pathname = req.path || '/';
  let safePath = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[\/\\])+/, '');
  let filePath = path.join(PUBLIC_DIR, safePath);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath);
  const isGoogleVerifyFile = /^google[a-z0-9]+\.html$/i.test(baseName);
  if (RECAPTCHA_GATE_ALL && ext === '.html' && !isGoogleVerifyFile && !isRecaptchaVerified(req)) {
    return res.status(200).type('text/html; charset=utf-8').set('Cache-Control', 'no-store').send(renderRecaptchaGateHtml());
  }
  res.set('Cache-Control', ext === '.html' ? 'no-cache' : 'public, max-age=86400');
  return res.sendFile(filePath);
});

app.use((err, req, res, next) => {
  if (err) return res.status(400).json({ error: err.message || 'リクエストエラー' });
  return next();
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`AI動画専門チャンネル 統合サーバー(v12)起動: http://localhost:${PORT}`);
  if (RECAPTCHA_ENABLED && RECAPTCHA_GATE_ALL) {
    console.log('[reCAPTCHA] 全画面ゲート有効（RECAPTCHA_GATE_ALL=true）');
  } else if (RECAPTCHA_ENABLED) {
    console.log('[reCAPTCHA] Google検索対応モード：トップページは公開中');
  } else {
    console.log('[reCAPTCHA] 未設定（Google検索のクロール可能）');
  }
});
