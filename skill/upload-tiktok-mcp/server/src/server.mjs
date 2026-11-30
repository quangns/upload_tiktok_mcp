#!/usr/bin/env node
// MCP server (stdio) đăng TikTok bằng session trình duyệt. Chạy qua reap-run để không để lại zombie Chromium.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { importSession, listAccounts, deleteSession, DATA_DIR, ensureDirs } from './session.mjs';
import { checkSession, uploadVideo, qrPaths, readQrStatus } from './tiktok.mjs';
import { schedulePost, listJobs, cancelJob, runDue, workerStatus } from './queue.mjs';
import { getStreamKey, createLive, liveStatus, listLives, requestStop } from './live.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAP_RUN = process.env.REAP_RUN || '/workspace/.toolchain/bin/reap-run';

const server = new McpServer({ name: 'tiktok', version: '0.1.0' });

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: e.message, debug: e.debug }, null, 2) }] });
const tool = (name, description, schema, fn) =>
  server.registerTool(name, { description, inputSchema: schema }, async (args) => {
    try { return ok(await fn(args)); } catch (e) { return fail(e); }
  });

const account = z.string().describe('Tên gợi nhớ của tài khoản, ví dụ "shop-chinh"');
const postSchema = {
  account,
  video: z.string().describe('Đường dẫn file video trên server (mp4/mov/webm) hoặc URL http(s)'),
  caption: z.string().max(4000).optional().describe('Nội dung bài, có thể kèm #hashtag và @mention, xuống dòng bằng \\n'),
  privacy: z.enum(['public', 'friends', 'private']).optional().describe('Ai được xem; bỏ trống = mặc định tài khoản'),
  allow_comment: z.boolean().optional(),
  allow_duet: z.boolean().optional(),
  allow_stitch: z.boolean().optional(),
};
const toPost = (a) => ({
  account: a.account, video: a.video, caption: a.caption, privacy: a.privacy,
  allowComment: a.allow_comment, allowDuet: a.allow_duet, allowStitch: a.allow_stitch,
});

tool('tiktok_import_session',
  'Lưu session TikTok từ cookie export ở trình duyệt (JSON Cookie-Editor/J2TEAM, Netscape cookies.txt, hoặc chuỗi header Cookie). Truyền cookies (nội dung) hoặc cookies_file (đường dẫn file đã upload).',
  { account, cookies: z.string().optional(), cookies_file: z.string().optional(), verify: z.boolean().optional().describe('Mở TikTok kiểm tra luôn (mặc định true)') },
  async (a) => {
    const raw = a.cookies ?? (a.cookies_file ? fs.readFileSync(a.cookies_file, 'utf8') : null);
    if (!raw) throw new Error('Cần cookies hoặc cookies_file');
    const r = importSession(a.account, raw);
    if (a.verify === false) return r;
    return { ...r, check: await checkSession(a.account) };
  });

// Chạy tiến trình nền (bọc reap-run) cho các việc sống lâu hơn một lần gọi tool.
function spawnCli(args, logName) {
  ensureDirs();
  const out = fs.openSync(path.join(DATA_DIR, logName), 'a');
  const cmd = fs.existsSync(REAP_RUN) ? [REAP_RUN, process.execPath] : [process.execPath];
  const child = spawn(cmd[0], [...cmd.slice(1), path.join(HERE, 'cli.mjs'), ...args], {
    detached: true, stdio: ['ignore', out, out], env: process.env,
  });
  child.unref();
  return child.pid;
}

function qrResult(acc) {
  const st = readQrStatus(acc) || { state: 'none' };
  const { png } = qrPaths(acc);
  const content = [{ type: 'text', text: JSON.stringify({ account: acc, ...st }, null, 2) }];
  if (st.state === 'waiting' && fs.existsSync(png)) {
    content.push({ type: 'image', data: fs.readFileSync(png).toString('base64'), mimeType: 'image/png' });
  }
  return { content };
}

server.registerTool('tiktok_login_qr_start', {
  description: 'Đăng nhập TikTok bằng mã QR: mở trang login trên server, trả về ảnh QR (kèm đường dẫn file) để người dùng quét bằng app TikTok (Hồ sơ → ☰ → Quét mã). Mã tự làm mới; chờ tối đa 5 phút. Dùng tiktok_login_qr_status để lấy mã mới/kết quả.',
  inputSchema: { account },
}, async (a) => {
  try {
    const cur = readQrStatus(a.account);
    let running = false;
    try { if (cur?.pid && ['starting', 'waiting'].includes(cur.state)) { process.kill(cur.pid, 0); running = true; } } catch {}
    if (!running) {
      fs.rmSync(qrPaths(a.account).status, { force: true });
      spawnCli(['login-qr', '--account', a.account], `login-${a.account}.log`);
    }
    for (let i = 0; i < 40; i++) {
      const st = readQrStatus(a.account);
      if (st && st.state !== 'starting') break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return qrResult(a.account);
  } catch (e) { return fail(e); }
});

server.registerTool('tiktok_login_qr_status', {
  description: 'Xem trạng thái đăng nhập QR: waiting (kèm ảnh QR mới nhất), ok (đã lưu session), expired, error.',
  inputSchema: { account },
}, async (a) => qrResult(a.account));

tool('tiktok_list_accounts', 'Liệt kê các account đã lưu session, username, lần kiểm tra cuối, hạn cookie sessionid.', {},
  async () => listAccounts());

tool('tiktok_check_session', 'Mở TikTok Studio bằng session đã lưu để xác nhận còn đăng nhập (đồng thời làm mới cookie).', { account },
  async (a) => checkSession(a.account));

tool('tiktok_delete_session', 'Xoá session đã lưu của một account.', { account },
  async (a) => deleteSession(a.account));

tool('tiktok_post_video',
  'Đăng ngay một video lên TikTok qua TikTok Studio (headless trên server). dry_run=true sẽ điền hết nhưng không bấm Đăng và trả về ảnh chụp để kiểm tra.',
  { ...postSchema, dry_run: z.boolean().optional() },
  async (a) => uploadVideo({ ...toPost(a), dryRun: a.dry_run }));

tool('tiktok_schedule_post',
  'Hẹn giờ đăng video. Job lưu trên server và được worker đăng khi tới giờ, không cần máy người dùng bật.',
  { ...postSchema, run_at: z.string().describe('Thời điểm ISO 8601, ví dụ 2026-12-01T20:00:00+07:00') },
  async (a) => {
    const job = schedulePost(toPost(a), a.run_at);
    return { job, worker: workerStatus() };
  });

tool('tiktok_list_scheduled', 'Xem hàng đợi bài hẹn giờ.',
  { status: z.enum(['pending', 'running', 'done', 'failed', 'unknown', 'cancelled']).optional() },
  async (a) => listJobs(a));

tool('tiktok_cancel_scheduled', 'Huỷ một bài hẹn giờ chưa đăng.', { id: z.string() },
  async (a) => cancelJob(a.id));

tool('tiktok_run_due', 'Đăng ngay các bài hẹn giờ đã tới hạn (dùng khi worker không chạy).', {},
  async () => runDue());

tool('tiktok_worker_status', 'Trạng thái worker đăng bài hẹn giờ.', {}, async () => workerStatus());

tool('tiktok_start_worker', 'Khởi động worker nền (bọc reap-run) để tự đăng bài hẹn giờ.', {},
  async () => {
    const st = workerStatus();
    if (st.alive) return { alreadyRunning: true, ...st };
    const launcherPid = spawnCli(['worker'], 'worker.log');
    await new Promise((r) => setTimeout(r, 1500));
    return { started: true, launcherPid, log: path.join(DATA_DIR, 'worker.log'), ...workerStatus() };
  });

tool('tiktok_live_stream_key',
  'Lấy server URL + stream key ở TikTok LIVE Producer bằng session đã lưu (key được lưu trên server, trả về dạng che). Tài khoản phải có quyền LIVE Producer.',
  { account, title: z.string().optional() },
  async (a) => getStreamKey(a.account, { title: a.title }));

tool('tiktok_live_start',
  'Phát TikTok LIVE từ server bằng ffmpeg: nguồn là file video, playlist nhiều file, hoặc URL luồng (rtmp/rtsp/srt/m3u8/http). Tự lấy stream key, bấm Go LIVE, dừng khi hết duration_minutes và bấm End LIVE. start_at để hẹn giờ. Chạy nền, máy người dùng tắt vẫn live.',
  {
    account,
    source: z.union([z.string(), z.array(z.string()).min(1)]).describe('File, mảng file (playlist) hoặc URL luồng'),
    loop: z.boolean().optional().describe('Lặp file/playlist (mặc định true)'),
    duration_minutes: z.number().positive().optional().describe('Tự dừng sau N phút; bỏ trống = tới khi gọi tiktok_live_stop'),
    start_at: z.string().optional().describe('Hẹn giờ ISO 8601; bỏ trống = phát ngay'),
    orientation: z.enum(['portrait', 'landscape']).optional().describe('Mặc định portrait 720x1280'),
    title: z.string().optional().describe('Tiêu đề LIVE (≤32 ký tự)'),
    go_live: z.boolean().optional().describe('Tự bấm Go LIVE/End LIVE ở Producer (mặc định true)'),
    rtmp_url: z.string().optional().describe('Push URL đầy đủ rtmp(s)://server/key nếu đã có sẵn (bỏ qua bước lấy key)'),
    video_bitrate_kbps: z.number().int().min(500).max(8000).optional(),
  },
  async (a) => {
    const job = createLive({
      account: a.account, source: a.source, loop: a.loop, durationMinutes: a.duration_minutes, startAt: a.start_at,
      orientation: a.orientation, title: a.title, goLive: a.go_live, rtmpUrl: a.rtmp_url, videoBitrateKbps: a.video_bitrate_kbps,
    });
    spawnCli(['live-run', '--id', job.id], `live/${job.id}.runner.log`);
    await new Promise((r) => setTimeout(r, 2000));
    return liveStatus(job.id);
  });

tool('tiktok_live_status', 'Trạng thái phiên live (state, runner, dòng thống kê ffmpeg mới nhất). Bỏ trống id = liệt kê tất cả.',
  { id: z.string().optional(), active_only: z.boolean().optional() },
  async (a) => (a.id ? liveStatus(a.id) : listLives({ active: a.active_only })));

tool('tiktok_live_stop', 'Dừng (hoặc huỷ lịch) một phiên live: dừng ffmpeg và bấm End LIVE.', { id: z.string() },
  async (a) => requestStop(a.id));

// Phiên live hẹn giờ mà runner mất (container restart) thì chạy lại runner.
for (const j of listLives({ active: true })) {
  if (j.state === 'scheduled' && !j.runnerAlive) spawnCli(['live-run', '--id', j.id], `live/${j.id}.runner.log`);
}

// Container restart làm mất worker; còn bài chờ thì bật lại.
if (process.env.TIKTOK_AUTOSTART_WORKER !== '0') {
  const st = workerStatus();
  if (!st.alive && st.pending > 0) spawnCli(['worker'], 'worker.log');
}

await server.connect(new StdioServerTransport());
