#!/usr/bin/env python3
"""Xuất cookie TikTok từ Brave (hoặc Chrome/Edge) đang đăng nhập ra JSON để import vào upload_tiktok_mcp.

Chạy MỘT LẦN trên máy có trình duyệt, khi máy đang mở khoá, trong Terminal của phiên đồ hoạ (không qua SSH):
    python3 export-brave-cookies.py                       # Brave, profile Default -> tiktok-cookies.json
    python3 export-brave-cookies.py --profile "Profile 1"
    python3 export-brave-cookies.py --browser chrome --out ~/Desktop/tt.json
    python3 export-brave-cookies.py --list-profiles

macOS sẽ hỏi quyền Keychain "Brave Safe Storage" -> bấm Allow. Chỉ dùng thư viện chuẩn Python + lệnh openssl.
Không cần tắt trình duyệt. File xuất ra là quyền đăng nhập TikTok: gửi lên server xong thì xoá.
"""
import argparse, glob, hashlib, json, os, platform, shutil, sqlite3, subprocess, sys, tempfile

BROWSERS = {
    'brave':  {'mac': 'BraveSoftware/Brave-Browser', 'linux': 'BraveSoftware/Brave-Browser', 'keychain': ('Brave Safe Storage', 'Brave'), 'secret_app': 'brave'},
    'chrome': {'mac': 'Google/Chrome', 'linux': 'google-chrome', 'keychain': ('Chrome Safe Storage', 'Chrome'), 'secret_app': 'chrome'},
    'edge':   {'mac': 'Microsoft Edge', 'linux': 'microsoft-edge', 'keychain': ('Microsoft Edge Safe Storage', 'Microsoft Edge'), 'secret_app': 'chromium'},
}
EPOCH_DELTA = 11644473600  # giây giữa 1601-01-01 và 1970-01-01


def die(msg):
    print(f'LỖI: {msg}', file=sys.stderr)
    sys.exit(1)


def base_dir(browser):
    system = platform.system()
    if system == 'Darwin':
        return os.path.expanduser(f"~/Library/Application Support/{BROWSERS[browser]['mac']}")
    if system == 'Linux':
        return os.path.expanduser(f"~/.config/{BROWSERS[browser]['linux']}")
    die('Hiện hỗ trợ macOS và Linux. Trên Windows hãy dùng extension Cookie-Editor để export.')


def get_key(browser):
    system = platform.system()
    if system == 'Darwin':
        service, account = BROWSERS[browser]['keychain']
        r = subprocess.run(['security', 'find-generic-password', '-w', '-s', service, '-a', account],
                           capture_output=True, text=True)
        if r.returncode != 0:
            die(f'Không đọc được Keychain "{service}": {r.stderr.strip()}\n'
                '  -> Mac phải đang mở khoá và chạy trong Terminal của phiên đăng nhập (không qua SSH), bấm Allow khi được hỏi.')
        return hashlib.pbkdf2_hmac('sha1', r.stdout.strip().encode(), b'saltysalt', 1003, 16)
    # Linux: thử keyring qua secret-tool, không có thì dùng khoá mặc định "peanuts".
    pw = b'peanuts'
    try:
        r = subprocess.run(['secret-tool', 'lookup', 'application', BROWSERS[browser]['secret_app']],
                           capture_output=True, text=True, timeout=10)
        if r.returncode == 0 and r.stdout.strip():
            pw = r.stdout.strip().encode()
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass
    return hashlib.pbkdf2_hmac('sha1', pw, b'saltysalt', 1, 16)


def aes_cbc_decrypt(key, data):
    r = subprocess.run(['openssl', 'enc', '-d', '-aes-128-cbc', '-K', key.hex(), '-iv', (b' ' * 16).hex()],
                       input=data, capture_output=True)
    if r.returncode != 0:
        raise ValueError(r.stderr.decode(errors='replace').strip())
    return r.stdout


def decrypt(key, enc, db_version):
    if enc[:3] not in (b'v10', b'v11'):
        return enc.decode()
    plain = aes_cbc_decrypt(key, enc[3:])
    # Từ Chromium 130 (meta.version >= 24) giá trị có 32 byte SHA-256 của domain ở đầu.
    if db_version >= 24:
        plain = plain[32:]
    return plain.decode()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--browser', choices=BROWSERS, default='brave')
    ap.add_argument('--profile', default='Default', help='Thư mục profile: Default, "Profile 1", ...')
    ap.add_argument('--out', default='tiktok-cookies.json')
    ap.add_argument('--domain', default='tiktok.com')
    ap.add_argument('--list-profiles', action='store_true')
    a = ap.parse_args()

    root = base_dir(a.browser)
    if a.list_profiles:
        try:
            info = json.load(open(os.path.join(root, 'Local State')))['profile']['info_cache']
            for d, p in info.items():
                print(f"{d!r:16} {p.get('name', '')}  {p.get('user_name', '')}")
        except Exception as e:
            die(f'Không đọc được danh sách profile ở {root}: {e}')
        return

    src = next((p for p in (os.path.join(root, a.profile, 'Network', 'Cookies'), os.path.join(root, a.profile, 'Cookies')) if os.path.exists(p)), None)
    if not src:
        die(f'Không thấy file Cookies của profile "{a.profile}" trong {root}. Dùng --list-profiles để xem tên profile.')

    # Chép ra thư mục tạm (kèm WAL) để không đụng file trình duyệt đang khoá.
    tmp = tempfile.mkdtemp()
    try:
        for suffix in ('', '-wal', '-shm'):
            if os.path.exists(src + suffix):
                shutil.copy2(src + suffix, os.path.join(tmp, 'Cookies' + suffix))
        con = sqlite3.connect(os.path.join(tmp, 'Cookies'))
        try:
            version = int(con.execute("SELECT value FROM meta WHERE key='version'").fetchone()[0])
        except Exception:
            version = 0
        rows = con.execute(
            'SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite '
            'FROM cookies WHERE host_key = ? OR host_key LIKE ?', (a.domain, f'%.{a.domain}')).fetchall()
        con.close()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    if not rows:
        die(f'Profile "{a.profile}" không có cookie {a.domain}. Mở {a.domain} trong profile đó và đăng nhập trước.')

    key = get_key(a.browser)
    same_site = {-1: 'unspecified', 0: 'no_restriction', 1: 'lax', 2: 'strict'}
    out, failed = [], 0
    for host, name, value, enc, path, exp, secure, httponly, ss in rows:
        try:
            val = value or decrypt(key, enc, version)
        except Exception:
            failed += 1
            continue
        out.append({
            'domain': host, 'name': name, 'value': val, 'path': path or '/',
            'expirationDate': (exp / 1_000_000 - EPOCH_DELTA) if exp else None,
            'secure': bool(secure), 'httpOnly': bool(httponly), 'sameSite': same_site.get(ss, 'unspecified'),
        })

    if failed and not out:
        die('Giải mã thất bại toàn bộ: sai khoá Keychain hoặc trình duyệt dùng cơ chế mã hoá mới. Hãy dùng extension Cookie-Editor.')
    if not any(c['name'] == 'sessionid' and c['value'] for c in out):
        die(f'Profile "{a.profile}" không có cookie sessionid -> profile này CHƯA đăng nhập TikTok '
            '(TikTok sẽ trả error_code 13). Đăng nhập trong profile đó hoặc chọn profile khác.')

    fd = os.open(a.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(out, f, indent=1)
    print(f'Đã xuất {len(out)} cookie {a.domain} (lỗi giải mã {failed}) từ {a.browser}/{a.profile} -> {os.path.abspath(a.out)}')
    print('Gửi file này lên chat để import (tiktok_import_session), xong thì xoá file.')


if __name__ == '__main__':
    main()
