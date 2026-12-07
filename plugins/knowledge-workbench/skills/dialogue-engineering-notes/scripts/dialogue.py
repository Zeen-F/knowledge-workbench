#!/usr/bin/env python3
"""Index a Q/A Markdown export and keep image data out of ordinary reads."""

import argparse
from base64 import b64decode
from binascii import Error as Base64Error
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import re
import sys
import tempfile
import time
from urllib.parse import unquote_to_bytes
from xml.etree import ElementTree


INDEX_VERSION = 3
ROLE = re.compile(r"^(?:\*\*)?([QA])\s*[:：](?:\*\*)?$")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
HEADING = re.compile(r"^#{1,2}[ \t]+(.+?)\s*#*\s*$")
_UNIT = (
    r"(?:Vpp|mVrms|Vrms|dB/dec|dBc|dBm|dB|V/μs|V/us|V/s|V⁻¹|V\^-1|"
    r"[mμun]?A/[μu]?m|[mμunpfkMGT]?Hz|[mμunpfkMGT]?V|[mμunpfkMGT]?A|"
    r"[mμunpfkMGT]?W|[mμunpfkMGT]?F|[mμunpfkMGT]?S|[mμunpfkMGT]?Ω|"
    r"[mμunpfkMGT]?s|[mμunc]m|f[pz]\d|"
    r"FS|倍|%|°|rad/s|rad)"
)
_QTY = rf"(?:约\s*)?(?:[≥≤<>≈~～+\-−±]\s*)*\d+(?:[.,]\d+)*(?:\s*{_UNIT})*"
VALUE_HEADING = re.compile(rf"^{_QTY}(?:\s*(?:[±～~–—\-−/×x]|至)\s*{_QTY})*$")
IMAGE_LINE = re.compile(r"^\s*!\[([^\]]*)\]\((\S+)\)\s*$")
INLINE_IMAGE = re.compile(r"!\[([^\]]*)\]\(([^\s)]+)\)")
FIGURE_TAG = re.compile(r"⟦图:[0-9a-f]{64}⟧")
DATA_IMAGE = re.compile(r"data:image/[^\s<>]+", re.IGNORECASE)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        pending = Path(handle.name)
        handle.write(data)
    try:
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def json_bytes(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_index(work):
    index = read_json(work / "index.json")
    if index["version"] != INDEX_VERSION:
        raise ValueError("索引版本已变更，请先运行 prepare。")
    return index


def fence_mask(lines):
    active = None
    for line in lines:
        marker = FENCE.match(line)
        if active:
            yield True
            if marker and marker[1][0] == active[0] and len(marker[1]) >= len(active) and not marker[2].strip():
                active = None
        elif marker:
            active = marker[1]
            yield True
        else:
            yield False


def role_sections(lines, code_lines):
    markers = []
    for number, (line, code_line) in enumerate(zip(lines, code_lines), 1):
        role = None if code_line else ROLE.fullmatch(line.strip())
        if role:
            expected = "Q" if len(markers) % 2 == 0 else "A"
            if role[1] != expected:
                raise ValueError(f"L{number} 角色标记应为 {expected}。请检查导出边界。")
            markers.append(number)
    if not markers or len(markers) % 2:
        raise ValueError("需要完整的 Q/A Markdown 导出。未找到成对角色标记。")
    sections = []
    for part, (marker, stop) in enumerate(zip(markers, markers[1:] + [len(lines) + 1])):
        start = marker + 1
        end = stop - 1
        while end >= start and not lines[end - 1].strip():
            end -= 1
        if part % 2 and start <= end and lines[end - 1].strip() == "---" and not code_lines[end - 1]:
            end -= 1
        while start <= end and not lines[start - 1].strip():
            start += 1
        if start > end or not any(line.strip() for line in lines[start - 1:end]):
            raise ValueError(f"L{marker} 后没有正文。")
        sections.append((f"R{part // 2 + 1:02d}", "Q" if part % 2 == 0 else "A", marker, start, end))
    return sections


def heading_title(line):
    match = HEADING.match(line)
    if not match:
        return None
    title = match[1].replace("**", "").strip()
    return title if title and not VALUE_HEADING.fullmatch(title) else None


def split_section(lines, code_lines, role, start, end):
    boundaries = [(start, "问题" if role == "Q" else "开头")]
    if role == "A":
        for number in range(start, end + 1):
            title = None if code_lines[number - 1] else heading_title(lines[number - 1])
            if title:
                if number == start:
                    boundaries[0] = (number, title)
                else:
                    boundaries.append((number, title))
    for (first, title), stop in zip(boundaries, [number for number, _ in boundaries[1:]] + [end + 1]):
        last = stop - 1
        while not lines[last - 1].strip():
            last -= 1
        yield first, last, title


def hide_images(line, number, segment, figures, work):
    def replace(alt, uri):
        raw = uri.encode()
        key = digest(raw)
        kind = "svg" if uri.lower().startswith("data:image/svg+xml,") or uri.lower().startswith("data:image/svg+xml;") else "reference"
        if uri.lower().startswith("data:") and kind != "svg":
            kind = "embedded"
        if kind in {"svg", "embedded"}:
            blob = work / "blobs" / f"{key}.uri"
            if not blob.exists():
                atomic_write(blob, raw)
        figures.append({"id": f"F{len(figures) + 1:03d}", "segment": segment,
                        "line": number, "key": key, "kind": kind,
                        "alt": alt, "uri_bytes": len(raw)})
        return f"⟦图:{key}⟧"

    pattern = IMAGE_LINE if IMAGE_LINE.fullmatch(line) else INLINE_IMAGE
    line = pattern.sub(lambda match: replace(*match.groups()), line)
    return DATA_IMAGE.sub(lambda match: replace("", match.group()), line)


def check_count(index, expected):
    if expected is not None and index["turns"] != expected:
        raise ValueError(f"预期 {expected} 轮，识别到 {index['turns']} 轮。")


def cache_complete(index, work):
    segment_keys = {row["key"] for row in index["segments"]}
    asset_keys = {row["key"] for row in index["figures"] if row["kind"] != "reference"}
    return (all((work / "segments" / f"{key}.txt").is_file() for key in segment_keys)
            and all((work / "blobs" / f"{key}.uri").is_file() for key in asset_keys))


def prepare(args):
    started = time.perf_counter()
    source = args.source.read_bytes()
    source_key = digest(source)
    path = args.work / "index.json"
    if (path.is_file() and (prior := read_json(path))["version"] == INDEX_VERSION
            and prior["sha256"] == source_key and cache_complete(prior, args.work)):
        check_count(prior, args.expect_turns)
        print(json.dumps({**prior["stats"], "index_hit": True, "segments_new": 0,
                          "segments_reused": len(prior["segments"]),
                          "elapsed_ms": round((time.perf_counter() - started) * 1000, 2)}, ensure_ascii=False))
        return

    lines = source.decode("utf-8-sig").split("\n")
    if lines[-1] == "":
        lines.pop()
    lines = [line.removesuffix("\r") for line in lines]
    code_lines = list(fence_mask(lines))
    sections = role_sections(lines, code_lines)
    index = {"version": INDEX_VERSION, "sha256": source_key, "source_name": args.source.name,
             "turns": len(sections) // 2, "lines": len(lines), "preamble_ends": sections[0][2] - 1,
             "segments": [], "figures": []}
    check_count(index, args.expect_turns)
    counts = Counter()
    for turn, role, marker, start, end in sections:
        for count, (first, last, title) in enumerate(split_section(lines, code_lines, role, start, end), 1):
            item_id = f"{turn}-{role}{count:02d}"
            safe_lines = [hide_images(lines[number - 1], number, item_id, index["figures"], args.work)
                          for number in range(first, last + 1)]
            payload = "\n".join(safe_lines).encode()
            key = digest(payload)
            obj = args.work / "segments" / f"{key}.txt"
            counts["reused" if obj.exists() else "new"] += 1
            if not obj.exists():
                atomic_write(obj, payload)
            clean = FIGURE_TAG.sub("", payload.decode())
            counts["text_chars"] += len(clean)
            counts["text_bytes"] += len(clean.encode())
            index["segments"].append({"id": item_id, "role_marker": marker, "start": first,
                                      "end": last, "title": DATA_IMAGE.sub("[图]", title), "key": key})

    figures = index["figures"]
    kinds = Counter(item["kind"] for item in figures)
    stats = {"turns": index["turns"], "lines": len(lines), "source_bytes": len(source),
             "text_chars": counts["text_chars"], "text_bytes": counts["text_bytes"],
             "segments": len(index["segments"]), "figures": dict(kinds),
             "distinct_embedded": len({item["key"] for item in figures if item["kind"] != "reference"}),
             "embedded_uri_bytes": sum(item["uri_bytes"] for item in figures if item["kind"] != "reference")}
    index["stats"] = stats
    atomic_write(path, json_bytes(index))
    print(json.dumps({**stats, "index_hit": False, "segments_new": counts["new"],
                      "segments_reused": counts["reused"],
                      "elapsed_ms": round((time.perf_counter() - started) * 1000, 2)}, ensure_ascii=False))


def select_segments(index, selectors):
    items = index["segments"]
    available = {item["id"] for item in items}
    turns = {item.split("-")[0] for item in available}
    missing = set(selectors) - available - turns
    if missing:
        raise ValueError("未知段号或轮次 " + ", ".join(sorted(missing)))
    return [item for item in items if not selectors or item["id"] in selectors or item["id"].split("-")[0] in selectors]


def show_index(args):
    index = load_index(args.work)
    if args.figures:
        for item in index["figures"]:
            print(f"{item['id']}\t{item['segment']}\tL{item['line']}\t{item['kind']}\t{item['key'][:12]}\t{item['alt']}")
        return
    for item in select_segments(index, args.selectors):
        print(f"{item['id']}\t{item['start']}\t{item['end']}\t{item['title']}")


def read_segments(args):
    index = load_index(args.work)
    by_line = defaultdict(list)
    for fig in index["figures"]:
        by_line[fig["line"]].append(fig)
    for item in select_segments(index, args.selectors):
        if (args.start and item["end"] < args.start) or (args.end and item["start"] > args.end):
            continue
        print(f"\n[{item['id']} L{item['start']}–{item['end']}] {item['title']}")
        obj = args.work / "segments" / f"{item['key']}.txt"
        for number, line in enumerate(obj.read_text(encoding="utf-8").split("\n"), item["start"]):
            if not line or (args.start and number < args.start) or (args.end and number > args.end):
                continue
            locators = iter(by_line[number])
            def label(_):
                figure = next(locators)
                return f"[图 {figure['id']} {figure['kind']}{' · ' + figure['alt'] if figure['alt'] else ''}]"
            print(f"{number}\t{FIGURE_TAG.sub(label, line)}")


def memo_path(work, index, segment, recipe, depends):
    items = {item["id"]: item for item in index["segments"]}
    providers = [items[item]["key"] for item in depends]
    subject = items[segment]["key"]
    key = digest(json_bytes([recipe, subject, *providers]))
    return work / "memo" / f"{key}.md"


def memo(args):
    index = load_index(args.work)
    file = memo_path(args.work, index, args.segment, args.recipe, args.depends)
    if args.put:
        atomic_write(file, args.put.read_bytes())
    elif file.is_file():
        sys.stdout.write(file.read_text(encoding="utf-8"))
    else:
        print(f"缓存未命中 {args.segment} {args.recipe}", file=sys.stderr)
        return 3
    return 0


SVG_NAMESPACE = "http://www.w3.org/2000/svg"
SVG_TAGS = set("svg g title desc defs clipPath mask linearGradient radialGradient stop marker symbol use rect circle ellipse line polyline polygon path text tspan".split())
SVG_ATTRIBUTES = set("id viewBox width height x y x1 y1 x2 y2 cx cy r rx ry fx fy d points transform preserveAspectRatio fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray opacity clip-path mask marker-start marker-mid marker-end gradientUnits gradientTransform offset stop-color stop-opacity font-size font-weight font-family font-style text-anchor dominant-baseline alignment-baseline dy dx refX refY markerWidth markerHeight markerUnits orient href".split())
LOCAL_URL = re.compile(r"url\(#[\w.-]+\)", re.IGNORECASE)


def safe_svg(node):
    tag = node.tag.removeprefix(f"{{{SVG_NAMESPACE}}}")
    if tag not in SVG_TAGS:
        return None
    attributes = {}
    for name, value in node.attrib.items():
        name = name.removeprefix("{http://www.w3.org/1999/xlink}")
        if name not in SVG_ATTRIBUTES:
            continue
        if name == "href" and not re.fullmatch(r"#[\w.-]+", value):
            continue
        if "url" in value.lower() and not LOCAL_URL.fullmatch(value):
            continue
        attributes[name] = value
    cleaned = ElementTree.Element(tag, attributes)
    if tag in {"text", "tspan", "title", "desc"}:
        cleaned.text = node.text
        cleaned.tail = node.tail
    for child in node:
        result = safe_svg(child)
        if result is not None:
            cleaned.append(result)
    return cleaned


def decode_svg_figure(work, item, preview_path=None):
    if item["kind"] != "svg":
        raise ValueError(f"{item['id']} 不是可解码的本地内嵌 SVG。")
    uri = (work / "blobs" / f"{item['key']}.uri").read_bytes()
    header, _, encoded = uri.partition(b",")
    if len(encoded) > 2_000_000:
        raise ValueError(f"{item['id']} SVG 过大，请单独检查。")
    decoded = unquote_to_bytes(encoded)
    if b"base64" in header.lower().split(b";"):
        decoded = b64decode(decoded, validate=True)
    markup = decoded.decode("utf-8-sig")
    if re.search(r"<!\s*(?:DOCTYPE|ENTITY)", markup, re.IGNORECASE):
        raise ValueError(f"{item['id']} SVG 含文档类型或实体声明。")
    original = ElementTree.fromstring(markup)
    cleaned = safe_svg(original)
    if cleaned is None or cleaned.tag != "svg":
        raise ValueError(f"{item['id']} 图片根元素需要是 SVG。")
    cleaned.set("xmlns", SVG_NAMESPACE)
    labels = [" ".join("".join(node.itertext()).split()) for node in cleaned.iter()
              if node.tag in {"text", "title", "desc"}]
    if preview_path:
        atomic_write(preview_path, ElementTree.tostring(cleaned, encoding="utf-8"))
    return {"id": item["id"], "segment": item["segment"], "line": item["line"],
            "sha256": item["key"], "decoded_bytes": len(decoded),
            "labels": [label for label in labels if label],
            "preview": str(preview_path) if preview_path else None}


def figure(args):
    index = load_index(args.work)
    by_id = {f["id"]: f for f in index["figures"]}
    batch = bool(args.turn or args.segment or args.all_svg or len(args.figure_ids) > 1)
    if args.preview and batch:
        raise ValueError("批量查图请使用 --preview-dir，不要与 --preview 混用。")
    targets = []
    if args.figure_ids:
        for fid in args.figure_ids:
            item = by_id.get(fid)
            if not item:
                raise ValueError(f"未知图号 {fid}。")
            targets.append(item)
    if args.turn or args.segment or args.all_svg:
        seen = {item["id"] for item in targets}
        turn_set = set(args.turn)
        seg_set = set(args.segment)
        for item in index["figures"]:
            if item["kind"] != "svg" or item["id"] in seen:
                continue
            seg = item["segment"]
            if args.all_svg or seg in seg_set or seg.split("-")[0] in turn_set:
                targets.append(item)
                seen.add(item["id"])
    if not targets:
        raise ValueError("未匹配到可解码的内嵌 SVG，请提供图号或 --turn / --segment / --all-svg。")
    for item in targets:
        preview_path = args.preview
        if args.preview_dir:
            preview_path = args.preview_dir / f"{item['id']}.svg"
        record = decode_svg_figure(args.work, item, preview_path)
        print(json.dumps(record, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", required=True, type=Path)
    sub = parser.add_subparsers(dest="command", required=True)
    ingest = sub.add_parser("prepare")
    ingest.add_argument("source", type=Path)
    ingest.add_argument("--expect-turns", type=int)
    ingest.set_defaults(run=prepare)
    listing = sub.add_parser("index")
    listing.add_argument("selectors", nargs="*")
    listing.add_argument("--figures", action="store_true")
    listing.set_defaults(run=show_index)
    reading = sub.add_parser("read")
    reading.add_argument("selectors", nargs="*")
    reading.add_argument("--start", type=int)
    reading.add_argument("--end", type=int)
    reading.set_defaults(run=read_segments)
    memory = sub.add_parser("memo")
    memory.add_argument("segment")
    memory.add_argument("--recipe", required=True)
    memory.add_argument("--depends", nargs="*", default=[])
    memory.add_argument("--put", type=Path)
    memory.set_defaults(run=memo)
    inspect = sub.add_parser("figure")
    inspect.add_argument("figure_ids", nargs="*")
    inspect.add_argument("--turn", nargs="*", default=[])
    inspect.add_argument("--segment", nargs="*", default=[])
    inspect.add_argument("--all-svg", action="store_true")
    inspect.add_argument("--preview", type=Path)
    inspect.add_argument("--preview-dir", type=Path)
    inspect.set_defaults(run=figure)
    args = parser.parse_args()
    try:
        return args.run(args) or 0
    except (KeyError, OSError, ValueError, StopIteration, Base64Error, ElementTree.ParseError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
