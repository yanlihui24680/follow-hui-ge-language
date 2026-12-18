#!/usr/bin/env bash
# 跟着辉哥学外语 · 一键重部署脚本
#
# 架构：python3 server.py（仅监听 127.0.0.1:8002） <- Caddy 反向代理 -> HTTPS 443（IP 证书）
#       旧的 http://IP:8001 由 Caddy 301 跳转到 https://IP/
#
# 用法：
#   bash deploy/deploy.sh                              # 保留服务器现有管理员密码
#   CET6_ADMIN_PASS='你的新密码' bash deploy/deploy.sh  # 指定管理员密码
set -euo pipefail

HOST="${CET6_SSH_HOST:-hw}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
SERVER_IP="${CET6_SERVER_IP:-113.44.234.166}"
BACKEND_PORT="${CET6_BACKEND_PORT:-8002}"

echo "==> 上传代码到 $HOST"
tar czf /tmp/cet6-site-deploy.tar.gz -C "$SRC" server.py words_data.py tts_module.py tts_worker.py prewarm_tts.py sec_module.py quotes_data.py static
scp -o BatchMode=yes /tmp/cet6-site-deploy.tar.gz "$HOST:/tmp/cet6-site-deploy.tar.gz"
ssh -o BatchMode=yes "$HOST" "mkdir -p /opt/cet6-site && tar xzf /tmp/cet6-site-deploy.tar.gz -C /opt/cet6-site && rm -f /tmp/cet6-site-deploy.tar.gz"

# 上传本脚本与其它 .sh（Windows 上传的文本文件带 CRLF，远端 bash 会报
# "syntax error near unexpected token"，必须先转成 LF）
for SH in "$SRC"/deploy/*.sh; do
  [ -f "$SH" ] || continue
  tr -d '\r' < "$SH" > "/tmp/$(basename "$SH").lf"
  scp -o BatchMode=yes "/tmp/$(basename "$SH").lf" "$HOST:/opt/cet6-site/deploy/" 2>/dev/null || true
  rm -f "/tmp/$(basename "$SH").lf"
done
ssh -o BatchMode=yes "$HOST" "chmod +x /opt/cet6-site/deploy/*.sh 2>/dev/null; true"

# 多词库词库文件（data/books/*.jsonl）与导入脚本
if ls "$SRC"/data/books/*_full.jsonl >/dev/null 2>&1; then
  echo "==> 上传词库文件"
  scp -o BatchMode=yes "$SRC"/data/books/*_full.jsonl "$HOST:/opt/cet6-site/data/books/" 2>/dev/null || {
    ssh -o BatchMode=yes "$HOST" "mkdir -p /opt/cet6-site/data/books"
    scp -o BatchMode=yes "$SRC"/data/books/*_full.jsonl "$HOST:/opt/cet6-site/data/books/"
  }
  scp -o BatchMode=yes "$SRC/import_words.py" "$HOST:/opt/cet6-site/"
  echo "==> 导入词库到数据库（保留已有学习进度）"
  ssh -o BatchMode=yes "$HOST" "cd /opt/cet6-site && python3 import_words.py --all 2>&1 | tail -20"
fi

echo "==> 配置 systemd 服务（后端监听 127.0.0.1:$BACKEND_PORT）"
scp -o BatchMode=yes "$SRC/deploy/cet6-site.service" "$HOST:/etc/systemd/system/cet6-site.service"

if [ -n "${CET6_ADMIN_PASS:-}" ]; then
  echo "==> 写入指定的管理员密码"
  printf 'CET6_ADMIN_USER=admin\nCET6_ADMIN_PASS=%s\nCET6_HOST=127.0.0.1\n' "$CET6_ADMIN_PASS" \
    | ssh -o BatchMode=yes "$HOST" 'cat > /etc/cet6-site.env && chmod 600 /etc/cet6-site.env'
else
  echo "==> 未指定密码：保留服务器上现有的管理员密码"
  # 注意：server.py 读取的变量名是 CET6_ADMIN_PASS。
  # 早期版本曾误写为旧变量名 CET6_KLFUA_WQEQ，导致服务回落到默认密码，这里做一次自动纠正。
  ssh -o BatchMode=yes "$HOST" "python3 - <<'PY'
import os
p = '/etc/cet6-site.env'
lines = []
have = {}
if os.path.isfile(p):
    for ln in open(p, encoding='utf-8'):
        ln = ln.rstrip('\n')
        if '=' in ln:
            k, v = ln.split('=', 1)
            have[k] = v
        lines.append(ln)
if 'CET6_ADMIN_PASS' not in have:
    legacy = have.get('CET6_KLFUA_WQEQ')
    if legacy:
        lines = [l for l in lines if not l.startswith('CET6_ADMIN_PASS=')]
        lines.append('CET6_ADMIN_PASS=' + legacy)
        print('  已将旧变量 CET6_KLFUA_WQEQ 更正为 CET6_ADMIN_PASS')
if not any(l.startswith('CET6_ADMIN_USER=') for l in lines):
    lines.append('CET6_ADMIN_USER=admin')
if not any(l.startswith('CET6_HOST=') for l in lines):
    lines.append('CET6_HOST=127.0.0.1')
open(p, 'w', encoding='utf-8').write('\n'.join(lines) + '\n')
os.chmod(p, 0o600)
print('  现有密码文件已保留')
PY"
fi

echo "==> 配置 Caddy（HTTPS 反向代理）"
sed "s/__SERVER_IP__/$SERVER_IP/g" "$SRC/deploy/Caddyfile.tpl" > /tmp/cet6-Caddyfile
scp -o BatchMode=yes /tmp/cet6-Caddyfile "$HOST:/etc/caddy/Caddyfile"
ssh -o BatchMode=yes "$HOST" "caddy fmt --overwrite /etc/caddy/Caddyfile && caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile"

echo "==> 重启服务并验证"
ssh -o BatchMode=yes "$HOST" "systemctl daemon-reload && systemctl enable cet6-site >/dev/null 2>&1 && systemctl restart cet6-site && sleep 2 && systemctl is-active cet6-site && systemctl restart caddy && sleep 3 && systemctl is-active caddy && curl -s -m 8 -o /dev/null -w '后端 HTTP %{http_code}\n' http://127.0.0.1:$BACKEND_PORT/ && curl -sk -m 15 -o /dev/null -w 'HTTPS HTTP %{http_code}\n' https://$SERVER_IP/"

rm -f /tmp/cet6-site-deploy.tar.gz /tmp/cet6-Caddyfile

# TTS 音频预热：把全部单词的音频提前合成入库，
# 否则用户首次点击某词要等 edge-tts 实时合成（1.6~2.4s）。
# 脚本断点续跑，重复执行安全；已在后台运行时跳过。
# 注意：判定用 `ps -eo args | grep '^python3 .*prewarm_tts.py'` 只匹配
# 真正跑 python 的进程。直接用 `pgrep -f 'prewarm_tts.py'` 会把包裹它的
# shell 命令行也匹配上——而那条命令行里恰好含有 `--accent xx`，
# 于是任何口音都会被误判为「已在运行」。
echo "==> 启动 TTS 音频预热（后台）"
for ACC in us uk; do
  CONC=16
  [ "$ACC" = "uk" ] && CONC=8
  # 注意引号：$ACC 必须在远端展开，所以外层用单引号 + 内部转义，
  # 否则本地 shell 会先把 $ACC 展开掉，远端就成了字面量。
  ssh -o BatchMode=yes "$HOST" "if ps -eo args | grep -qE '^python3 .*prewarm_tts\.py.*--accent ${ACC}( |$)'; then echo '    ${ACC} 预热已在运行，跳过'; else cd /opt/cet6-site && nohup python3 prewarm_tts.py --accent ${ACC} --rate 1.0 --concurrency ${CONC} --batch-size 200 --pause 0.3 > /tmp/prewarm_${ACC}.log 2>&1 & echo '    ${ACC} 预热已启动'; fi"
done

echo "==> 完成"
echo "    公网地址（HTTPS，推荐）: https://$SERVER_IP/"
echo "    旧地址自动跳转         : http://$SERVER_IP:8001/"
echo "    预热进度               : ssh $HOST 'tail -f /tmp/prewarm_us.log'"
echo "    缓存统计               : curl -s http://127.0.0.1:$BACKEND_PORT/api/tts/stats"
