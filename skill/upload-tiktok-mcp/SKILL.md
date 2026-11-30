---
name: upload-tiktok-mcp
description: Tự động đăng video và phát LIVE TikTok qua MCP server "tiktok" chạy headless trên server ChatWork, dùng session trình duyệt (đăng nhập quét QR hoặc import cookie), không cần máy người dùng bật. Có hẹn giờ đăng, phát LIVE từ file/playlist/luồng (hẹn giờ, tự dừng), nhiều tài khoản. Dùng khi người dùng muốn đăng bài/video TikTok, live TikTok, hẹn lịch đăng TikTok, đăng nhập/nhập cookie TikTok, hoặc kiểm tra bài hẹn giờ.
---

# Đăng bài TikTok tự động (MCP `tiktok`)

MCP server Node + Playwright, mở **TikTok Studio** (`tiktok.com/tiktokstudio/upload`) bằng Chromium headless
**trong container**, dùng cookie session đã lưu. Máy người dùng tắt hay trình duyệt đóng đều không ảnh hưởng.
Bài hẹn giờ nằm trong hàng đợi trên server, worker nền tự đăng khi tới giờ.

- Mã nguồn chạy: `/workspace/tiktok-mcp` (`src/server.mjs` MCP, `src/cli.mjs` CLI cùng lõi)
- Dữ liệu: `/workspace/tiktok-mcp/.data/` (`sessions/*.json` quyền 600, `queue.json`, `debug/`, `worker.log`).
  Đổi bằng env `TIKTOK_MCP_DATA`.
- Đăng ký MCP: `/workspace/.mcp.json` → server `tiktok`, chạy qua `reap-run` (bắt buộc, xem skill `chromium-khong-zombie`).

## Cài đặt (chỉ khi `/workspace/tiktok-mcp` chưa có)

```bash
bash <thư-mục-skill>/scripts/setup.sh     # copy server/ → /workspace/tiktok-mcp, pnpm install, ghi /workspace/.mcp.json
```
Cần `/usr/bin/chromium` (đổi bằng `CHROMIUM_PATH`) và `/workspace/.toolchain/bin/reap-run`.
Sau khi thêm vào `.mcp.json` phải **mở phiên chat mới** thì tool `mcp__tiktok__*` mới xuất hiện. Trong lúc chưa có
tool MCP, dùng CLI (mục cuối), nhớ bọc `reap-run`.

## Quy trình

### 1. Đăng nhập (một lần cho mỗi tài khoản)

**Cách A: quét QR (khuyên dùng, không cần export gì)**
1. `tiktok_login_qr_start {account}` → trả ảnh QR (cũng lưu ở `.data/qr/<account>.png`). Gửi ảnh cho người dùng.
2. Người dùng mở app TikTok → Hồ sơ → ☰ → biểu tượng quét (hoặc ô tìm kiếm → quét) → quét → xác nhận.
3. `tiktok_login_qr_status {account}` cho tới khi `state: ok` (có `username`). Mã đổi thì status trả ảnh mới.
   Chờ tối đa 5 phút, quá thì `expired` → gọi lại start.

**Cách B: import cookie từ trình duyệt đang đăng nhập**
1. Người dùng cài extension *Cookie-Editor* hoặc *Get cookies.txt LOCALLY*, mở `tiktok.com` (đã đăng nhập),
   Export (JSON hoặc Netscape). Hoặc DevTools → Application → Cookies → copy chuỗi `sessionid=...; sid_tt=...`.
2. Người dùng upload file/paste nội dung → `tiktok_import_session {account, cookies | cookies_file}`.
   Tool tự kiểm tra; `check.loggedIn: true` là xong.
**Cách C: lấy phiên từ Brave/Chrome trên Mac (khi người dùng muốn dùng đúng phiên trình duyệt của họ)**
- Đọc thẳng cookie Brave từ xa thường hỏng: Brave mã hoá cookie bằng khoá Keychain "Brave Safe Storage", Keychain
  từ chối khi Mac khoá màn hình hoặc lệnh chạy qua SSH/agent. Đừng thử lặp lại kiểu đó; cũng đừng dùng các profile
  Brave automation (profile riêng, chưa đăng nhập → TikTok trả `error_code: 13`, không chứng minh profile thường mất phiên).
- Cách làm: người dùng chạy **một lần** `scripts/export-brave-cookies.py` trong Terminal trên Mac lúc đang mở khoá
  (`--list-profiles` để chọn profile, `--profile "Profile 1"`, `--browser chrome|edge`), bấm Allow Keychain,
  rồi upload `tiktok-cookies.json` lên chat → `tiktok_import_session {account, cookies_file}` → xoá file trên Mac.
  Sau đó server tự giữ/làm mới phiên, Mac khoá hay tắt không ảnh hưởng.
- Script báo "không có cookie sessionid" = profile đó chưa đăng nhập TikTok.

- `error_code: 13` trong kết quả check = cookie không còn phiên hợp lệ (chưa đăng nhập hoặc sessionid đã bị huỷ).
- Phải có cookie `sessionid`. Cookie chỉ giữ trong `.data/sessions`, **không in ra chat**, không commit.
- Sau khi import, người dùng **không bấm Đăng xuất** trên trình duyệt đó (đăng xuất sẽ huỷ session ở server).

### 2. Đăng ngay
```
tiktok_post_video {account, video, caption?, privacy?: public|friends|private,
                   allow_comment?, allow_duet?, allow_stitch?, dry_run?}
```
- `video`: file trên server (vd `/workspace/.chatwork-uploads/x.mp4`) hoặc URL http(s). mp4/mov/webm.
- `caption` ≤ 4000 ký tự, `#hashtag`, `@mention`, xuống dòng `\n`.
- **Lần đầu với tài khoản/caption mới: chạy `dry_run: true` trước**, mở ảnh `debug.screenshot` (Read) để người dùng
  duyệt, rồi mới đăng thật.
- Kết quả `ok: true` kèm `postUrl` (nếu lấy được). `ok: false` với lỗi "chưa thấy xác nhận": **không đăng lại ngay**,
  mở ảnh debug và nhắc người dùng xem mục Quản lý bài đăng để tránh đăng trùng.

### 3. Hẹn giờ
- `tiktok_schedule_post {...như trên, run_at: "2026-12-01T20:00:00+07:00"}` → job `pending`.
- Kết quả có `worker.alive`; nếu `false` gọi `tiktok_start_worker`. MCP server cũng tự bật worker khi khởi động
  mà còn job chờ (tắt bằng `TIKTOK_AUTOSTART_WORKER=0`).
- `tiktok_list_scheduled {status?}`, `tiktok_cancel_scheduled {id}`, `tiktok_run_due` (đăng ngay job tới hạn),
  `tiktok_worker_status`.
- Trạng thái job: `pending` → `running` → `done` | `failed` (hết 3 lần thử, hoặc session hết hạn) |
  `unknown` (đã bấm Đăng mà không xác nhận được, hoặc worker chết giữa chừng — phải kiểm tra tay) | `cancelled`.
- File video hẹn giờ phải còn nằm nguyên tới lúc đăng; URL thì tải lúc đăng.

### 4. Bảo trì session
- `tiktok_list_accounts` xem `lastStatus`, `sessionExpires`. `tiktok_check_session` mở TikTok để xác nhận và
  **làm mới cookie** (mỗi lần chạy đều ghi lại cookie mới) — nên check định kỳ vài ngày một lần nếu ít đăng.
- `logged_out` → đăng nhập lại (bước 1).

### 5. Phát TikTok LIVE từ server
Runner nền (bọc reap-run) dùng ffmpeg đẩy RTMP tới TikTok; máy người dùng tắt vẫn live. Cần `ffmpeg`/`ffprobe`
(`/opt/shared/bin`, bản static; đổi bằng `FFMPEG_PATH`/`FFPROBE_PATH`).
- **Điều kiện**: tài khoản phải được TikTok cấp quyền LIVE Producer/stream key (thường ≥1000 follower, đủ 18 tuổi,
  tuỳ khu vực). Không có quyền thì `tiktok_live_stream_key` báo lỗi kèm ảnh debug.
- `tiktok_live_stream_key {account}`: kiểm tra quyền, lấy server URL + key ở `livecenter.tiktok.com/producer`,
  lưu `.data/live/keys/` (600), chỉ trả key dạng che. **Không in key đầy đủ ra chat.**
- `tiktok_live_start {account, source, loop?, duration_minutes?, start_at?, orientation?, title?, go_live?, rtmp_url?, video_bitrate_kbps?}`
  - `source`: file, mảng file (playlist), hoặc URL luồng `rtmp/rtsp/srt/m3u8/http` để tiếp sóng. YouTube cần
    lấy URL m3u8 trước (yt-dlp), tool không tự lấy.
  - File được **chuẩn hoá một lần** (720x1280 dọc hoặc 1280x720 ngang, 30fps, GOP 2s, thêm audio trống nếu thiếu)
    ngay khi tạo phiên, kể cả khi hẹn giờ; lúc live chỉ copy luồng nên gần như không tốn CPU. Luồng URL thì
    transcode trực tiếp và tự kết nối lại (tối đa 5 lần).
  - `loop` mặc định true; `duration_minutes` để tự dừng; `go_live` (mặc định true) tự bấm Go LIVE khi Producer
    nhận được luồng và End LIVE khi kết thúc. `rtmp_url` = push URL đầy đủ nếu người dùng có sẵn từ LIVE Studio/Producer.
- `tiktok_live_status {id?}`: `state` lần lượt là preparing, scheduled, starting, streaming, live, stopping, rồi kết thúc
  bằng ended, error hoặc cancelled. Kèm `lastStats` (dòng thống kê ffmpeg), `goLiveResult.debug` (ảnh Producer sau khi
  bấm Go LIVE: luôn Read để xác nhận đã lên sóng).
- `tiktok_live_stop {id}`: dừng ffmpeg + End LIVE, hoặc huỷ lịch.
- Phiên hẹn giờ mà runner mất do container restart thì MCP server tự chạy lại khi khởi động.
- Test không cần TikTok: env `TIKTOK_LIVE_OUTPUT=/tmp/x.flv` để ghi ra file thay vì RTMP, bỏ qua Go LIVE.
- **Lần đầu với tài khoản thật**: chạy `tiktok_live_start` với `duration_minutes: 3`, `title` rõ ràng, theo dõi
  status + ảnh debug; selector Producer chưa được kiểm chứng với tài khoản thật, sửa trong `src/live.mjs`
  (`openProducer`, `fetchStreamKey`, `goLive`, `endLive`).

## Xử lý lỗi
- Mọi lỗi trong trình duyệt trả về `debug.screenshot` + `debug.html` trong `.data/debug/`. **Luôn Read ảnh** trước khi
  kết luận. Giao diện TikTok Studio đổi thường xuyên: nếu selector hỏng, sửa trong `src/tiktok.mjs`
  (`typeCaption`, `postButton`, `setPrivacy`, `waitPosted`, `dismissPopups`) rồi cập nhật lại `server/` trong skill.
- Captcha/"verify it's you": session bị nghi ngờ (IP/thiết bị lạ) → người dùng đăng nhập lại bằng QR (QR tạo session
  ngay trên server nên ổn định hơn cookie copy từ máy khác).
- `Account "x" đang bận`: một lệnh khác (worker/tool) đang dùng account đó, chờ rồi thử lại.
- Sau mỗi lần chạy kiểm tra `ps -eo stat= | grep -c '^Z'` = 0.

## Giới hạn
- Chỉ video (TikTok web chưa hỗ trợ ổn định đăng ảnh/carousel qua Studio). Không chỉnh nhạc/hiệu ứng, không gắn sản phẩm.
- Đây là tự động hoá giao diện web, không phải API chính thức: TikTok có thể đổi UI hoặc hạn chế tài khoản đăng
  dồn dập. Giữ nhịp đăng như người thật (vài bài/ngày), không dùng để spam.
- Cookie session = quyền đăng nhập tài khoản: chỉ lưu tài khoản người dùng được phép quản lý.

## CLI (khi chưa có tool MCP, hoặc cho cron)
```bash
cd /workspace/tiktok-mcp; R=/workspace/.toolchain/bin/reap-run
$R node src/cli.mjs login-qr --account shop        # ảnh QR ở .data/qr/shop.png, Read để gửi người dùng
node src/cli.mjs import --account shop --file cookies.json
$R node src/cli.mjs check --account shop
$R node src/cli.mjs post --account shop --video a.mp4 --caption-file cap.txt --privacy public --dry-run
node src/cli.mjs schedule --account shop --video /abs/a.mp4 --caption "..." --at 2026-12-01T20:00:00+07:00
$R node src/cli.mjs run-due                         # một lượt, hợp cho cron
nohup $R node src/cli.mjs worker >> .data/worker.log 2>&1 &   # worker nền (đã bọc reap-run)
node src/cli.mjs queue | worker-status | cancel --id X | accounts
```
Lệnh `login-qr` chạy tới khi quét xong (≤5 phút): chạy nền (`run_in_background`) rồi Read ảnh QR.
