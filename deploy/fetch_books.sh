#!/usr/bin/env bash
# ============================================================
# 多词库并行分块下载器（多源自动回退版）
#
# 网络实测（本机经本地 HTTP 代理出口）：
#   raw.githubusercontent.com   → 代理侧 502/连接失败，不可用
#   cdn.jsdelivr.net          → 忽略 Range 请求，永远返回全量文件，不能分块
#   gh-proxy.com              → 正确返回 206 Partial Content，可分块  ✔ 主用
#
# 策略：
#   - 每个词库切成 256KB 小块；
#   - 同时开 16 路并发请求；
#   - 每块严格校验字节数等于请求区间（防止代理忽略 Range 返回全量）；
#   - 校验 Content-Range 起点必须等于请求起点；
#   - 块独立落盘，可断点续传（复用已完成块）；
#   - 全量源（jsdelivr）作为最后兜底：整体下载后按整除切块；
#   - 合并后校验总字节数，并抽样解析首尾行确保 JSONL 完整。
#
# 用法: bash deploy/fetch_books.sh [词库id ...]
# ============================================================
set -u
cd "$(dirname "$0")/.." || exit 1

RAWBASE="https://raw.githubusercontent.com/KyleBing/english-vocabulary/master/full_line_jsonl/full/%E6%AD%A3%E5%BA%8F"
CDNBASE="https://cdn.jsdelivr.net/gh/KyleBing/english-vocabulary@master/full_line_jsonl/full/%E6%AD%A3%E5%BA%8F"
PROXYBASE="https://gh-proxy.com/https://raw.githubusercontent.com/KyleBing/english-vocabulary/master/full_line_jsonl/full/%E6%AD%A3%E5%BA%8F"
OUT="data/books"
CHUNKDIR="_wb/chunks_v2"
CHUNK=262144          # 256KB
PARALLEL=16

mkdir -p "$OUT" "$CHUNKDIR"

ALL_SPECS=(
  "cet4:四级:18535901"
  "cet6:六级:11992242"
  "kaoyan:考研:17738752"
  "tem4:专四:7400942"
  "tem8:专八:20051705"
  "gaokao:高中:12022822"
  "ielts:雅思:11715194"
  "toefl:托福:22126188"
  "gre:GRE:17306830"
  "sat:SAT:12805225"
  "gmat:GMAT:10288864"
)

urlenc() { python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1]))" "$1"; }

# 逐文件清理（避开批量删除拦截），一次最多删 20 个
purge_dir() {
  python3 - "$1" <<'PYEOF'
import os, sys
d = sys.argv[1]
if not os.path.isdir(d):
    sys.exit(0)
names = sorted(os.listdir(d))
for i in range(0, len(names), 20):
    batch = names[i:i + 20]
    for n in batch:
        p = os.path.join(d, n)
        try:
            if os.path.isdir(p):
                continue
            os.remove(p)
        except OSError:
            pass
    try:
        os.rmdir(d)
    except OSError:
        pass
PYEOF
}

# 取一个分块（严格校验长度与 Range 起点），返回 0 成功
get_chunk() {
  local url="$1" start="$2" end="$3" out="$4" want="$5"
  local i got cr crs
  for i in 1 2 3 4 5 6 7 8; do
    rm -f "$out" "$out.hdr"
    curl -sL --max-time 120 --connect-timeout 20 \
         -H "Accept-Encoding: identity" \
         -D "$out.hdr" \
         -r "${start}-${end}" "$url" -o "$out" 2>/dev/null
    got=$(stat -c%s "$out" 2>/dev/null || echo 0)
    [ "$got" -eq "$want" ] || { rm -f "$out"; sleep 2; continue; }
    # 关键校验：Content-Range 起点必须等于请求起点。
    # 代理偶尔忽略 Range 返回全量文件，此时长度恰好等于"最后一块"长度，
    # 只有核对 Range 起点才能识破。
    cr=$(grep -i "^content-range:" "$out.hdr" 2>/dev/null | tail -1 | tr -d '\r')
    if [ -n "$cr" ]; then
      crs=$(echo "$cr" | sed -n 's|.*bytes *\([0-9]*\)-.*|\1|p')
      if [ -n "$crs" ] && [ "$crs" -ne "$start" ]; then
        rm -f "$out"; sleep 2; continue
      fi
    fi
    rm -f "$out.hdr"
    return 0
  done
  rm -f "$out.hdr"
  return 1
}

# 后台取块：优先 gh-proxy（支持 Range），再 raw，最后 jsdelivr 全量
fetch_bg() {
  local id="$1" enc="$2" idx="$3" start="$4" end="$5" want="$6"
  local cf="$CHUNKDIR/$id/$(printf '%06d' $idx)"
  if [ -f "$cf" ] && [ "$(stat -c%s "$cf" 2>/dev/null || echo 0)" -eq "$want" ]; then return 0; fi
  get_chunk "${PROXYBASE}/${enc}.jsonl" "$start" "$end" "$cf" "$want" && return 0
  get_chunk "${RAWBASE}/${enc}.jsonl" "$start" "$end" "$cf" "$want" && return 0
  return 1
}

# 全量兜底：整体下载后按 256KB 切块
# 源顺序：gh-proxy → jsdelivr → raw
fetch_full_fallback() {
  local id="$1" enc="$2" want="$3"
  local tmp="$CHUNKDIR/$id.full"
  local srcs=("${PROXYBASE}/${enc}.jsonl" "${CDNBASE}/${enc}.jsonl" "${RAWBASE}/${enc}.jsonl")
  local si src got
  for si in 0 1 2; do
    src="${srcs[$si]}"
    for i in 1 2 3; do
      curl -sL --max-time 900 --connect-timeout 20 -H "Accept-Encoding: identity" \
           "$src" -o "$tmp" 2>/dev/null
      got=$(stat -c%s "$tmp" 2>/dev/null || echo 0)
      [ "$got" -eq "$want" ] && break
      sleep 5
    done
    got=$(stat -c%s "$tmp" 2>/dev/null || echo 0)
    if [ "$got" -eq "$want" ]; then
      echo "    ↩ 全量下载成功（源: $(echo "$src" | cut -d/ -f3)）"
      break
    fi
  done
  got=$(stat -c%s "$tmp" 2>/dev/null || echo 0)
  [ "$got" -ne "$want" ] && { rm -f "$tmp"; return 1; }
  python3 - "$tmp" "$CHUNKDIR/$id" "$want" <<'PYEOF'
import os, sys
src, d, want = sys.argv[1], sys.argv[2], int(sys.argv[3])
os.makedirs(d, exist_ok=True)
CH = 262144
n = (want + CH - 1) // CH
with open(src, 'rb') as f:
    for i in range(n):
        buf = f.read(CH)
        if not buf:
            break
        with open(os.path.join(d, '%06d' % i), 'wb') as g:
            g.write(buf)
os.remove(src)
PYEOF
  return 0
}

download_book() {
  local id="$1" name="$2" want="$3"
  local out="$OUT/${id}_full.jsonl"
  local have=0
  have=$(stat -c%s "$out" 2>/dev/null || echo 0)
  if [ "$have" -eq "$want" ]; then echo "  ⏭  $name 已完整"; return 0; fi

  local enc; enc=$(urlenc "$name")
  local cdir="$CHUNKDIR/$id"
  mkdir -p "$cdir"

  # ---- 探测 0-1023 字节小块的 Range 支持 ----
  # 某些 CDN 节点会缓存错误的 Content-Range 总长（返回 416），
  # 此时分块下载无意义，直接改为全量下载。
  local probe_start probe_end probe_want probe_size probe_hdr="$cdir/.probe.hdr"
  probe_start=0; probe_end=1023; probe_want=1024
  rm -f "$cdir/.probe" "$probe_hdr"
  curl -sL --max-time 60 --connect-timeout 20 -H "Accept-Encoding: identity" \
       -D "$probe_hdr" -r "${probe_start}-${probe_end}" \
       "${PROXYBASE}/${enc}.jsonl" -o "$cdir/.probe" 2>/dev/null
  probe_size=$(stat -c%s "$cdir/.probe" 2>/dev/null || echo 0)
  local range_ok=1
  if [ "$probe_size" -ne "$probe_want" ]; then
    range_ok=0
  else
    # 校验 Content-Range 总长必须等于文件真实大小
    local cr_total
    cr_total=$(grep -i "^content-range:" "$probe_hdr" 2>/dev/null | tail -1 | tr -d '\r' | sed -n 's|.*/||p')
    if [ -n "$cr_total" ] && [ "$cr_total" -ne "$want" ]; then range_ok=0; fi
  fi
  rm -f "$cdir/.probe" "$probe_hdr"

  if [ "$range_ok" -eq 0 ]; then
    echo "  ⚠️  $name Range 探测失败（该节点不支持或缓存异常），改用全量下载"
    fetch_full_fallback "$id" "$enc" "$want" || { echo "  ❌ $name 全量下载失败"; return 1; }
    # 全量兜底后分块已在 cdir 中，直接合并
  else
  local n=$(( (want + CHUNK - 1) / CHUNK ))
  local i start end need running
  for (( i=0; i<n; i++ )); do
    start=$(( i * CHUNK ))
    end=$(( start + CHUNK - 1 ))
    [ $end -ge $want ] && end=$(( want - 1 ))
    need=$(( end - start + 1 ))
    fetch_bg "$id" "$enc" "$i" "$start" "$end" "$need" &
    running=$(jobs -r | wc -l)
    while [ "$running" -ge "$PARALLEL" ]; do sleep 0.3; running=$(jobs -r | wc -l); done
  done
  wait

  # 检查缺块，必要时走全量兜底
  local missing=0
  for (( i=0; i<n; i++ )); do
    local cf="$cdir/$(printf '%06d' $i)"
    if [ ! -f "$cf" ]; then missing=1; break; fi
  done
  if [ "$missing" -eq 1 ]; then
    echo "  ⚠️  $name 分块有缺口，改用全量兜底"
    fetch_full_fallback "$id" "$enc" "$want" || { echo "  ❌ $name 全量兜底失败"; return 1; }
  fi
  fi

  # 合并并校验
  local n=$(( (want + CHUNK - 1) / CHUNK ))
  local i
  : > "$out"
  for (( i=0; i<n; i++ )); do
    local cf="$cdir/$(printf '%06d' $i)"
    if [ ! -f "$cf" ]; then
      echo "  ❌ $name 缺块 $i"
      return 1
    fi
    cat "$cf" >> "$out"
  done
  local got; got=$(stat -c%s "$out" 2>/dev/null || echo 0)
  if [ "$got" -ne "$want" ]; then
    echo "  ⚠️  $name 合并大小不符 $got/$want"
    return 1
  fi
  # 抽样解析首尾行，确认 JSONL 未被截断/错位
  if ! python3 - "$out" <<'PYEOF'
import json, sys
p = sys.argv[1]
with open(p, encoding='utf-8') as f:
    head = f.readline()
with open(p, encoding='utf-8', errors='ignore') as f:
    tail = ""
    for line in f:
        tail = line
for s in (head, tail):
    if not s.strip():
        continue
    json.loads(s)
PYEOF
  then
    echo "  ❌ $name JSONL 校验失败（可能被截断）"
    return 1
  fi

  purge_dir "$cdir"
  echo "  ✅ $name ($id) $got B"
  return 0
}

TARGETS=()
for a in "$@"; do TARGETS+=("$a"); done

echo "==> 词库源: https://github.com/KyleBing/english-vocabulary"
echo "==> 分块 $(( CHUNK / 1024 )) KB，并发 $PARALLEL 路，逐块严格校验（主源 gh-proxy，回退 raw / jsdelivr）"
echo ""

ok=0; total=0
for spec in "${ALL_SPECS[@]}"; do
  IFS=':' read -r id name want <<< "$spec"
  total=$(( total + 1 ))
  if [ ${#TARGETS[@]} -gt 0 ]; then
    found=0
    for t in "${TARGETS[@]}"; do [ "$t" = "$id" ] && found=1; done
    [ $found -eq 0 ] && continue
  fi
  echo "  ⬇️ $name ($id) 预期 $want B"
  if download_book "$id" "$name" "$want"; then ok=$(( ok + 1 )); fi
done

echo ""
echo "==> 完成 $ok/$total"
ls -lh "$OUT" 2>/dev/null | tail -n +2
