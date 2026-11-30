#!/usr/bin/env bash
# Dựng MCP server tiktok vào /workspace/tiktok-mcp và đăng ký trong /workspace/.mcp.json.
set -euo pipefail
SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${TIKTOK_MCP_DIR:-/workspace/tiktok-mcp}"
REAP=/workspace/.toolchain/bin/reap-run

mkdir -p "$DEST/src"
cp "$SKILL_DIR"/server/package.json "$DEST/"
cp "$SKILL_DIR"/server/src/*.mjs "$DEST/src/"
printf 'node_modules/\n.data/\n' > "$DEST/.gitignore"
(cd "$DEST" && pnpm install --silent)

[ -x "$REAP" ] || echo "CẢNH BÁO: chưa có $REAP, tạo theo skill chromium-khong-zombie trước khi chạy." >&2
[ -x "${CHROMIUM_PATH:-/usr/bin/chromium}" ] || echo "CẢNH BÁO: không thấy Chromium, đặt CHROMIUM_PATH." >&2
command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null || echo "CẢNH BÁO: thiếu ffmpeg/ffprobe (cần cho LIVE). Cài bản static (johnvansickle.com/ffmpeg) vào /opt/shared/ffmpeg rồi link vào /opt/shared/bin." >&2

node - "$DEST" "$REAP" <<'JS'
const fs = require('fs');
const [dest, reap] = process.argv.slice(2);
const f = '/workspace/.mcp.json';
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
cfg.mcpServers = cfg.mcpServers || {};
cfg.mcpServers.tiktok = { command: reap, args: ['node', `${dest}/src/server.mjs`], env: { TZ: 'Asia/Ho_Chi_Minh' } };
fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n');
console.log(`Đã cài vào ${dest}, đăng ký MCP "tiktok" trong ${f}. Mở phiên chat mới để dùng tool.`);
JS
