#!/usr/bin/env node
// CLI dùng chung lõi với MCP server: tiện cho cron, script, hoặc khi không có MCP client.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { importSession, listAccounts, deleteSession } from './session.mjs';
import { checkSession, uploadVideo, loginWithQr } from './tiktok.mjs';
import { schedulePost, listJobs, cancelJob, runDue, worker, workerStatus } from './queue.mjs';

const HELP = `Dùng: node src/cli.mjs <lệnh> [tuỳ chọn]

  login-qr --account A                            Đăng nhập bằng quét QR (ảnh ở .data/qr/A.png)
  import   --account A --file cookies.json        Lưu session từ cookie export
  accounts                                        Liệt kê account
  check    --account A                            Kiểm tra session còn đăng nhập
  delete   --account A                            Xoá session
  post     --account A --video F [--caption C] [--privacy public|friends|private]
           [--no-comment] [--no-duet] [--no-stitch] [--dry-run]
  schedule --account A --video F --at ISO [...tuỳ chọn như post]
  queue    [--status pending]                     Xem hàng đợi
  cancel   --id ID                                Huỷ job
  run-due                                         Đăng các job tới hạn (dùng cho cron)
  worker   [--interval 60]                        Chạy vòng lặp đăng job (bọc reap-run)
  worker-status

Luôn chạy qua /workspace/.toolchain/bin/reap-run khi lệnh có mở trình duyệt.`;

const [cmd, ...rest] = process.argv.slice(2);
const { values: v } = parseArgs({
  args: rest,
  options: {
    account: { type: 'string' }, file: { type: 'string' }, video: { type: 'string' },
    caption: { type: 'string' }, 'caption-file': { type: 'string' }, privacy: { type: 'string' },
    'no-comment': { type: 'boolean' }, 'no-duet': { type: 'boolean' }, 'no-stitch': { type: 'boolean' },
    'dry-run': { type: 'boolean' }, at: { type: 'string' }, status: { type: 'string' },
    id: { type: 'string' }, interval: { type: 'string' },
  },
});

const post = () => ({
  account: v.account, video: v.video,
  caption: v['caption-file'] ? fs.readFileSync(v['caption-file'], 'utf8') : v.caption,
  privacy: v.privacy,
  allowComment: v['no-comment'] ? false : undefined,
  allowDuet: v['no-duet'] ? false : undefined,
  allowStitch: v['no-stitch'] ? false : undefined,
});

const run = {
  'login-qr': () => loginWithQr(v.account),
  import: () => importSession(v.account, fs.readFileSync(v.file, 'utf8')),
  accounts: () => listAccounts(),
  check: () => checkSession(v.account),
  delete: () => deleteSession(v.account),
  post: () => uploadVideo({ ...post(), dryRun: v['dry-run'] }),
  schedule: () => schedulePost(post(), v.at),
  queue: () => listJobs({ status: v.status }),
  cancel: () => cancelJob(v.id),
  'run-due': () => runDue(),
  worker: () => worker({ intervalMs: (Number(v.interval) || 60) * 1000 }),
  'worker-status': () => workerStatus(),
}[cmd];

if (!run) {
  console.log(HELP);
  process.exit(cmd ? 1 : 0);
}
try {
  const r = await run();
  console.log(JSON.stringify(r, null, 2));
  process.exit(r && (r.ok === false || r.loggedIn === false) ? 2 : 0);
} catch (e) {
  console.error(JSON.stringify({ error: e.message, debug: e.debug }, null, 2));
  process.exit(1);
}
