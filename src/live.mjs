// Phát TikTok LIVE từ server: lấy stream key ở LIVE Producer bằng session, đẩy video/luồng bằng ffmpeg,
// bấm Go LIVE / End LIVE. Mỗi phiên live là một tiến trình runner riêng (cli.mjs live-run), trạng thái ở .data/live/.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { withPage, dumpDebug } from './browser.mjs';
import { DATA_DIR, ensureDirs, validAccount } from './session.mjs';
import { clickIfVisible, dismissPopups } from './tiktok.mjs';

const PRODUCER_URL = 'https://livecenter.tiktok.com/producer?lang=en';
const LIVE_DIR = path.join(DATA_DIR, 'live');
const KEYS_DIR = path.join(LIVE_DIR, 'keys');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const RTMP_RE = /rtmps?:\/\/[^\s"'\\<>]+/g;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ensureLiveDirs() {
  ensureDirs();
  for (const d of [LIVE_DIR, KEYS_DIR]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

const jobFile = (id) => path.join(LIVE_DIR, `${id}.json`);
const stopFile = (id) => path.join(LIVE_DIR, `${id}.stop`);
export const logFile = (id) => path.join(LIVE_DIR, `${id}.log`);

export function readJob(id) {
  return JSON.parse(fs.readFileSync(jobFile(id), 'utf8'));
}

function writeJob(job) {
  ensureLiveDirs();
  fs.writeFileSync(jobFile(job.id) + '.tmp', JSON.stringify(job, null, 2), { mode: 0o600 });
  fs.renameSync(jobFile(job.id) + '.tmp', jobFile(job.id));
  return job;
}

function patchJob(id, patch) {
  return writeJob({ ...readJob(id), ...patch, updatedAt: new Date().toISOString() });
}

const mask = (s) => (s ? `${s.slice(0, 6)}…${s.slice(-4)}` : null);

// Tách push URL đầy đủ thành server + key (key là đoạn sau dấu "/" cuối).
function splitPush(url) {
  const clean = url.replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  const i = clean.lastIndexOf('/');
  return { server: clean.slice(0, i), key: clean.slice(i + 1) };
}

function saveKey(account, server, key) {
  ensureLiveDirs();
  const f = path.join(KEYS_DIR, `${validAccount(account)}.json`);
  fs.writeFileSync(f, JSON.stringify({ server, key, savedAt: new Date().toISOString() }), { mode: 0o600 });
}

async function openProducer(page, title) {
  await page.goto(PRODUCER_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
  if (/\/login/.test(page.url())) {
    throw new Error('Session hết hạn: LIVE Producer chuyển về trang đăng nhập. Đăng nhập lại bằng tiktok_login_qr_start.');
  }
  await sleep(2000);
  await dismissPopups(page);
  if (title) {
    const input = page.getByPlaceholder(/title|tiêu đề/i).or(page.getByLabel(/^(Title|Tiêu đề)/i)).first();
    try { await input.fill(title.slice(0, 32), { timeout: 5000 }); } catch {}
  }
}

/** Lấy server URL + stream key từ LIVE Producer. Bắt cả từ response API lẫn từ DOM. */
export async function fetchStreamKey(account, { title } = {}) {
  const found = await withPage(account, async (page) => {
    const urls = new Set();
    page.on('response', async (res) => {
      if (!/webcast|api-live|livecenter/.test(res.url())) return;
      try {
        const t = await res.text();
        for (const m of t.matchAll(RTMP_RE)) urls.add(m[0]);
      } catch {}
    });
    await openProducer(page, title);
    // Một số tài khoản phải bấm tạo key / chọn "Streaming software".
    await clickIfVisible(page.getByRole('button', { name: /^(Generate|Get stream key|Generate stream key|Tạo khoá|Lấy khoá)/i }), 1500);
    await sleep(4000);

    const dom = await page.evaluate(() => {
      const vals = [...document.querySelectorAll('input, textarea')].map((e) => e.value).filter(Boolean);
      const text = document.body.innerText;
      // Ô "Stream key" thường là input/đoạn text ngay sau nhãn.
      let key = null;
      for (const el of document.querySelectorAll('label, div, span, p')) {
        if (/^\s*(Stream key|Khoá luồng|Khóa luồng)\s*$/i.test(el.textContent || '')) {
          const box = el.closest('div')?.parentElement;
          const inp = box?.querySelector('input, textarea');
          key = inp?.value || null;
          if (key) break;
        }
      }
      return { vals, text, key };
    });
    for (const s of [...dom.vals, dom.text]) for (const m of s.matchAll(RTMP_RE)) urls.add(m[0]);

    const list = [...urls].map((u) => u.replace(/\\u0026/g, '&').replace(/\\\//g, '/'));
    // Ưu tiên push URL đầy đủ (có stream-xxx), sau đó server URL + key ở DOM.
    const full = list.find((u) => /\/stream-|[?&](expire|sign)=/.test(u));
    if (full) return splitPush(full);
    if (list.length && dom.key) return { server: list[0].replace(/\/$/, ''), key: dom.key };
    const debug = await dumpDebug(page, 'live-no-key');
    const err = new Error('Không lấy được stream key. Tài khoản có thể chưa có quyền LIVE Producer (thường cần ≥1000 follower/được TikTok cấp quyền). Xem ảnh debug; nếu có key trong LIVE Studio/Producer thì truyền rtmp_url thủ công.');
    err.debug = debug;
    throw err;
  });
  saveKey(account, found.server, found.key);
  return { account, server: found.server, key: found.key };
}

export async function getStreamKey(account, opts) {
  const r = await fetchStreamKey(account, opts);
  return { account, server: r.server, stream_key: mask(r.key), saved: true };
}

/** Bấm "Go LIVE" khi Producer đã nhận được luồng (nút chỉ bật khi có preview). */
export async function goLive(account, { title, timeoutMs = 120_000 } = {}) {
  return withPage(account, async (page) => {
    await openProducer(page, title);
    const btn = page.getByRole('button', { name: /^(Go LIVE|Start LIVE|Phát LIVE|Bắt đầu LIVE|Phát trực tiếp)$/i }).first();
    const deadline = Date.now() + timeoutMs;
    for (let i = 1; Date.now() < deadline; i++) {
      if (await btn.isEnabled().catch(() => false)) {
        await btn.click();
        await sleep(2000);
        await clickIfVisible(page.getByRole('button', { name: /^(Go LIVE|Confirm|OK|Xác nhận|Tiếp tục)$/i }), 1500);
        await sleep(5000);
        const ended = await page.getByRole('button', { name: /^(End LIVE|Kết thúc LIVE|Kết thúc)$/i }).first().isVisible().catch(() => false);
        return { ok: true, confirmed: ended, debug: await dumpDebug(page, 'live-started') };
      }
      await sleep(3000);
      // Preview đôi khi chỉ hiện sau khi tải lại trang.
      if (i % 10 === 0) await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    return { ok: false, error: 'Nút Go LIVE không bật (Producer chưa nhận luồng).', debug: await dumpDebug(page, 'live-no-golive') };
  });
}

export async function endLive(account) {
  return withPage(account, async (page) => {
    await openProducer(page);
    const clicked = await clickIfVisible(page.getByRole('button', { name: /^(End LIVE|Kết thúc LIVE|Kết thúc)$/i }), 5000);
    if (clicked) {
      await sleep(1500);
      await clickIfVisible(page.getByRole('button', { name: /^(End now|End|Confirm|Kết thúc ngay|Kết thúc|Xác nhận)$/i }), 3000);
      await sleep(3000);
    }
    return { ok: clicked };
  });
}

// ---------- ffmpeg ----------

const isUrl = (s) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
const isLiveInput = (s) => /^(rtmps?|rtsp|srt|udp|tcp):/i.test(s) || /\.m3u8(\?|$)/i.test(s);

function hasAudio(src) {
  const r = spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', src], { encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout.trim().length > 0 : true;
}

function encodeArgs(job) {
  const [w, h] = job.orientation === 'landscape' ? [1280, 720] : [720, 1280];
  const vb = job.videoBitrateKbps || 2500;
  return [
    '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high',
    '-b:v', `${vb}k`, '-maxrate', `${vb}k`, '-bufsize', `${vb * 2}k`, '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
  ];
}

// File nguồn được chuẩn hoá một lần (cùng khung hình, fps, GOP, có audio) để ghép playlist đúng timestamp
// và lúc live chỉ cần -c copy.
export async function prepareSources(job, log = () => {}) {
  const dir = path.join(LIVE_DIR, job.id);
  fs.mkdirSync(dir, { recursive: true });
  const sources = Array.isArray(job.source) ? job.source : [job.source];
  const parts = [];
  for (const [i, src] of sources.entries()) {
    const out = path.join(dir, `part-${i}.mp4`);
    if (!fs.existsSync(out)) {
      log(`chuẩn hoá ${src}`);
      const audio = hasAudio(src);
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src];
      if (!audio) args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
      args.push('-map', '0:v:0', '-map', audio ? '0:a:0' : '1:a:0', ...encodeArgs(job));
      if (!audio) args.push('-shortest');
      args.push('-movflags', '+faststart', out + '.tmp.mp4');
      const code = await new Promise((r) => spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'inherit'] }).once('exit', r));
      if (code !== 0) throw new Error(`Chuẩn hoá video lỗi (ffmpeg mã ${code}): ${src}`);
      fs.renameSync(out + '.tmp.mp4', out);
    }
    parts.push(out);
  }
  const list = path.join(dir, 'concat.txt');
  fs.writeFileSync(list, parts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  return list;
}

export function buildFfmpegArgs(job, output, list) {
  const args = ['-hide_banner', '-loglevel', 'warning', '-stats'];
  if (list) {
    args.push('-re');
    if (job.loop) args.push('-stream_loop', '-1');
    args.push('-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy');
  } else {
    const src = job.source;
    if (isLiveInput(src)) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
    else args.push('-re');
    args.push('-i', src);
    const audio = hasAudio(src);
    if (!audio) args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
    args.push('-map', '0:v:0', '-map', audio ? '0:a:0' : '1:a:0', ...encodeArgs(job), '-tune', 'zerolatency');
  }
  args.push('-f', 'flv', '-flvflags', 'no_duration_filesize', output);
  return args;
}

// ---------- quản lý phiên live ----------

export function createLive(o) {
  validAccount(o.account);
  const sources = Array.isArray(o.source) ? o.source : [o.source];
  if (!sources.length || !sources[0]) throw new Error('Cần source: file video, danh sách file, hoặc URL luồng (rtmp/rtsp/srt/m3u8/http).');
  for (const s of sources) {
    if (!isUrl(s) && !fs.existsSync(s)) throw new Error(`Không thấy file nguồn: ${s}`);
  }
  if (sources.length > 1 && sources.some(isUrl)) throw new Error('Playlist chỉ nhận file trên server.');
  const startAt = o.startAt ? new Date(o.startAt) : new Date();
  if (Number.isNaN(startAt.getTime())) throw new Error(`start_at không hợp lệ: ${o.startAt}`);
  if (o.rtmpUrl && !/^rtmps?:\/\//.test(o.rtmpUrl)) throw new Error('rtmp_url phải bắt đầu bằng rtmp:// hoặc rtmps://');
  ensureLiveDirs();
  const id = 'live-' + crypto.randomUUID().slice(0, 8);
  if (o.rtmpUrl) {
    const { server, key } = splitPush(o.rtmpUrl);
    fs.writeFileSync(path.join(KEYS_DIR, `${id}.json`), JSON.stringify({ server, key }), { mode: 0o600 });
  }
  return writeJob({
    id,
    account: o.account,
    source: sources.length > 1 ? sources.map((s) => path.resolve(s)) : (isUrl(sources[0]) ? sources[0] : path.resolve(sources[0])),
    loop: o.loop ?? true,
    durationMinutes: o.durationMinutes ?? null,
    startAt: startAt.toISOString(),
    orientation: o.orientation || 'portrait',
    title: o.title || null,
    goLive: o.goLive ?? true,
    manualKey: Boolean(o.rtmpUrl),
    videoBitrateKbps: o.videoBitrateKbps || 2500,
    state: 'scheduled',
    createdAt: new Date().toISOString(),
  });
}

export function listLives({ active } = {}) {
  ensureLiveDirs();
  return fs.readdirSync(LIVE_DIR)
    .filter((f) => /^live-[a-f0-9]+\.json$/.test(f))
    .map((f) => liveStatus(f.slice(0, -5)))
    .filter((j) => !active || !['ended', 'error', 'cancelled'].includes(j.state))
    .sort((a, b) => a.startAt.localeCompare(b.startAt));
}

function runnerAlive(job) {
  try { if (job.pid) { process.kill(job.pid, 0); return true; } } catch {}
  return false;
}

export function liveStatus(id) {
  const job = readJob(id);
  const alive = runnerAlive(job);
  if (!alive && !['ended', 'error', 'cancelled'].includes(job.state) && job.pid) job.state += ' (runner đã dừng)';
  let lastStats = null;
  try {
    const tail = fs.readFileSync(logFile(id), 'utf8').slice(-4000).split(/[\r\n]/).filter((l) => l.includes('time='));
    lastStats = tail.at(-1)?.trim() || null;
  } catch {}
  return { ...job, runnerAlive: alive, lastStats };
}

export function requestStop(id) {
  const job = readJob(id);
  fs.writeFileSync(stopFile(id), new Date().toISOString());
  if (job.state === 'scheduled' && !runnerAlive(job)) return patchJob(id, { state: 'cancelled' });
  if (runnerAlive(job)) { try { process.kill(job.pid, 'SIGTERM'); } catch {} }
  return { id, stopping: true };
}

/** Thân tiến trình runner: chờ tới giờ → lấy key → ffmpeg → Go LIVE → giữ tới hết giờ/khi dừng → End LIVE. */
export async function runLive(id, log = (m) => console.error(`[${new Date().toISOString()}] ${m}`)) {
  let job = patchJob(id, { pid: process.pid, state: 'scheduled' });
  let stop = false;
  const onSig = () => { stop = true; };
  process.on('SIGTERM', onSig);
  process.on('SIGINT', onSig);
  const stopRequested = () => stop || fs.existsSync(stopFile(id));
  let ff = null;

  try {
    const fileSource = !isUrl(Array.isArray(job.source) ? job.source[0] : job.source);
    let list = null;
    if (fileSource) {
      patchJob(id, { state: 'preparing' });
      list = await prepareSources(job, log);
      patchJob(id, { state: 'scheduled' });
    }
    while (Date.now() < new Date(job.startAt).getTime()) {
      if (stopRequested()) { patchJob(id, { state: 'cancelled' }); return; }
      await sleep(5000);
    }

    patchJob(id, { state: 'starting' });
    let output = process.env.TIKTOK_LIVE_OUTPUT || null; // chỉ để test (ghi ra file .flv)
    if (!output) {
      let k = job.manualKey ? JSON.parse(fs.readFileSync(path.join(KEYS_DIR, `${id}.json`), 'utf8')) : null;
      if (!k) {
        log('lấy stream key từ LIVE Producer');
        k = await fetchStreamKey(job.account, { title: job.title });
      }
      output = `${k.server.replace(/\/$/, '')}/${k.key}`;
    }

    const endAt = job.durationMinutes ? Date.now() + job.durationMinutes * 60_000 : Infinity;
    const live = isLiveInput(Array.isArray(job.source) ? job.source[0] : job.source);
    let restarts = 0;
    let wentLive = false;
    const out = fs.openSync(logFile(id), 'a');

    while (!stopRequested() && Date.now() < endAt) {
      const args = buildFfmpegArgs(job, output, list);
      log(`ffmpeg bắt đầu (lần ${restarts + 1})`);
      ff = spawn(FFMPEG, args, { stdio: ['ignore', out, out] });
      const exited = new Promise((r) => ff.once('exit', (code) => r(code)));
      patchJob(id, { state: 'streaming', ffmpegPid: ff.pid, streamStartedAt: new Date().toISOString() });

      if (job.goLive && !wentLive && !process.env.TIKTOK_LIVE_OUTPUT) {
        await sleep(15_000);
        log('bấm Go LIVE');
        const r = await goLive(job.account, { title: job.title }).catch((e) => ({ ok: false, error: e.message, debug: e.debug }));
        patchJob(id, { goLiveResult: r, state: r.ok ? 'live' : 'streaming' });
        wentLive = r.ok;
        if (!r.ok) log(`Go LIVE lỗi: ${r.error}`);
      }

      // Chờ ffmpeg thoát, hết giờ, hoặc lệnh dừng.
      let code;
      while (code === undefined) {
        code = await Promise.race([exited, sleep(3000).then(() => undefined)]);
        if (code === undefined && (stopRequested() || Date.now() >= endAt)) {
          ff.kill('SIGINT');
          code = await Promise.race([exited, sleep(10_000).then(() => { ff.kill('SIGKILL'); return exited; })]);
          break;
        }
      }
      ff = null;
      if (stopRequested() || Date.now() >= endAt) break;
      // File không lặp phát xong là kết thúc bình thường.
      if (!live && !job.loop && code === 0) break;
      if (++restarts > 5) throw new Error(`ffmpeg dừng liên tục (mã ${code}), xem log ${logFile(id)}`);
      log(`ffmpeg thoát mã ${code}, khởi động lại sau 5s`);
      await sleep(5000);
      job = readJob(id);
    }

    patchJob(id, { state: 'stopping' });
    if (job.goLive && !process.env.TIKTOK_LIVE_OUTPUT) {
      log('bấm End LIVE');
      const r = await endLive(job.account).catch((e) => ({ ok: false, error: e.message }));
      patchJob(id, { endLiveResult: r });
    }
    patchJob(id, { state: 'ended', endedAt: new Date().toISOString() });
    log('kết thúc');
  } catch (e) {
    log(`lỗi: ${e.message}`);
    patchJob(id, { state: 'error', error: e.message, debug: e.debug, endedAt: new Date().toISOString() });
    process.exitCode = 1;
  } finally {
    if (ff) ff.kill('SIGKILL');
    fs.rmSync(stopFile(id), { force: true });
    if (job.manualKey) fs.rmSync(path.join(KEYS_DIR, `${id}.json`), { force: true });
    fs.rmSync(path.join(LIVE_DIR, id), { recursive: true, force: true });
  }
}
