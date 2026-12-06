"""docx_changes：列出 Word 里已有的修订（插入 / 删除 / 格式）与批注，用来读评审人标注过的文档（design/plugins.md C5）。

输入 {path, maxItems?: 500}
输出 {path, changes: [{type: insert|delete|format, id, author, date, text, paragraph, heading?}], comments: [{id, author, initials?, date,
      text, anchor, paragraph?, heading?}], counts: {insert, delete, format, comments}, authors, truncated}

- paragraph 为 doc_read 的锚点（p12；表格里的段落 t2r3c1p1），heading 为所在章节的标题；
- comments 的 anchor 是批注范围里的文字（commentRangeStart / End 之间，含删除线文字时去掉删除的部分）；
- 修订和批注不改动文档；要按评审意见修改用 docx_revise。
"""

from __future__ import annotations

import os
from typing import Any

from aocommon import ToolError, log, main, rel, resolve_in
from docxrev import ancestor_para, comments_part, iter_paragraphs, local, part_element, q, run_text


def change_text(el: Any) -> str:
    out = []
    for r in el.iter(q("r")):
        for ch in r:
            t = local(ch.tag)
            if t in ("t", "delText"):
                out.append(ch.text or "")
            elif t == "tab":
                out.append("\t")
            elif t in ("br", "cr"):
                out.append("\n")
    return "".join(out)


def run(args: dict[str, Any]) -> dict[str, Any]:
    import docx

    src = resolve_in(args.get("path"), "path")
    if os.path.splitext(src)[1].lower() != ".docx":
        raise ToolError("path must be a .docx file")
    limit = args.get("maxItems") if isinstance(args.get("maxItems"), int) and args.get("maxItems") > 0 else 500
    doc = docx.Document(src)
    where: dict[Any, Any] = {}
    for info in iter_paragraphs(doc):
        where[info.el] = info

    def place(el: Any) -> dict[str, Any]:
        p = el if local(el.tag) == "p" else ancestor_para(el)
        info = where.get(p)
        if info is None:
            return {}
        out: dict[str, Any] = {"paragraph": info.id}
        if info.heading:
            out["heading"] = info.heading
        return out

    body = doc.element.body
    changes: list[dict[str, Any]] = []
    counts = {"insert": 0, "delete": 0, "format": 0, "comments": 0}
    authors: set[str] = set()
    truncated = False
    for el in body.iter(q("ins"), q("del"), q("rPrChange"), q("pPrChange")):
        t = local(el.tag)
        kind = "insert" if t == "ins" else "delete" if t == "del" else "format"
        # 段落标记的插入 / 删除（w:rPr 里的 w:ins / w:del）没有文字：算格式类
        if kind != "format" and local(el.getparent().tag) == "rPr":
            kind = "format"
        counts[kind] += 1
        a = el.get(q("author")) or ""
        if a:
            authors.add(a)
        if len(changes) >= limit:
            truncated = True
            continue
        item: dict[str, Any] = {"type": kind, "id": el.get(q("id")), "author": a, "date": el.get(q("date"))}
        if kind != "format":
            item["text"] = change_text(el)
        item.update(place(el))
        changes.append(item)

    # 批注：范围里的文字
    anchors: dict[str, list[str]] = {}
    open_ids: set[str] = set()
    first_at: dict[str, Any] = {}
    for el in body.iter():
        t = local(el.tag)
        if t == "commentRangeStart":
            cid = el.get(q("id")) or ""
            open_ids.add(cid)
            anchors.setdefault(cid, [])
            first_at.setdefault(cid, el)
        elif t == "commentRangeEnd":
            open_ids.discard(el.get(q("id")) or "")
        elif t == "commentReference":
            first_at.setdefault(el.get(q("id")) or "", el)
        elif t == "r" and open_ids:
            # 删除线里的文字不算（看到的是修订后的文字）
            anc = el.getparent()
            deleted = False
            while anc is not None and local(anc.tag) != "p":
                if local(anc.tag) in ("del", "moveFrom"):
                    deleted = True
                    break
                anc = anc.getparent()
            if not deleted:
                txt = run_text(el).replace("\ufffc", "")
                for cid in open_ids:
                    anchors[cid].append(txt)
    comments: list[dict[str, Any]] = []
    part = comments_part(doc)
    if part is not None:
        root = part_element(part)
        for c in root.iter(q("comment")):
            cid = c.get(q("id")) or ""
            counts["comments"] += 1
            a = c.get(q("author")) or ""
            if a:
                authors.add(a)
            if len(comments) >= limit:
                truncated = True
                continue
            paras = ["".join(run_text(r) for r in p.iter(q("r"))).replace("\ufffc", "") for p in c.iter(q("p"))]
            item = {"id": cid, "author": a, "date": c.get(q("date")), "text": "\n".join(x for x in paras if x is not None).strip(), "anchor": "".join(anchors.get(cid, [])).strip()}
            ini = c.get(q("initials"))
            if ini:
                item["initials"] = ini
            if cid in first_at:
                item.update(place(first_at[cid]))
            comments.append(item)
    log("changes", f"{rel(src)}: {counts}")
    return {"path": rel(src), "changes": changes, "comments": comments, "counts": counts, "authors": sorted(authors), "truncated": truncated}


if __name__ == "__main__":
    main("docx_changes", run)
