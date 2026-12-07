# 可离线运行的交互旁页

从知识笔记选择有确定输入、输出与关系的示例。保留原文能恢复的默认值与条件。控件范围、插值或曲线参数若为重建选择，说明它们的依据。只有静态证据时，用说明、表格或静态图由正文承接。

## 生成

`scripts/render_interactive.py` 可用本地 Python 把卡片结构与任务自己的原生 JavaScript 计算合并。也可直接编写符合相同要求的独立 HTML。原件中去编码的 SVG 只作为证据，不运行其脚本。页面资源随 HTML 内嵌，浏览器可从磁盘打开。

```sh
python3 -B scripts/render_interactive.py work/cards.json work/models.js 'outputs/主题.interactive.html'
```

`cards.json` 顶层有 `title`、`intro` 和 `groups`。组有 `id`、`title` 与 `cards`。卡片有 `id`、`title`、`source`、`meaning`、`formula`、`controls`、`results`，可带 `model` 和 `limits`。标识符用小写字母、数字和连字符，且以字母开头。`source` 存轮次和行号。示例：

```json
{
  "id": "area",
  "title": "面积换算",
  "source": "原文 R01 L13–16",
  "meaning": "固定宽度时改变长度。",
  "formula": "A = 3 × L",
  "limits": "宽度固定为 3 mm。",
  "controls": [{"key":"length","label":"长度","unit":"mm","min":1,"max":5,"step":1,"default":2}],
  "results": [{"key":"area","label":"面积","default":"6 mm²"}]
}
```

`controls` 可用 `choices` 数值数组替代 `min`、`max`、`step`。计算代码定义 `window.dialogueModels`，卡片默认以 `id` 查函数，有 `model` 时可共享函数。每个函数输入控件数值，返回 `{ values, chart?, status? }`。`values` 的键与 `results` 一致。按控件定义使用单位，换算和适用范围可从公式回验。例如 `window.dialogueModels = { area: ({ length }) => ({ values: { area: String(3 * length) + ' mm²' } }) };`。

可选 `chart` 供原生 SVG 绘图。它包含 `xmin,xmax,ymin,ymax`、`xTicks,yTicks`（数值、标签对）、`xLabel,yLabel,caption`，以及 `series`（每项 `{ name, points, dash? }`，`points` 是 x/y 数值对）。对数轴传变换后的坐标与读者能看懂的刻度。缺少可用波形、参数超出模型或未定义指标时，输出可读的解释。

## 验收

正文链接用 `./主题.interactive.html`。从 Markdown 预览跟随链接，在实际宿主验证控制、计算与动态 SVG。选两个不同于默认的点独立算期望值。分别点击原生重置按钮和用键盘激活，核对控件、读数和 SVG 一起恢复。关掉 JS 后，默认输入、结果、公式、假设与来源应可读。检查浏览器控制台、断网可用、移动尺寸及键盘。报告实测的入口和环境。若宿主只解析本地笔记链接，可用本地浏览器打开旁页。
