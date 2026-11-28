// Quản lý session TikTok: nhập cookie từ trình duyệt, lưu dạng Playwright storageState.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.TIKTOK_MCP_DATA || path.join(ROOT, '.data');
export const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
export const DEBUG_DIR = path.join(DATA_DIR, 'debug');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');

export function ensureDirs() {
  for (const d of [DATA_DIR, SESSIONS_DIR, DEBUG_DIR, TMP_DIR]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(SESSIONS_DIR, 0o700);
}

export function validAccount(name) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name || '')) {
    throw new Error(`Tên account không hợp lệ: "${name}" (chỉ chữ, số, _ và -)`);
  }
  return name;
}

export function sessionPath(account) {
  return path.join(SESSIONS_DIR, `${validAccount(account)}.json`);
}

export function listAccounts() {
  ensureDirs();
  return fs.readdirSync(SESSIONS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const account = f.slice(0, -5);
      const meta = readMeta(account);
      return { account, ...meta };
    });
}

function readMeta(account) {
  try {
    const st = JSON.parse(fs.readFileSync(sessionPath(account), 'utf8'));
    const sid = st.cookies.find((c) => c.name === 'sessionid');
    return {
      username: st._meta?.username ?? null,
      lastCheck: st._meta?.lastCheck ?? null,
      lastStatus: st._meta?.lastStatus ?? null,
      sessionExpires: sid?.expires > 0 ? new Date(sid.expires * 1000).toISOString() : null,
    };
  } catch {
    return {};
  }
}

const SAME_SITE = { no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict' };

function normCookie(c) {
  let domain = c.domain || '.tiktok.com';
  if (!domain.includes('tiktok')) return null;
  const expires = Number(c.expirationDate ?? c.expires ?? c.expiry ?? -1);
  return {
    name: String(c.name),
    value: String(c.value),
    domain,
    path: c.path || '/',
    expires: Number.isFinite(expires) && expires > 0 ? Math.floor(expires) : -1,
    httpOnly: Boolean(c.httpOnly),
    secure: c.secure !== undefined ? Boolean(c.secure) : true,
    sameSite: SAME_SITE[String(c.sameSite || '').toLowerCase()] || 'Lax',
  };
}

// Nhận 1 trong 4 dạng:
//  - JSON mảng cookie (Cookie-Editor / EditThisCookie / J2TEAM Cookies export)
//  - JSON storageState của Playwright ({cookies:[...], origins:[...]})
//  - Netscape cookies.txt (extension "Get cookies.txt LOCALLY")
//  - Chuỗi header Cookie: "sessionid=...; sid_tt=...; ..."
export function parseCookies(input) {
  const text = String(input).trim();
  let cookies = [];
  let origins = [];

  if (text.startsWith('[') || text.startsWith('{')) {
    const j = JSON.parse(text);
    const arr = Array.isArray(j) ? j : (j.cookies || []);
    if (!Array.isArray(j) && Array.isArray(j.origins)) origins = j.origins;
    cookies = arr.map(normCookie).filter(Boolean);
  } else if (/^#\s*Netscape|\t(TRUE|FALSE)\t/m.test(text)) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim() || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      let [domain, , p, secure, exp, name, ...rest] = parts;
      const httpOnly = domain.startsWith('#HttpOnly_');
      if (httpOnly) domain = domain.slice('#HttpOnly_'.length);
      const c = normCookie({ domain, path: p, secure: secure === 'TRUE', expires: Number(exp), name, value: rest.join('\t'), httpOnly });
      if (c) cookies.push(c);
    }
  } else {
    const oneYear = Math.floor(Date.now() / 1000) + 365 * 86400;
    for (const pair of text.replace(/^cookie:\s*/i, '').split(';')) {
      const i = pair.indexOf('=');
      if (i <= 0) continue;
      cookies.push(normCookie({ name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim(), domain: '.tiktok.com', expires: oneYear, secure: true, sameSite: 'None' }));
    }
  }

  if (!cookies.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss')) {
    throw new Error('Không thấy cookie "sessionid" của tiktok.com. Hãy export cookie khi đang đăng nhập TikTok, chọn đúng domain tiktok.com.');
  }
  return { cookies, origins };
}

export function saveSession(account, state, meta = {}) {
  ensureDirs();
  const file = sessionPath(account);
  let old = {};
  try { old = JSON.parse(fs.readFileSync(file, 'utf8'))._meta || {}; } catch {}
  const out = { cookies: state.cookies, origins: state.origins || [], _meta: { ...old, ...meta } };
  fs.writeFileSync(file + '.tmp', JSON.stringify(out, null, 2), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  return file;
}

export function importSession(account, input) {
  const state = parseCookies(input);
  const file = saveSession(account, state, { importedAt: new Date().toISOString(), lastStatus: 'imported' });
  return { account, file, cookieCount: state.cookies.length };
}

export function loadSession(account) {
  const file = sessionPath(account);
  if (!fs.existsSync(file)) {
    throw new Error(`Chưa có session cho account "${account}". Dùng tiktok_import_session trước.`);
  }
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { cookies: st.cookies, origins: st.origins || [] };
}

export function deleteSession(account) {
  const file = sessionPath(account);
  if (fs.existsSync(file)) fs.unlinkSync(file);
  return { account, deleted: true };
}
