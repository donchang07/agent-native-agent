'use strict';
// admin-auth.js — 이 ANA의 문지기.
//   · "/"는 공개 랜딩 페이지(site/index.html), "/img/*"·"/site/*"는 그 파일들 — 누구나 본다.
//   · "/admin"은 운영 화면(dashboard.html) — 그 밖의 모든 경로(/api/*, /uploads, /videos …)와 함께 로그인한 관리자만.
//   · 관리자는 한 사람: .ana/admin.json의 email. 비밀번호는 scrypt 해시로만 둔다.
//     처음에는 비밀번호가 없고 setupCode가 있다 — 그 코드를 아는 사람(에이전트가 채팅으로 알려 준 강사)만 비밀번호를 정한다.
//   · 에이전트(tmux 안의 코딩 에이전트)는 쿠키 대신 x-ana-token 헤더로 들어온다(.ana/agent-token).
// channel-core.js는 고치지 않는다 — server.js가 서버의 request 처리기 앞에 이것을 끼운다.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const COOKIE = 'ana_admin';
const SESSION_DAYS = 30;
const MAX_FAILS = 8, LOCK_MS = 15 * 60 * 1000;

function createAuth({ ROOT, DATA_DIR, enabled = true }) {
  const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
  const SESS_FILE = path.join(DATA_DIR, 'admin-sessions.json');
  const TOKEN_FILE = path.join(DATA_DIR, 'agent-token');
  const SITE = path.join(ROOT, 'site');

  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const writeJson = (f, x) => { const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(x, null, 2), { mode: 0o600 }); fs.renameSync(tmp, f); };
  const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

  const admin = () => readJson(ADMIN_FILE, null);
  // 에이전트 토큰 — 없으면 만든다
  let agentToken = '';
  try { agentToken = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
  if (enabled && !agentToken) { agentToken = crypto.randomBytes(24).toString('hex'); fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(TOKEN_FILE, agentToken + '\n', { mode: 0o600 }); }
  // 비밀번호가 아직 없으면 1회용 설정 코드를 둔다
  if (enabled) {
    const a = admin();
    if (a && !a.passwordHash && !a.setupCode) { a.setupCode = String(crypto.randomInt(100000, 1000000)); writeJson(ADMIN_FILE, a); }
  }

  const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => `scrypt$${salt}$${crypto.scryptSync(String(pw), salt, 32).toString('hex')}`;
  const checkPw = (pw, stored) => { const [, salt, h] = String(stored || '').split('$'); return !!(salt && h) && same(hashPw(pw, salt).split('$')[2], h); };

  const sessions = () => { const s = readJson(SESS_FILE, {}); const now = Date.now(); for (const k of Object.keys(s)) if (!(s[k].exp > now)) delete s[k]; return s; };
  const cookieOf = (req) => { const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`).exec(req.headers.cookie || ''); return m ? m[1] : ''; };
  function signedIn(req) {
    if (!enabled) return true;
    const t = req.headers['x-ana-token'];
    if (t && agentToken && same(String(t).trim(), agentToken)) return true;
    const c = cookieOf(req); if (!c) return false;
    const s = sessions()[sha(c)];
    return !!s;
  }
  const secure = (req) => req.headers['x-forwarded-proto'] === 'https' || !!(req.socket && req.socket.encrypted);
  function startSession(req, res, email) {
    const tok = crypto.randomBytes(32).toString('base64url'), s = sessions();
    s[sha(tok)] = { email, exp: Date.now() + SESSION_DAYS * 864e5, at: new Date().toISOString() };
    writeJson(SESS_FILE, s);
    res.setHeader('set-cookie', `${COOKIE}=${tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure(req) ? '; Secure' : ''}`);
  }

  // 로그인 실패가 이어지면 잠근다(IP별)
  const fails = new Map();
  const ipOf = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '?';
  const locked = (req) => { const f = fails.get(ipOf(req)); return f && f.n >= MAX_FAILS && Date.now() - f.at < LOCK_MS; };
  const fail = (req) => { const k = ipOf(req), f = fails.get(k); fails.set(k, f && Date.now() - f.at < LOCK_MS ? { n: f.n + 1, at: Date.now() } : { n: 1, at: Date.now() }); };

  const json = (res, code, x) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(x)); };
  const redirect = (res, to) => { res.writeHead(302, { location: to, 'cache-control': 'no-store' }); res.end(); };
  function readBody(req) {
    return new Promise((ok, no) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e4) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(b)); req.on('error', no); });
  }
  const sameOrigin = (req) => {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return false;
    const o = req.headers.origin; if (o) { try { if (new URL(o).host !== req.headers.host) return false; } catch { return false; } }
    return true;
  };
  const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon' };
  function sendFile(req, res, abs, extra = {}) {
    let st; try { st = fs.statSync(abs); } catch { return json(res, 404, { error: 'not found' }); }
    if (!st.isFile()) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': TYPES[path.extname(abs).toLowerCase()] || 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-cache', ...extra });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(abs).pipe(res);
  }
  const inSite = (rel) => { const abs = path.resolve(SITE, rel); return abs.startsWith(SITE + path.sep) ? abs : null; };

  // true면 여기서 응답을 끝냈다. false면 원래 서버(channel-core + dashboard-api)로 넘긴다.
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost'); const p = url.pathname, get = req.method === 'GET' || req.method === 'HEAD';
    // 공개: 랜딩 페이지와 그 파일들
    if (get && (p === '/' || p === '/index.html')) return sendFile(req, res, path.join(SITE, 'index.html')), true;
    if (get && p.startsWith('/img/')) { const abs = inSite(decodeURIComponent(p.slice(1))); return abs ? sendFile(req, res, abs) : json(res, 403, { error: 'forbidden' }), true; }
    if (get && p === '/favicon.ico') { res.writeHead(204); res.end(); return true; }
    if (get && (p === '/site' || p.startsWith('/site/'))) return false;   // dashboard-api가 서빙(공개)
    if (!enabled) { if (get && p === '/admin') return sendFile(req, res, path.join(ROOT, 'dashboard.html')), true; return false; }

    // 로그인
    if (get && p === '/login') return sendFile(req, res, path.join(ROOT, 'login.html')), true;
    if (p === '/api/login/state' && get) { const a = admin() || {}; return json(res, 200, { setup: !a.passwordHash, signedIn: signedIn(req) }), true; }
    if (p === '/api/login' && req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden' }), true;
      if (locked(req)) return json(res, 429, { error: '여러 번 틀려서 잠시 잠갔어요. 15분 뒤에 다시 해 주세요.' }), true;
      let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad request' }), true; }
      const a = admin() || {}, email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
      const okEmail = a.email && same(email, String(a.email).toLowerCase());
      if (!a.passwordHash) {   // 처음: 설정 코드로 비밀번호 정하기
        if (!okEmail || !a.setupCode || !same(String(b.code || '').trim(), a.setupCode)) { fail(req); return json(res, 401, { error: '이메일 또는 설정 코드가 맞지 않아요.' }), true; }
        if (pw.length < 10) return json(res, 400, { error: '비밀번호는 10자 이상으로 정해 주세요.' }), true;
        a.passwordHash = hashPw(pw); delete a.setupCode; a.passwordSetAt = new Date().toISOString(); writeJson(ADMIN_FILE, a);
      } else if (!okEmail || !checkPw(pw, a.passwordHash)) { fail(req); return json(res, 401, { error: '이메일 또는 비밀번호가 맞지 않아요.' }), true; }
      fails.delete(ipOf(req));
      startSession(req, res, email);
      return json(res, 200, { ok: true }), true;
    }
    if (p === '/logout') {
      const c = cookieOf(req); if (c) { const s = sessions(); delete s[sha(c)]; writeJson(SESS_FILE, s); }
      res.setHeader('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      return redirect(res, '/'), true;
    }

    // 그 밖은 전부 관리자만
    if (!signedIn(req)) {
      if (p.startsWith('/api/')) return json(res, 401, { error: 'sign-in required', login: '/login' }), true;
      return redirect(res, `/login?next=${encodeURIComponent(p + url.search)}`), true;
    }
    if (get && p === '/admin') return sendFile(req, res, path.join(ROOT, 'dashboard.html')), true;
    return false;
  }

  return { enabled, handle, signedIn, adminFile: ADMIN_FILE, tokenFile: TOKEN_FILE };
}

module.exports = { createAuth };
