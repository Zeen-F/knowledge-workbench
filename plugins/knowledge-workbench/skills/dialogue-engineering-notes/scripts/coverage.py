#!/usr/bin/env python3
"""Check that every indexed section, user line and figure has a disposition."""

import argparse
from collections import Counter
import csv
import os
from pathlib import Path
import re

from dialogue import atomic_write, load_index

QUESTION_META = re.compile(r"^>\s*(?:提问时间|发送时间|时间|Date|Time|Timestamp)\s*[:：]", re.IGNORECASE)


def rows(path):
    with path.open(encoding="utf-8", newline="") as handle:
        for row in csv.reader(handle, delimiter="\t"):
            if row and not row[0].startswith("#"):
                yield row


def cell(value):
    return str(value).replace("|", "\\|").replace("\n", " ")


def table(header, data):
    fields = [header, ["---"] * len(header), *data]
    return "\n".join("| " + " | ".join(map(cell, row)) + " |" for row in fields)


def line_span(start, end):
    return f"L{start}" if start == end else f"L{start}–{end}"


def resolve_notes(paths, out_path):
    files = []
    out_resolved = out_path.resolve()
    seen = set()
    for path in paths:
        candidates = sorted(path.glob("*.md")) if path.is_dir() else [path]
        for candidate in candidates:
            resolved = candidate.resolve()
            if resolved == out_resolved or resolved in seen:
                continue
            if not candidate.is_file():
                raise ValueError(f"笔记文件不存在 {candidate}")
            seen.add(resolved)
            files.append(candidate)
    if not files:
        raise ValueError("未找到可校验的 Markdown 笔记文件。")
    return files


def collect_headings(note_files):
    plain = set()
    scoped = set()
    for path in note_files:
        text = path.read_text(encoding="utf-8")
        for heading in re.findall(r"^#{2,6}\s+(.+?)\s*$", text, flags=re.MULTILINE):
            plain.add(heading)
            scoped.add(f"{path.name}#{heading}")
            scoped.add(f"{path.stem}#{heading}")
    return plain, scoped


def group_map(index, plan, note_files):
    segments = index["segments"]
    ids = [segment["id"] for segment in segments]
    positions = {name: offset for offset, name in enumerate(ids)}
    plain_headings, scoped_headings = collect_headings(note_files)
    valid_targets = plain_headings | scoped_headings
    matched = {}
    display = []
    for identifier, state, target, detail in rows(plan):
        start, _, end = identifier.partition("..")
        first, last = positions[start], positions[end or start]
        if first > last or start.split("-")[0] != ids[last].split("-")[0]:
            raise ValueError(f"范围倒置或跨轮 {identifier}")
        if state not in {"正文", "合并", "正文与交互", "用户提问", "教学组织"} or not detail.strip():
            raise ValueError(f"账本行缺少有效处置或说明 {identifier}")
        targets = [item.strip() for item in target.split("；")]
        if target != "—" and set(targets) - valid_targets:
            raise ValueError(f"正文没有对应小节 {set(targets) - valid_targets}")
        if target == "—" and state not in {"用户提问", "教学组织"}:
            raise ValueError(f"缺少正文落点 {identifier}")
        for part in segments[first:last + 1]:
            key = part["id"]
            if key in matched:
                raise ValueError(f"段号重复 {key}")
            matched[key] = (state, target, detail)
        display.append((identifier.replace("..", " 至 "), line_span(segments[first]["start"], segments[last]["end"]), state, target, detail))
    missing = set(ids) - matched.keys()
    if missing:
        raise ValueError("缺失段号 " + ", ".join(sorted(missing)))
    return matched, display


def anchor_map(index, source, work):
    question_lines = {}
    meta_lines = {}
    answer_lines = {}
    for segment in index["segments"]:
        start, end = segment["start"], segment["end"]
        turn = segment["id"].split("-")[0]
        if "-A" in segment["id"]:
            answer_lines.update((line, turn) for line in range(start, end + 1))
            continue
        text = (work / "segments" / f"{segment['key']}.txt").read_text(encoding="utf-8")
        for line, value in enumerate(text.split("\n"), start):
            stripped = value.strip()
            if not stripped:
                continue
            if QUESTION_META.match(stripped):
                meta_lines[line] = turn
            else:
                question_lines[line] = turn
    display = []
    seen = set()
    for number, granularity, spans, reason in rows(source):
        line = int(number)
        turn = question_lines.get(line) or meta_lines[line]
        if line in seen or not reason or granularity not in {"句级", "段级", "不确定", "无回指"}:
            raise ValueError(f"问句 L{line} 的定位不完整或重复")
        seen.add(line)
        formatted = []
        if spans == "—" and granularity in {"句级", "段级"}:
            raise ValueError(f"问句 L{line} 缺少源锚")
        if spans != "—" and granularity == "无回指":
            raise ValueError(f"问句 L{line} 的状态与源锚冲突")
        if spans != "—":
            for span in spans.split(","):
                first, _, last = span.partition("-")
                low, high = int(first), int(last or first)
                origin = answer_lines.get(low)
                if low > high or high >= line or not origin or answer_lines.get(high) != origin:
                    raise ValueError(f"问句 L{line} 的源锚 {span} 不是先前同一答复中的范围")
                formatted.append(f"{origin} {line_span(low, high)}")
        display.append((f"{turn} L{line}", granularity, "；".join(formatted) or "—", reason))
    if set(question_lines) - seen:
        raise ValueError(f"未标注的问句行 {sorted(set(question_lines) - seen)}")
    skipped_meta = len(set(meta_lines) - seen)
    return display, skipped_meta


def figure_map(index, matched, reviewed, visual_notes):
    actual = {figure["id"] for figure in index["figures"] if figure["kind"] == "svg"}
    if reviewed - actual or not visual_notes.keys() <= reviewed:
        raise ValueError("需用已经核对的内嵌 SVG 图号记录视觉证据")
    for figure in index["figures"]:
        state, target, _ = matched[figure["segment"]]
        identifier = figure["id"]
        if figure["kind"] == "reference":
            handling = "引用图位，未获取外部文件"
        elif identifier in reviewed:
            handling = visual_notes.get(identifier, "核对内嵌图标签或局部图形")
        elif state == "正文与交互":
            handling = "按邻近公式及默认值重建，图形细节待核对"
        else:
            handling = "随邻文归并，图形细节待核对"
        yield identifier, f"{figure['segment']} L{figure['line']}", handling, target


def format_note_links(note_files, out_path):
    base = out_path.resolve().parent
    links = []
    for path in note_files:
        rel = Path(os.path.relpath(path.resolve(), base)).as_posix()
        if not rel.startswith("."):
            rel = f"./{rel}"
        links.append(f"[{path.name}]({rel})")
    if len(links) == 1:
        return f"正文见 {links[0]}。"
    return "正文见：\n" + "\n".join(f"- {link}" for link in links)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", required=True, type=Path)
    parser.add_argument("--notes", required=True, nargs="+", type=Path)
    parser.add_argument("--map", required=True, type=Path)
    parser.add_argument("--anchors", required=True, type=Path)
    parser.add_argument("--reviewed", nargs="*", default=[])
    parser.add_argument("--visual-notes", type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    try:
        index = load_index(args.work)
        note_files = resolve_notes(args.notes, args.out)
        matched, dispositions = group_map(index, args.map, note_files)
        anchors, skipped_meta = anchor_map(index, args.anchors, args.work)
        visual_notes = dict(rows(args.visual_notes)) if args.visual_notes else {}
        figures = list(figure_map(index, matched, set(args.reviewed), visual_notes))
        counts = Counter(item[0] for item in matched.values())
        groups = "，".join(f"{label} {count} 段" for label, count in counts.items())
        meta_note = f"（已自动忽略 {skipped_meta} 行导出时间元数据）" if skipped_meta else ""
        content = (
            f"# {index['source_name']}｜覆盖账本\n\n"
            f"原件含 {index['turns']} 轮、{index['lines']} 行。SHA-256 `{index['sha256']}`。"
            f"已对 {len(matched)} 段逐段登记，{groups}。"
            f"题面所含的数值、假设和答复归入对应主题；目录卡、装饰数字、寒暄及重复例子依据所在段归并。"
            f"导出抬头至 L{index['preamble_ends']} 用于识别材料，Q/A 标记及轮次分隔线用于定位。{meta_note}\n\n"
            f"{format_note_links(note_files, args.out)}\n\n"
            "## 追问的候选源锚\n\n"
            "定位依据为原文里的相邻答复、术语、数值和当前追问的回应。"
            "句级指可指到单句、公式或单个表格行；段级指可指到连续的论证或算例；不确定保留多解或缺失出处。"
            "这些都属于推断，导出没有记录用户的实际选区。\n\n"
            + table(("问句行", "推断粒度", "候选源锚", "定位依据"), anchors)
            + "\n\n## 逐段去向\n\n"
            + table(("段号", "原文件行", "处理", "正文主题", "保留的内容"), dispositions)
            + f"\n\n## 图位\n\n{len(figures)} 处已登记。核对图形的范围见各行。\n\n"
            + table(("图号", "原文位置", "处理", "对应主题"), figures) + "\n"
        )
        atomic_write(args.out, content.encode())
        print(f"覆盖 {len(matched)}/{len(index['segments'])} 段，{len(anchors)} 条问句行（跳过元数据 {skipped_meta} 行），{len(figures)} 处图位，关联 {len(note_files)} 份笔记。")
    except (KeyError, OSError, ValueError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
