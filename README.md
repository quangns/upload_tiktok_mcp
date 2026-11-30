# upload_tiktok_mcp

MCP server đăng video TikTok tự động bằng **session trình duyệt**, chạy Chromium headless trên server: máy cá nhân
tắt vẫn đăng được, không cần TikTok API chính thức.

- Đăng nhập bằng **quét QR** (ảnh QR trả qua MCP) hoặc **import cookie** (Cookie-Editor JSON, Netscape cookies.txt, chuỗi `Cookie:`).
- Đăng video ngay (caption, hashtag, quyền xem, bật/tắt comment/duet/stitch), chế độ `dry_run` chụp màn hình để duyệt.
- **Hẹn giờ**: hàng đợi trên server + worker nền, thử lại tối đa 3 lần, tránh đăng trùng.
- Nhiều tài khoản, tự làm mới cookie sau mỗi lần chạy.
- Kèm skill Claude Code `skill/upload-tiktok-mcp`.

## Cài đặt

Cần Node ≥ 20, Chromium (mặc định `/usr/bin/chromium`, đổi bằng `CHROMIUM_PATH`).

```bash
pnpm install
```

Đăng ký với MCP client (ví dụ `.mcp.json` của Claude Code):

```json
{
  "mcpServers": {
    "tiktok": {
      "command": "node",
      "args": ["/đường/dẫn/upload_tiktok_mcp/src/server.mjs"],
      "env": { "TZ": "Asia/Ho_Chi_Minh" }
    }
  }
}
```

Trong container không có init reap tiến trình mồ côi, nên bọc lệnh bằng một subreaper (ví dụ `tini` hoặc
`reap-run`) để Chromium không để lại zombie.

## Lấy phiên từ Brave/Chrome trên máy cá nhân

Cookie Brave/Chrome trên macOS được mã hoá bằng khoá trong Keychain, không đọc được khi Mac khoá màn hình hoặc qua
SSH. Chạy một lần trong Terminal lúc máy đang mở khoá:

```bash
python3 tools/export-brave-cookies.py --list-profiles
python3 tools/export-brave-cookies.py --profile Default --out tiktok-cookies.json   # --browser chrome|edge
node src/cli.mjs import --account shop --file tiktok-cookies.json && rm tiktok-cookies.json
```

Sau đó server tự giữ và làm mới phiên, không cần máy cá nhân nữa. TikTok trả `error_code: 13` nghĩa là cookie không
có phiên hợp lệ (profile chưa đăng nhập hoặc sessionid đã bị huỷ).

## Tool MCP

| Tool | Việc |
|---|---|
| `tiktok_login_qr_start` / `tiktok_login_qr_status` | Đăng nhập bằng QR, trả ảnh QR, chờ quét |
| `tiktok_import_session` | Lưu session từ cookie export |
| `tiktok_list_accounts` / `tiktok_check_session` / `tiktok_delete_session` | Quản lý session |
| `tiktok_post_video` | Đăng ngay (`dry_run` để xem trước) |
| `tiktok_schedule_post` / `tiktok_list_scheduled` / `tiktok_cancel_scheduled` | Hẹn giờ |
| `tiktok_run_due` / `tiktok_start_worker` / `tiktok_worker_status` | Worker đăng bài hẹn giờ |
| `tiktok_live_stream_key` | Lấy server URL + stream key ở LIVE Producer |
| `tiktok_live_start` / `tiktok_live_status` / `tiktok_live_stop` | Phát LIVE từ server (file/playlist/luồng), hẹn giờ, tự dừng |

## LIVE

Cần `ffmpeg`/`ffprobe` và tài khoản có quyền LIVE Producer (stream key). Runner nền chuẩn hoá video một lần
(720x1280 hoặc 1280x720, 30fps, GOP 2s) rồi đẩy RTMP bằng `-c copy`; tự bấm Go LIVE/End LIVE trên
`livecenter.tiktok.com/producer`. Nguồn có thể là URL rtmp/rtsp/srt/m3u8 để tiếp sóng.

```bash
node src/cli.mjs live-start --account shop --source a.mp4 --source b.mp4 --duration 60 --title "Live bán hàng"
node src/cli.mjs lives --active
node src/cli.mjs live-stop --id live-xxxx
TIKTOK_LIVE_OUTPUT=/tmp/test.flv node src/cli.mjs live-start --account x --source a.mp4 --duration 0.2   # test offline
```

## CLI

```bash
node src/cli.mjs login-qr --account shop
node src/cli.mjs post --account shop --video a.mp4 --caption "Xin chào #tiktok" --dry-run
node src/cli.mjs schedule --account shop --video /abs/a.mp4 --caption "..." --at 2026-12-01T20:00:00+07:00
node src/cli.mjs worker
```

`node src/cli.mjs` không tham số để xem đủ lệnh.

## Dữ liệu

Mặc định ở `.data/` (đổi bằng `TIKTOK_MCP_DATA`): `sessions/*.json` (cookie, quyền 600), `queue.json`, `debug/`
(ảnh + HTML khi lỗi), `worker.log`. **Không commit `.data/`**: cookie session tương đương quyền đăng nhập tài khoản.

## Lưu ý

Đây là tự động hoá giao diện web TikTok Studio, không phải API chính thức. TikTok có thể đổi giao diện (sửa selector
trong `src/tiktok.mjs`) hoặc hạn chế tài khoản đăng dồn dập. Chỉ dùng cho tài khoản bạn được phép quản lý, không spam.
Hiện chỉ hỗ trợ video.
