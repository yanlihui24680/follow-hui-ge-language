#!/usr/bin/env bash
# 跟着辉哥学外语 —— 管理员密码一键修改脚本
#
# 在【你自己的电脑终端】里执行（Windows 用 Git Bash / PowerShell 均可），不要在服务器上执行。
# 用法：
#   cd D:/Users/AI/2026-10-23-13-53-00/cet6-site
#   bash deploy/set_admin_password.sh
#
# 脚本会：提示输入新密码（不回显）→ 通过 stdin 传给服务器（避免任何转义问题）
#         → 写入 /etc/cet6-site.env（600 权限）→ 重启服务 → 自动登录自检
set -euo pipefail

HOST="${CET6_SSH_HOST:-hw}"

printf '请输入新的管理员密码（输入不回显）: '
read -rs NEW_PASS
echo
if [ -z "$NEW_PASS" ]; then
  echo "密码为空，已取消。"
  exit 1
fi

# 通过 stdin 传输密码，避免引号 / $ / 反斜杠被 shell 解析
printf '%s\n' "$NEW_PASS" | ssh -o BatchMode=yes "$HOST" 'python3 -c "
import sys, os
pw = sys.stdin.readline().rstrip(chr(10))
if not pw:
    raise SystemExit(\"空密码，拒绝写入\")
with open(\"/etc/cet6-site.env\", \"w\") as f:
    f.write(\"CET6_ADMIN_USER=admin\nCET6_ADMIN_PASS=\" + pw + chr(10))
os.chmod(\"/etc/cet6-site.env\", 0o600)
print(\"  [1/3] 密码文件已更新 (/etc/cet6-site.env, 权限 600)\")
" && systemctl restart cet6-site && sleep 2 && systemctl is-active cet6-site >/dev/null && echo "  [2/3] 服务已重启并处于 active 状态"'

# 用新密码做一次真实登录自检（密码从服务器本地文件读取，不经过网络明文）
ssh -o BatchMode=yes "$HOST" 'python3 - <<"PY"
import urllib.request, json, urllib.error
pw = open("/etc/cet6-site.env").read().split("CET6_ADMIN_PASS=", 1)[1].strip()
req = urllib.request.Request(
    "http://127.0.0.1:8001/api/login",
    data=json.dumps({"username": "admin", "password": pw}).encode(),
    headers={"Content-Type": "application/json"})
try:
    r = urllib.request.urlopen(req, timeout=6)
    d = json.load(r)
    print("  [3/3] 登录自检成功: %s (admin=%s)" % (d["user"]["username"], d["user"]["is_admin"]))
except urllib.error.HTTPError as e:
    print("  [3/3] 登录自检失败: HTTP %s" % e.code)
    raise SystemExit(1)
PY'

echo "✅ 管理员密码已修改并生效（账号 admin，密码为你刚输入的值）"
