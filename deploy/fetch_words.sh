#!/usr/bin/env bash
# 跟着辉哥学外语 · 词库下载脚本（分块断点续传）
#
# 数据源: https://github.com/KyleBing/english-vocabulary  (BSD-3-Clause)
#   full_line_jsonl/full/正序/六级.jsonl     主词库 11992242 字节（音标/释义/例句/同近义/同根词形）
#   full_line_jsonl/sentence/正序/六级.jsonl  补充词库 4340935 字节（短语搭配，可选）
#
# 用法:
#   bash deploy/fetch_words.sh              # 下载到 data/ 目录（已有则跳过）
#   bash deploy/fetch_words.sh --force      # 已存在时强制重新下载
#   bash deploy/fetch_words.sh --chunk 2M   # 指定分块大小（默认 1M）
#
# 下载完成后执行导入：
#   python3 import_words.py
#
# 为什么用分块而不是一次性下载：
#   服务器在境外，实测 raw 约 62 KB/s、jsDelivr 约 36 KB/s，
#   12MB 单连接常在传输中途停滞（curl 挂住不退出），且 SSH 会话被切断后
#   前功尽弃。分块 + 断点续传可绕过这两个问题：每块独立重试，
#   已下载的块保留在 .parts 目录，重跑脚本即可接着下。

set -uo pipefail

BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="$BASE_DIR/data"
FORCE=0
CHUNK="1048576"   # 1 MiB

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --chunk) CHUNK="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

REPO="KyleBing/english-vocabulary"
BRANCH="master"
RAW="https://raw.githubusercontent.com/$REPO/$BRANCH"
CDN="https://cdn.jsdelivr.net/gh/$REPO@$BRANCH"

# 源路径 | 本地文件名 | 预期字节数 | 主源 base | 备用源 base
FILES=(
  "full_line_jsonl/full/%E6%AD%A3%E5%BA%8F/%E5%85%AD%E7%BA%A7.jsonl|cet6_full.jsonl|11992242|$RAW|$CDN"
  "full_line_jsonl/sentence/%E6%AD%A3%E5%BA%8F/%E5%85%AD%E7%BA%A7.jsonl|cet6_sentence.jsonl|4340935|$CDN|$RAW"
)

filesize() { stat -c%s "$1" 2>/dev/null || stat -f%z "$1" 2>/dev/null || echo 0; }

mkdir -p "$DATA_DIR"

echo "==> 词库源: https://github.com/$REPO"
echo "==> 保存目录: $DATA_DIR"
echo "==> 分块大小: $CHUNK 字节"
echo ""

for entry in "${FILES[@]}"; do
  path="${entry%%|*}"; rest="${entry#*|}"
  name="${rest%%|*}"; rest="${rest#*|}"
  expect="${rest%%|*}"; rest="${rest#*|}"
  primary="${rest%%|*}"; backup="${rest#*|}"
  target="$DATA_DIR/$name"

  # 已存在且大小正确 → 跳过
  if [[ -s "$target" && $FORCE -eq 0 ]]; then
    sz=$(filesize "$target")
    if [[ "$sz" == "$expect" ]]; then
      echo "==> 跳过（已存在且大小正确）: $name  ($sz 字节)"
      continue
    fi
    echo "==> $name 已存在但大小异常 ($sz ≠ $expect)，重新下载"
    rm -f "$target"
  fi
  [[ $FORCE -eq 1 && -f "$target" ]] && rm -f "$target"

  echo "==> 下载 $name（预期 $expect 字节）"
  parts_dir="$DATA_DIR/.parts/$name"
  mkdir -p "$parts_dir"

  nblocks=$(( (expect + CHUNK - 1) / CHUNK ))
  idx=0
  failed=0

  for (( i=0; i<nblocks; i++ )); do
    idx=$i
    start=$(( i * CHUNK ))
    end=$(( start + CHUNK - 1 ))
    (( end > expect - 1 )) && end=$(( expect - 1 ))
    want=$(( end - start + 1 ))
    part="$parts_dir/$(printf '%06d' $i).chunk"

    # 已下载且大小正确的块直接跳过（断点续传）
    if [[ -f "$part" ]] && [[ "$(filesize "$part")" == "$want" ]]; then
      continue
    fi
    rm -f "$part"

    # 双源重试
    got=0
    for attempt in 1 2 3; do
      for base in "$primary" "$backup"; do
        if curl -fL --retry 2 --retry-delay 2 --connect-timeout 20 --max-time 180 \
                -r "$start-$end" -o "$part" "$base/$path" 2>/dev/null; then
          if [[ "$(filesize "$part")" == "$want" ]]; then
            got=1; break 2
          fi
        fi
        rm -f "$part"
      done
      echo "    · 块 $(( i + 1 ))/$nblocks 第 $attempt 轮失败，重试"
    done

    if [[ $got -eq 0 ]]; then
      echo "    ✗ 块 $(( i + 1 ))/$nblocks 下载失败（offset $start-$end）"
      failed=1
      break
    fi
  done

  if [[ $failed -eq 1 ]]; then
    echo "❌ $name 下载中断，已下载分块保留在 $parts_dir，重跑本脚本可续传"
    exit 1
  fi

  # 合并分块
  cat "$parts_dir"/*.chunk > "$target.tmp"
  actual=$(filesize "$target.tmp")
  if [[ "$actual" != "$expect" ]]; then
    echo "❌ $name 合并后大小 $actual ≠ 预期 $expect，保留分块供重试"
    rm -f "$target.tmp"
    exit 1
  fi
  mv "$target.tmp" "$target"
  rm -rf "$parts_dir"
  echo "    ✓ 完成，$actual 字节"
done

echo ""
echo "==> 校验主词库大小"
actual=$(filesize "$DATA_DIR/cet6_full.jsonl")
if [[ "$actual" == "11992242" ]]; then
  echo "✓ cet6_full.jsonl 大小一致（11992242 字节）"
else
  echo "⚠️ cet6_full.jsonl 为 $actual 字节，与预期不符"
  exit 1
fi

echo ""
echo "==> 导入数据库："
echo "    python3 import_words.py"
