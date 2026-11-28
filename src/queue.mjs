// Hàng đợi bài hẹn giờ, lưu file JSON; worker (hoặc cron gọi run-due) sẽ đăng khi tới giờ.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, ensureDirs, validAccount } from './session.mjs';
import { uploadVideo } from './tiktok.mjs';

const QUEUE_FILE = path.join(DATA_DIR, 'queue.json');
const MAX_ATTEMPTS = 3;

function read() {
  try { return JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')); } catch { return []; }
}

function write(jobs) {
  ensureDirs();
  fs.writeFileSync(QUEUE_FILE + '.tmp', JSON.stringify(jobs, null, 2), { mode: 0o600 });
  fs.renameSync(QUEUE_FILE + '.tmp', QUEUE_FILE);
}

function update(id, patch) {
  const jobs = read();
  const j = jobs.find((x) => x.id === id);
  if (j) Object.assign(j, patch);
  write(jobs);
  return j;
}

export function schedulePost(post, runAt) {
  validAccount(post.account);
  const t = new Date(runAt);
  if (Number.isNaN(t.getTime())) throw new Error(`Thời điểm không hợp lệ: ${runAt} (dùng ISO 8601, ví dụ 2026-12-01T20:00:00+07:00)`);
  if (!/^https?:\/\//i.test(post.video) && !fs.existsSync(post.video)) throw new Error(`Không thấy file video: ${post.video}`);
  const job = {
    id: crypto.randomUUID().slice(0, 8),
    status: 'pending',
    runAt: t.toISOString(),
    createdAt: new Date().toISOString(),
    attempts: 0,
    post: { ...post, video: /^https?:\/\//i.test(post.video) ? post.video : path.resolve(post.video) },
  };
  const jobs = read();
  jobs.push(job);
  write(jobs);
  return job;
}

export function listJobs({ status } = {}) {
  return read().filter((j) => !status || j.status === status);
}

export function cancelJob(id) {
  const j = read().find((x) => x.id === id);
  if (!j) throw new Error(`Không thấy job ${id}`);
  if (j.status !== 'pending' && j.status !== 'failed') throw new Error(`Job ${id} đang ở trạng thái ${j.status}, không huỷ được`);
  return update(id, { status: 'cancelled' });
}

// Đăng các job đã tới giờ, tuần tự. Job "running" quá 30 phút (worker chết giữa chừng) coi là chưa rõ,
// chuyển "unknown" để người dùng kiểm tra tay, tránh đăng trùng.
export async function runDue(log = console.error) {
  const now = Date.now();
  for (const j of read()) {
    if (j.status === 'running' && now - new Date(j.startedAt).getTime() > 30 * 60_000) {
      update(j.id, { status: 'unknown', error: 'Worker dừng giữa chừng; kiểm tra trên TikTok trước khi đăng lại.' });
    }
  }
  const due = read().filter((j) => j.status === 'pending' && new Date(j.runAt).getTime() <= now);
  const results = [];
  for (const j of due) {
    log(`[queue] đăng job ${j.id} (${j.post.account})`);
    update(j.id, { status: 'running', startedAt: new Date().toISOString(), attempts: j.attempts + 1 });
    let r;
    try {
      r = await uploadVideo(j.post);
    } catch (e) {
      r = { ok: false, error: e.message, debug: e.debug };
    }
    let status;
    if (r.ok) status = 'done';
    else if (/chưa thấy xác nhận/.test(r.error || '')) status = 'unknown';
    else if (/Session hết hạn/.test(r.error || '') || j.attempts + 1 >= MAX_ATTEMPTS) status = 'failed';
    else status = 'pending';
    const patch = { status, finishedAt: new Date().toISOString(), result: r };
    if (status === 'pending') patch.runAt = new Date(Date.now() + 5 * 60_000).toISOString();
    update(j.id, patch);
    log(`[queue] job ${j.id}: ${status}${r.error ? ' - ' + r.error : ''}`);
    results.push({ id: j.id, status, ...r });
  }
  return results;
}

export async function worker({ intervalMs = 60_000, log = console.error } = {}) {
  log(`[worker] chạy, kiểm tra mỗi ${intervalMs / 1000}s, dữ liệu ở ${DATA_DIR}`);
  fs.writeFileSync(path.join(DATA_DIR, 'worker.pid'), String(process.pid));
  for (;;) {
    try { await runDue(log); } catch (e) { log(`[worker] lỗi: ${e.message}`); }
    fs.writeFileSync(path.join(DATA_DIR, 'worker.heartbeat'), new Date().toISOString());
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function workerStatus() {
  let pid = null, alive = false, heartbeat = null;
  try { pid = Number(fs.readFileSync(path.join(DATA_DIR, 'worker.pid'), 'utf8')); process.kill(pid, 0); alive = true; } catch {}
  try { heartbeat = fs.readFileSync(path.join(DATA_DIR, 'worker.heartbeat'), 'utf8'); } catch {}
  return { pid, alive, heartbeat, pending: listJobs({ status: 'pending' }).length };
}
