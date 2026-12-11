#!/usr/bin/env python3
"""Build one offline HTML document with static results and optional live controls."""

import argparse
from html import escape
import json
import math
from pathlib import Path
import re

from dialogue import atomic_write


ASSETS = Path(__file__).resolve().parent.parent / "assets"
SLUG = re.compile(r"[a-z][a-z0-9-]*")


def required_slug(value):
    if not isinstance(value, str) or not SLUG.fullmatch(value):
        raise ValueError(f"无效的标识符 {value!r}")
    return value


def text(value):
    return escape(str(value), quote=True)


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"需要有限数值，收到 {value!r}")
    return value


def checked_unique(values):
    values = [required_slug(value) for value in values]
    if len(values) != len(set(values)):
        raise ValueError("标识符重复")


def control_html(card_id, control):
    key = required_slug(control["key"])
    field = f"{card_id}--{key}"
    label = f'<label for="{field}">{text(control["label"])}</label>'
    default = number(control["default"])
    if "choices" in control:
        choices = [number(value) for value in control["choices"]]
        if default not in choices or len(set(choices)) != len(choices):
            raise ValueError(f"{field} 选项或默认值无效")
        options = "".join(
            f'<option value="{value}"{" selected" if value == default else ""}>{value}</option>'
            for value in choices
        )
        return f'<div class="control">{label}<select id="{field}" name="{key}">{options}</select></div>'
    low, high, step = (number(control[name]) for name in ("min", "max", "step"))
    if step <= 0 or low >= high or not low <= default <= high:
        raise ValueError(f"{field} 区间或默认值无效")
    step_count = (default - low) / step
    if not math.isclose(step_count, round(step_count), rel_tol=0, abs_tol=1e-7):
        raise ValueError(f"{field} 默认值不在滑杆步长上")
    unit = text(control.get("unit", ""))
    return (f'<div class="control">{label}'
            f'<output data-value="{key}" for="{field}">{default} {unit}</output>'
            f'<input type="range" name="{key}" id="{field}" value="{default}" '
            f'min="{low}" max="{high}" step="{step}" data-unit="{unit}"></div>')


def static_inputs_html(controls):
    inputs = []
    for control in controls:
        unit = control.get("unit", "")
        inputs.append(f"{control['label']} {control['default']} {unit}".strip())
    return '<p class="static-inputs" data-static-inputs>默认输入 · ' + text("，".join(inputs)) + '</p>'


def render_card(card):
    identifier = required_slug(card["id"])
    model = required_slug(card.get("model", identifier))
    checked_unique(item["key"] for item in card["controls"])
    checked_unique(item["key"] for item in card["results"])
    if not card["controls"] or not card["results"]:
        raise ValueError(f"{identifier} 需要控件和静态结果")
    controls = "\n".join(control_html(identifier, item) for item in card["controls"])
    results = "\n".join(
        f'<div><dt>{text(result["label"])}</dt><dd data-result="{result["key"]}">{text(result["default"])}</dd></div>'
        for result in card["results"]
    )
    condition = f'<p class="limits">{text(card["limits"])}</p>' if card.get("limits") else ""
    return f'''<article id="{identifier}" data-model="{model}" aria-labelledby="{identifier}-title">
<h3 id="{identifier}-title">{text(card["title"])}</h3>
<p class="source">{text(card["source"])}</p>
<p>{text(card["meaning"])}</p>
<p class="formula">{text(card["formula"])}</p>
{static_inputs_html(card["controls"])}
<form class="controls" aria-label="{text(card["title"])}参数" hidden>
{controls}
<button type="reset">恢复默认值</button>
</form>
<dl aria-live="polite">{results}</dl>
<p class="status" data-status role="status"></p>
<figure data-chart hidden><svg role="img" viewBox="0 0 454 216"></svg><div class="legend"></div><figcaption></figcaption></figure>
{condition}</article>'''


def build(spec, models):
    if "</script" in models.lower():
        raise ValueError("计算代码含脚本结束标签")
    groups = spec["groups"]
    all_ids = []
    for group in groups:
        all_ids.append(group["id"])
        all_ids.extend(card["id"] for card in group["cards"])
    checked_unique(all_ids)
    for identifier in all_ids:
        if f"{identifier}-title" in all_ids:
            raise ValueError(f"{identifier} 的标题标识符与其他小节重复")
    navigation = "\n".join(f'<a href="#{group["id"]}">{text(group["title"])}</a>' for group in groups)
    sections = []
    for group in groups:
        cards = "\n".join(render_card(card) for card in group["cards"])
        sections.append(f'<section class="group" id="{group["id"]}"><h2>{text(group["title"])}</h2><div class="cards">{cards}</div></section>')
    body = "\n".join(sections)
    css = (ASSETS / "interactive.css").read_text(encoding="utf-8")
    runtime = (ASSETS / "interactive.js").read_text(encoding="utf-8")
    return f'''<!doctype html>
<html lang="{text(spec.get("lang", "zh-CN"))}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>{text(spec["title"])}</title>
<style>{css}</style>
<main>
<header><h1>{text(spec["title"])}</h1><p>{text(spec["intro"])}</p></header>
<noscript><p>页面显示各模型的默认参数结果与公式。启用 JavaScript 后可调整参数。</p></noscript>
<nav aria-label="主题">{navigation}</nav>
{body}
</main>
<script>{models}</script>
<script>{runtime}</script>
</html>
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("spec", type=Path)
    parser.add_argument("models", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if not args.output.name.endswith(".interactive.html"):
        parser.error("文件名需以 .interactive.html 结尾")
    try:
        page = build(json.loads(args.spec.read_text(encoding="utf-8")), args.models.read_text(encoding="utf-8"))
        atomic_write(args.output, page.encode())
        print(f"HTML {len(page.encode())} bytes")
    except (KeyError, TypeError, ValueError, OSError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
