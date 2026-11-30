// Thao tác TikTok Studio: kiểm tra session và đăng video.
import fs from 'node:fs';
import path from 'node:path';
import { withPage, dumpDebug } from './browser.mjs';
import { saveSession, loadSession, TMP_DIR, DATA_DIR, ensureDirs, validAccount } from './session.mjs';

const UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload?from=webapp';
const VIDEO_EXT = new Set(['.mp4', '.mov', '.webm', '.m4v']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PRIVACY = {
  public: /^(Everyone|Mọi người|Công khai)$/i,
  friends: /^(Friends|Bạn bè)$/i,
  private: /^(Only you|Chỉ mình tôi|Chỉ mình bạn|Riêng tư)$/i,
};

async function isLoggedIn(page) {
  if (/\/login/.test(page.url())) return false;
  const info = await accountInfo(page);
  return Boolean(info?.username || info?.user_id);
}

async function accountInfo(page) {
  return page.evaluate(async () => {
    try {
      const r = await fetch('/passport/web/account/info/?aid=1988', { credentials: 'include' });
      const j = await r.json();
      const d = j?.data || {};
      const info = { username: d.username || null, nickname: d.screen_name || null, user_id: d.user_id_str || (d.user_id ? String(d.user_id) : null) };
      if (d.error_code) info.error_code = d.error_code;
      return info;
    } catch {
      return null;
    }
  });
}

export async function checkSession(account) {
  const result = await withPage(account, async (page) => {
    await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
    const info = await accountInfo(page);
    const loggedIn = !/\/login/.test(page.url()) && Boolean(info?.username || info?.user_id);
    const r = { account, loggedIn, ...info, url: page.url() };
    if (!loggedIn) {
      // error_code 13 = cookie gửi lên không có phiên hợp lệ (chưa đăng nhập / sessionid đã bị huỷ).
      r.hint = 'Session không còn hiệu lực. Đăng nhập lại bằng QR, hoặc export cookie từ profile trình duyệt ĐANG đăng nhập TikTok (tools/export-brave-cookies.py).';
      r.debug = await dumpDebug(page, 'check-logged-out');
    }
    return r;
  });
  // withPage đã ghi cookie mới; ghi thêm meta.
  const meta = { lastCheck: new Date().toISOString(), lastStatus: result.loggedIn ? 'ok' : 'logged_out' };
  if (result.username) meta.username = result.username;
  saveSession(account, loadSession(account), meta);
  return result;
}

export async function resolveVideo(video) {
  if (/^https?:\/\//i.test(video)) {
    ensureDirs();
    const res = await fetch(video);
    if (!res.ok) throw new Error(`Tải video lỗi HTTP ${res.status}: ${video}`);
    let ext = path.extname(new URL(video).pathname).toLowerCase();
    if (!VIDEO_EXT.has(ext)) ext = '.mp4';
    const file = path.join(TMP_DIR, `dl-${Date.now()}${ext}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    return { file, temp: true };
  }
  const file = path.resolve(video);
  if (!fs.existsSync(file)) throw new Error(`Không thấy file video: ${file}`);
  if (!VIDEO_EXT.has(path.extname(file).toLowerCase())) {
    throw new Error(`Định dạng không hỗ trợ (${path.extname(file)}). Dùng mp4/mov/webm.`);
  }
  return { file, temp: false };
}

export async function clickIfVisible(locator, timeout = 500) {
  try {
    if (await locator.first().isVisible({ timeout })) {
      await locator.first().click({ timeout: 3000 });
      return true;
    }
  } catch {}
  return false;
}

// Đóng các hộp thoại hướng dẫn / bản nháp cũ / gợi ý bật kiểm tra nội dung (chỉ trong dialog).
export async function dismissPopups(page) {
  const dialog = page.locator('[role="dialog"], .TUXModal, .common-modal');
  const re = /^(Got it|Đã hiểu|Not now|Để sau|Discard|Hủy bỏ|Bỏ|Cancel|Hủy|Skip|Bỏ qua)$/i;
  for (let i = 0; i < 3; i++) {
    if (!(await clickIfVisible(dialog.getByRole('button', { name: re })))) break;
    await sleep(500);
  }
}

async function typeCaption(page, caption) {
  const editor = page.locator('.public-DraftEditor-content, div[contenteditable="true"]').first();
  await editor.waitFor({ state: 'visible', timeout: 120_000 });
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  const lines = caption.split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const tokens = lines[li].split(/(\s+)/).filter((t) => t.length);
    for (const tok of tokens) {
      await page.keyboard.type(tok, { delay: 15 });
      // Hashtag/mention mở popup gợi ý; chờ rồi gõ dấu cách để đóng popup mà không chọn sai gợi ý.
      if (/^[#@]\S+$/.test(tok)) {
        await sleep(900);
        await page.keyboard.type(' ');
      }
    }
    if (li < lines.length - 1) {
      await page.keyboard.press('Escape').catch(() => {});
      await page.keyboard.press('Enter');
    }
  }
  await page.keyboard.press('Escape').catch(() => {});
}

function postButton(page) {
  return page.locator('button[data-e2e="post_video_button"]')
    .or(page.getByRole('button', { name: /^(Post|Đăng)$/ }))
    .first();
}

async function waitUploadDone(page, timeoutMs) {
  const btn = postButton(page);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const failed = await page.getByText(/upload failed|tải lên không thành công|couldn't upload|không thể tải/i).first().isVisible().catch(() => false);
    if (failed) throw new Error('TikTok báo tải video lên thất bại.');
    const ready = await btn.evaluate((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.getAttribute('data-disabled') !== 'true').catch(() => false);
    const uploading = await page.getByText(/^Uploading|Đang tải lên/i).first().isVisible().catch(() => false);
    if (ready && !uploading) return;
    await sleep(2000);
  }
  throw new Error(`Quá ${Math.round(timeoutMs / 1000)}s mà video chưa tải xong.`);
}

async function setPrivacy(page, privacy) {
  const label = page.getByText(/Who can watch this video|Ai có thể xem video này/i).first();
  await label.scrollIntoViewIfNeeded({ timeout: 10_000 });
  const box = label.locator('xpath=ancestor::div[.//*[@role="combobox"] or .//button][1]');
  await box.locator('[role="combobox"], button').first().click();
  await sleep(500);
  const opt = page.getByRole('option', { name: PRIVACY[privacy] })
    .or(page.locator('[role="option"], li, .Select__item').filter({ hasText: PRIVACY[privacy] }))
    .first();
  await opt.click({ timeout: 5000 });
}

async function setInteraction(page, name, enabled) {
  const re = { comment: /^(Comment|Bình luận)$/i, duet: /^Duet$/i, stitch: /^(Stitch|Ghép nối)$/i }[name];
  const more = page.getByText(/^(Show more|Xem thêm|Hiển thị thêm)$/i).first();
  await clickIfVisible(more);
  const cb = page.getByRole('checkbox', { name: re }).or(page.getByLabel(re)).first();
  await cb.scrollIntoViewIfNeeded({ timeout: 5000 });
  if ((await cb.isChecked()) !== enabled) await cb.setChecked(enabled, { force: true });
}

async function waitPosted(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const ok = page.getByText(/Your video (has been|is being) (uploaded|posted|published)|Video published|Manage your posts|đã được đăng|đã được tải lên|Quản lý bài đăng/i).first();
  while (Date.now() < deadline) {
    // Hộp thoại "Continue to post?" khi TikTok đang kiểm tra nội dung.
    await clickIfVisible(page.getByRole('button', { name: /^(Post now|Đăng ngay|Continue|Tiếp tục)$/i }), 300);
    if (/tiktokstudio\/content|\/manage/.test(page.url())) return true;
    if (await ok.isVisible().catch(() => false)) return true;
    await sleep(1500);
  }
  return false;
}

/**
 * Đăng một video lên TikTok bằng session đã lưu.
 * @param {object} o
 * @param {string} o.account
 * @param {string} o.video      đường dẫn file hoặc URL http(s)
 * @param {string} [o.caption]
 * @param {'public'|'friends'|'private'} [o.privacy]
 * @param {boolean} [o.allowComment] @param {boolean} [o.allowDuet] @param {boolean} [o.allowStitch]
 * @param {boolean} [o.dryRun]  điền hết nhưng không bấm Đăng, trả về ảnh chụp
 */
export async function uploadVideo(o) {
  const caption = o.caption || '';
  if (caption.length > 4000) throw new Error(`Caption dài ${caption.length} ký tự, TikTok giới hạn 4000.`);
  if (o.privacy && !PRIVACY[o.privacy]) throw new Error(`privacy phải là public | friends | private`);
  const { file, temp } = await resolveVideo(o.video);
  const warnings = [];
  try {
    return await withPage(o.account, async (page) => {
      await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded' });
      if (/\/login/.test(page.url()) || !(await isLoggedIn(page))) {
        saveSession(o.account, await page.context().storageState(), { lastStatus: 'logged_out', lastCheck: new Date().toISOString() });
        throw new Error('Session hết hạn hoặc bị đăng xuất. Đăng nhập lại bằng tiktok_login_qr_start hoặc export lại cookie rồi gọi tiktok_import_session.');
      }
      await sleep(1500);
      await dismissPopups(page);

      const input = page.locator('input[type="file"]').first();
      await input.waitFor({ state: 'attached', timeout: 60_000 });
      await input.setInputFiles(file);

      await page.locator('.public-DraftEditor-content, div[contenteditable="true"]').first().waitFor({ state: 'visible', timeout: 180_000 });
      await sleep(1500);
      await dismissPopups(page);

      if (caption) await typeCaption(page, caption);

      if (o.privacy) {
        try { await setPrivacy(page, o.privacy); } catch (e) {
          if (o.privacy !== 'public') throw new Error(`Không chọn được quyền riêng tư "${o.privacy}": ${e.message}`);
          warnings.push('Không tìm thấy ô quyền riêng tư, giữ mặc định của tài khoản.');
        }
      }
      for (const [k, v] of [['comment', o.allowComment], ['duet', o.allowDuet], ['stitch', o.allowStitch]]) {
        if (v === undefined) continue;
        try { await setInteraction(page, k, v); } catch { warnings.push(`Không chỉnh được tuỳ chọn "${k}".`); }
      }

      await waitUploadDone(page, Number(process.env.TIKTOK_UPLOAD_TIMEOUT_MS) || 15 * 60_000);

      if (o.dryRun) {
        return { ok: true, dryRun: true, warnings, debug: await dumpDebug(page, 'dryrun') };
      }

      await postButton(page).click();
      const posted = await waitPosted(page, 3 * 60_000);
      if (!posted) {
        const debug = await dumpDebug(page, 'post-unconfirmed');
        return { ok: false, error: 'Đã bấm Đăng nhưng chưa thấy xác nhận từ TikTok. Kiểm tra ảnh chụp/trang Quản lý bài đăng trước khi đăng lại để tránh trùng.', warnings, debug };
      }
      let postUrl = null;
      try {
        if (!/tiktokstudio\/content/.test(page.url())) await page.goto('https://www.tiktok.com/tiktokstudio/content', { waitUntil: 'domcontentloaded' });
        const a = page.locator('a[href*="/video/"]').first();
        await a.waitFor({ timeout: 15_000 });
        postUrl = new URL(await a.getAttribute('href'), 'https://www.tiktok.com').href;
      } catch {}
      return { ok: true, postUrl, warnings, postedAt: new Date().toISOString() };
    });
  } finally {
    if (temp) fs.rmSync(file, { force: true });
  }
}

export const qrPaths = (account) => ({
  png: path.join(DATA_DIR, 'qr', `${validAccount(account)}.png`),
  status: path.join(DATA_DIR, 'qr', `${account}.json`),
});

function writeQrStatus(account, st) {
  fs.mkdirSync(path.join(DATA_DIR, 'qr'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(qrPaths(account).status, JSON.stringify({ ...st, updatedAt: new Date().toISOString() }));
}

export function readQrStatus(account) {
  try { return JSON.parse(fs.readFileSync(qrPaths(account).status, 'utf8')); } catch { return null; }
}

// Đăng nhập bằng QR: chụp mã QR ra file (cập nhật khi TikTok đổi mã), chờ người dùng quét bằng app.
export async function loginWithQr(account, { timeoutMs = 5 * 60_000 } = {}) {
  const { png } = qrPaths(account);
  writeQrStatus(account, { state: 'starting', pid: process.pid });
  try {
    const r = await withPage(account, async (page, context) => {
      await page.goto('https://www.tiktok.com/login/qrcode', { waitUntil: 'domcontentloaded' });
      const deadline = Date.now() + timeoutMs;
      let lastQr = '';
      while (Date.now() < deadline) {
        const cookies = await context.cookies('https://www.tiktok.com');
        if (cookies.some((c) => c.name === 'sessionid' && c.value)) {
          await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
          await sleep(3000);
          return { loggedIn: true, ...(await accountInfo(page)) };
        }
        // Mã hết hạn thì TikTok hiện nút làm mới.
        await clickIfVisible(page.getByText(/^(Refresh|Làm mới)$/i), 200);
        const canvas = page.locator('canvas').first();
        if (await canvas.isVisible().catch(() => false)) {
          const data = await canvas.evaluate((c) => c.toDataURL()).catch(() => '');
          if (data && data !== lastQr) {
            lastQr = data;
            await page.locator('canvas').first().locator('xpath=..').screenshot({ path: png }).catch(() => canvas.screenshot({ path: png }));
            writeQrStatus(account, { state: 'waiting', pid: process.pid, qr: png });
          }
        }
        await sleep(2000);
      }
      return { loggedIn: false };
    }, { fresh: true });
    const meta = { lastCheck: new Date().toISOString(), lastStatus: r.loggedIn ? 'ok' : 'qr_timeout', importedAt: new Date().toISOString() };
    if (r.username) meta.username = r.username;
    if (r.loggedIn) saveSession(account, loadSession(account), meta);
    writeQrStatus(account, { state: r.loggedIn ? 'ok' : 'expired', ...r });
    return { account, ...r };
  } catch (e) {
    writeQrStatus(account, { state: 'error', error: e.message });
    throw e;
  } finally {
    fs.rmSync(png, { force: true });
  }
}
