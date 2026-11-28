// Mở Chromium headless với session đã lưu; luôn đóng trong finally và ghi lại cookie mới.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { DATA_DIR, DEBUG_DIR, ensureDirs, loadSession, saveSession } from './session.mjs';

const CHROMIUM = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const UA = process.env.TIKTOK_UA ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

// Khoá theo account để MCP server và worker không cùng mở một session.
async function acquireLock(account) {
  const file = path.join(DATA_DIR, `lock-${account}`);
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => { try { fs.unlinkSync(file); } catch {} };
    } catch {
      const pid = Number(fs.readFileSync(file, 'utf8')) || 0;
      let alive = false;
      try { process.kill(pid, 0); alive = pid > 0; } catch {}
      if (!alive) { try { fs.unlinkSync(file); } catch {} continue; }
      if (Date.now() > deadline) throw new Error(`Account "${account}" đang bận (pid ${pid}).`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

// fresh=true: mở trình duyệt chưa có cookie (dùng cho đăng nhập QR).
export async function withPage(account, fn, { headless = !process.env.TIKTOK_HEADFUL, fresh = false } = {}) {
  ensureDirs();
  if (!fresh) loadSession(account);
  const release = await acquireLock(account);
  const state = fresh ? undefined : loadSession(account);
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: CHROMIUM,
      headless,
      args: ['--no-zygote', '--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled', '--lang=en-US'],
    });
    const context = await browser.newContext({
      storageState: state,
      userAgent: UA,
      locale: 'en-US',
      timezoneId: process.env.TZ || 'Asia/Ho_Chi_Minh',
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9,vi;q=0.8' },
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    try {
      return await fn(page, context);
    } catch (err) {
      err.debug = await dumpDebug(page, 'error').catch(() => null);
      throw err;
    } finally {
      // Lưu lại cookie đã được TikTok làm mới để kéo dài session.
      try {
        const fresh = await context.storageState();
        if (fresh.cookies.some((c) => c.name === 'sessionid' && c.value)) saveSession(account, fresh);
      } catch {}
    }
  } finally {
    await browser?.close().catch(() => {});
    release();
  }
}

export async function dumpDebug(page, tag) {
  ensureDirs();
  const base = path.join(DEBUG_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${tag}`);
  await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
  fs.writeFileSync(`${base}.html`, await page.content().catch(() => ''));
  return { screenshot: `${base}.png`, html: `${base}.html`, url: page.url() };
}
