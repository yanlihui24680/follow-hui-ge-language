# data 目录说明

本目录存放**运行期数据**，内容全部通过 `.gitignore` 排除，不随仓库分发。

| 路径 | 内容 | 是否入库 | 获取方式 |
|---|---|---|---|
| `cet6.db` | SQLite 主库：用户、进度、生词本、学习时长、重置验证码 | ❌ 含真实账号与密码哈希 | 由 `import_words.py` 首次导入时自动创建 |
| `tts_cache/` | 服务端语音合成缓存（4 万+ 个 mp3，约 390MB） | ❌ | 服务启动后按需生成，或用 `prewarm_tts.py` 批量预热 |
| `books/*.jsonl` | 11 个词库的原始 JSONL（约 155MB） | ❌ | 见下方「获取词库」 |
| `cet6_full.jsonl` | 单库（六级）原始文件 | ❌ | 同上 |

## 获取词库

词库来自开源项目 [KyleBing/english-vocabulary](https://github.com/KyleBing/english-vocabulary)（BSD-3-Clause），
仓库不直接分发原始文件，请自行下载：

```bash
# 下载 11 个词库到 data/books/（分块断点续传 + 逐字节校验，多源自动回退）
bash deploy/fetch_books.sh

# 只下载主词库（六级）
bash deploy/fetch_words.sh

# 校验 11 个词库文件完整性（逐行 JSON 解析 + 字节数核对）
python3 verify_books.py

# 导入数据库（自动复用原 id，学习进度不丢）
python3 import_words.py --all
```

导入完成后，`/api/health` 应返回 67,477 词、11 个词库。

## 词库来源与许可

- 上游仓库：[KyleBing/english-vocabulary](https://github.com/KyleBing/english-vocabulary)
- 上游许可：**BSD-3-Clause**（允许自由使用、修改、再分发，含商业用途）
- 更早的词条整理自 [kajweb/dict](https://github.com/kajweb/dict)
- 本项目在 `words_data.py` 中维护了一份人工精校的高频词（导入时优先采用）

完整来源说明见 [`docs/04-词库数据来源说明.md`](../docs/04-词库数据来源说明.md)。
