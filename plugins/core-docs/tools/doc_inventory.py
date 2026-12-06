"""doc_inventory：盘点工作区里的资料（design/plugins.md C3）——类别、页数、新旧版本、重复文件。

输入 {dir?, recursive?: true, maxFiles?: 5000}
输出 {dir, files: [{path, name, kind, size, modified, pages, sha1, duplicate_of, version_group, version, latest, category}],
      counts: {files, duplicates, version_groups, by_category}, truncated}

- duplicate_of：内容（sha1）相同的文件里最早出现的那一个的路径；
- version_group：去掉版本后缀（v1 / V2.1 / 日期 / 修订 / 终稿 / 副本 / (1)…）后的文件名，同组多于一个文件时才给；
  latest：组内修改时间最新的为 true；
- category：按文件名关键词猜的类别（可研、测风、辐照、询价、批复、地勘、政策、合同、评审…），猜不出为 null。
"""

from __future__ import annotations

import hashlib
import os
import re
import zipfile
from datetime import datetime, timezone
from typing import Any

from aocommon import ToolError, log, main, rel, resolve_in, workspace

KINDS = {
    "pdf": {".pdf"},
    "image": {".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp"},
    "docx": {".docx"},
    "doc": {".doc", ".wps"},
    "xlsx": {".xlsx", ".xlsm"},
    "xls": {".xls", ".et"},
    "pptx": {".pptx"},
    "text": {".txt", ".md", ".csv", ".tsv"},
    "dwg": {".dwg", ".dxf"},
    "archive": {".zip", ".rar", ".7z"},
}

# 类别关键词（按顺序匹配第一个；更具体的放前面）
CATEGORIES: list[tuple[str, str]] = [
    ("评审", r"评审|审查意见|专家意见|评估意见"),
    ("批复", r"批复|核准|备案|批文|立项"),
    ("测风", r"测风|风资源|风能资源|风况|测风塔"),
    ("辐照", r"辐照|辐射|光资源|太阳能资源|光照"),
    ("可研", r"可研|可行性研究|可行性"),
    ("询价", r"询价|报价|比价|价格|单价"),
    ("地勘", r"地勘|地质|勘察|岩土|勘探"),
    ("接入", r"接入系统|接入方案|送出|并网"),
    ("环评", r"环评|环境影响|水保|水土保持"),
    ("土地", r"用地|土地|征地|租地|林地|压覆"),
    ("合同", r"合同|协议|中标|招标|投标"),
    ("概算", r"概算|估算|预算|投资估算|决算|结算"),
    ("财务", r"财务|经济评价|经评|测算|收益率"),
    ("政策", r"政策|通知|办法|规定|意见的通知|发改|能源局|电价"),
    ("设计", r"初设|初步设计|施工图|设计说明|图纸"),
]

VERSION_PATTERNS = [
    r"[\s_\-－—]*[（(]\d{1,2}[)）]$",  # 复制产生的 (1)
    r"[\s_\-－—]*(?:-\s*)?副本$",
    r"[\s_\-－—]*[vV]\d+(?:\.\d+)*$",
    r"[\s_\-－—]*第?[一二三四五六七八九十\d]+(?:版|稿)$",
    r"[\s_\-－—]*(?:修订|修改|修正|更新|最终|最新|终|定|初|送审|报批|报审|征求意见|评审|备案|盖章|签字)(?:版|稿|后)?$",
    r"[\s_\-－—]*(?:19|20)\d{2}[.\-_年]?\d{1,2}[.\-_月]?\d{1,2}日?$",
    r"[\s_\-－—]*(?:19|20)\d{2}[.\-_年]\d{1,2}月?$",
    r"[\s_\-－—]*\d{6}$",
    r"[\s_\-－—]*[（(](?:修订|修改|最终|终|定|初|送审|报批)(?:版|稿)?[)）]$",
]


def kind_of(name: str) -> str:
    ext = os.path.splitext(name)[1].lower()
    for k, exts in KINDS.items():
        if ext in exts:
            return k
    return "other"


def category_of(name: str) -> str | None:
    stem = os.path.splitext(name)[0]
    for cat, pat in CATEGORIES:
        if re.search(pat, stem):
            return cat
    return None


def version_key(name: str) -> tuple[str, str]:
    """(去掉版本后缀的文件名, 去掉的部分)。反复剥离直到不再变化。"""
    stem, ext = os.path.splitext(name)
    base = stem.strip()
    stripped = []
    for _ in range(6):
        before = base
        for pat in VERSION_PATTERNS:
            m = re.search(pat, base)
            if m and m.start() > 0:
                stripped.insert(0, m.group(0).strip(" _-－—"))
                base = base[: m.start()].rstrip(" _-－—")
        if base == before:
            break
    return f"{base}{ext.lower()}", "".join(stripped)


def page_count(path: str, kind: str) -> int | None:
    try:
        if kind == "pdf":
            import pymupdf

            with pymupdf.open(path) as d:
                return d.page_count
        if kind == "image":
            return 1
        if kind == "pptx":
            with zipfile.ZipFile(path) as z:
                return sum(1 for n in z.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n))
        if kind == "xlsx":
            with zipfile.ZipFile(path) as z:
                return len(re.findall(rb"<(?:\w+:)?sheet\s", z.read("xl/workbook.xml")))
    except Exception as e:  # noqa: BLE001 —— 坏文件不影响盘点
        log("inventory", f"WARNING cannot count pages of {rel(path)}: {type(e).__name__}: {e}")
    return None


def sha1_of(path: str) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run(args: dict[str, Any]) -> dict[str, Any]:
    root = resolve_in(args.get("dir") or workspace(), "dir")
    if not os.path.isdir(root):
        raise ToolError(f"{args.get('dir')} is not a folder")
    recursive = args.get("recursive", True) is not False
    max_files = args.get("maxFiles", 5000)
    if not isinstance(max_files, int) or max_files < 1:
        raise ToolError("maxFiles must be a positive integer")
    paths: list[str] = []
    truncated = False
    for cur, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in ("__pycache__", "node_modules"))
        for f in sorted(files):
            if f.startswith(".") or f.startswith("~$"):
                continue
            if len(paths) >= max_files:
                truncated = True
                break
            paths.append(os.path.join(cur, f))
        if truncated or not recursive:
            break
    log("inventory", f"{rel(root) or '.'}: {len(paths)} file(s){' (truncated)' if truncated else ''}")
    out: list[dict[str, Any]] = []
    by_sha: dict[str, list[dict[str, Any]]] = {}
    groups: dict[str, list[dict[str, Any]]] = {}
    for i, p in enumerate(paths, start=1):
        st = os.stat(p)
        name = os.path.basename(p)
        kind = kind_of(name)
        sha = sha1_of(p)
        r = rel(p)
        key, ver = version_key(name)
        item: dict[str, Any] = {
            "path": r,
            "name": name,
            "kind": kind,
            "size": st.st_size,
            "modified": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).astimezone().isoformat(timespec="seconds"),
            "pages": page_count(p, kind),
            "sha1": sha,
            "duplicate_of": None,
            "version_group": None,
            "version": ver or None,
            "latest": None,
            "category": category_of(name),
            "_mtime": st.st_mtime,
        }
        groups.setdefault(os.path.join(os.path.dirname(r), key), []).append(item)
        out.append(item)
        by_sha.setdefault(sha, []).append(item)
        if i % 200 == 0:
            log("inventory", f"{i}/{len(paths)} hashed")
    # 重复文件：同一内容里“原件”为没有版本 / 副本后缀、修改最早的那个，其余标 duplicate_of
    for same in by_sha.values():
        if len(same) < 2:
            continue
        orig = min(same, key=lambda m: (m["version"] is not None, m["_mtime"], m["path"]))
        for m in same:
            if m is not orig:
                m["duplicate_of"] = orig["path"]
    n_groups = 0
    for key, members in groups.items():
        # 只有内容不同的多个文件才算版本组（完全相同的是重复）
        distinct = {m["sha1"] for m in members}
        if len(members) < 2 or len(distinct) < 2:
            continue
        n_groups += 1
        newest = max(members, key=lambda m: m["_mtime"])
        for m in members:
            m["version_group"] = os.path.basename(key)
            m["latest"] = m is newest
    by_cat: dict[str, int] = {}
    for m in out:
        m.pop("_mtime", None)
        c = m["category"] or "未分类"
        by_cat[c] = by_cat.get(c, 0) + 1
    dups = sum(1 for m in out if m["duplicate_of"] is not None)
    log("inventory", f"duplicates={dups} version_groups={n_groups} categories={len(by_cat)}")
    return {
        "dir": rel(root) or ".",
        "files": out,
        "counts": {"files": len(out), "duplicates": dups, "version_groups": n_groups, "by_category": by_cat},
        "truncated": truncated,
    }


if __name__ == "__main__":
    main("doc_inventory", run)
