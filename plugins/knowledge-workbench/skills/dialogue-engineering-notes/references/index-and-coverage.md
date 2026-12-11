# 索引、分段缓存与覆盖

## 分段读原文

用 Python 3.10+ 和独立工作目录。示例中的脚本路径以技能目录为起点。`--expect-turns` 用于用户提供轮数的任务。

```sh
python3 -B scripts/dialogue.py --work work/cache prepare /path/to/export.md --expect-turns 14
python3 -B scripts/dialogue.py --work work/cache index
python3 -B scripts/dialogue.py --work work/cache read R03 R08-A04
python3 -B scripts/dialogue.py --work work/cache read --start 2160 --end 2200
python3 -B scripts/dialogue.py --work work/cache index --figures
python3 -B scripts/dialogue.py --work work/cache figure F003
python3 -B scripts/dialogue.py --work work/cache figure F003 --preview work/F003.svg
python3 -B scripts/dialogue.py --work work/cache figure --turn R18 --preview-dir work/previews
```

`prepare` 识别独占行的 `**Q：**` / `**A：**`（也接受英文冒号和无加粗标记），按段保留原始行号，并自动过滤导出里的纯数值/单位指标卡标题（如 `±1.0 V`、`600 MHz`、`100.0倍`），避免打碎正文小节。段号类似 `R03-A04`。角色不配对会报错。其它导出样式需先识别边界并保留原行映射。本地工作目录含索引、按 SHA-256 去重的段正文、内嵌图片 URI。`read` 只输出文本和图位。`figure` 支持单个或批量（多个图号、`--turn`、`--segment`、`--all-svg`）提取内嵌 SVG 标签及过滤后的静态预览，普通读取不展开 URI。引用图保留位置与 alt，外链是否可读取取决于用户授权与可用来源。

原件哈希不变时可复用现有索引。变化时，`prepare` 重新定位行号，内容一致的段和图共享已有文件。逐段提炼、假设整理或选区推断等模型分析另存 `memo`。缓存键包含段内容、处理方法和声明的依赖段。`--recipe` 写明提取目标及版本，选区定位使用对应的先前段作为依赖。同内容的缓存应存可重接行号的知识点或理由，引用位置以当前索引为准。

```sh
python3 -B scripts/dialogue.py --work work/cache memo R03-A04 --recipe concepts-v1
python3 -B scripts/dialogue.py --work work/cache memo R03-A04 --recipe concepts-v1 --put work/r03-a04.md
python3 -B scripts/dialogue.py --work work/cache memo R04-Q01 --recipe anchor-v1 --depends R03-A08 --put work/r04-q01.md
```

`memo` 返回 3 表示未命中。修订方法、假设或上下文时，改对应 recipe 或依赖。用本轮缓存命中情况决定读哪些段，最终成稿后仍可对全量覆盖做一次低成本校验。

## 覆盖校验

先从索引和读到的知识建立映射，再对照成稿逐段核对。`coverage.py` 校验段、问句及图位的机械完整性，语义完整性依据原文与实际落点验收。TSV 用真实制表符，`#` 行用于注释。

- 段映射四列依次为段号（或同轮 `R01-A01..R01-A04`）、处理类型、正文小节标题、保留的知识。可用 `正文`、`合并`、`正文与交互`、`用户提问`、`教学组织`。小节标题用正文中的二至六级标题原文（多文件/知识卡模式下也支持 `文件名#小节标题` 或 `文件名.md#小节标题`），多处以全角 `；` 分开。仅有组织或对话背景时可用 `—`。
- 追问索引四列依次为用户行号、`句级` / `段级` / `不确定` / `无回指`、先前答复的范围（如 `123`、`123-130,220` 或 `—`）、推断依据。每个非空问句行登记一次；形如 `> 提问时间: ...` 的导出时间元数据行会自动跳过（若已登记也兼容）。保留候选分歧和可见证据，避免把后续回答本身当成先前来源。
- 已查图可以用 `--reviewed F001 F002` 标记。`--visual-notes` 可附两列图号和实际核对内容，用于区分检查了标签、看了图形、根据图重新确定模型等情况。

```sh
# 单篇笔记校验
python3 -B scripts/coverage.py --work work/cache \
  --notes 'outputs/笔记.md' --map work/segments.tsv --anchors work/anchors.tsv \
  --reviewed F001 F002 --visual-notes work/figures.tsv --out 'outputs/覆盖账本.md'

# 多张知识卡 / 目录联合校验（适配知识工作台 concept + learning-log 拆分）
python3 -B scripts/coverage.py --work work/cache \
  --notes 'outputs/cards/' --map work/segments.tsv --anchors work/anchors.tsv \
  --reviewed F001 F002 --visual-notes work/figures.tsv --out 'outputs/覆盖账本.md'
```

做两轮实测时，保存本地各轮的用量和耗时、首版成品以及触发变更的实际证据。第二轮用同一份材料和索引重读受影响的范围，用新的验收结果解释变更。把读取文本体量、会话实际 token 和缓存命中分别报告。报告实际可核查的口径。
