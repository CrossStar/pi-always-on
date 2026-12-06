"""docx_revise：按“原文 + 新文本”批量修改 Word，生成修订痕迹（w:del / w:ins）与可选批注（design/plugins.md C5）。

输入 {path, out?, inPlace?: false, edits: [{find, replace, occurrence?: N | "all", where?: {heading?, after?, paragraph?}, comment?}],
      author?: "ao agent", initials?, trackChanges?: true}
输出 {out, backup?, track_changes, author, applied, comments, edits: [{index, status: applied|not_found|ambiguous|unchanged, count,
      location?: {paragraph, heading?, text}, locations?, hint?}]}

- find 是段落里的原文（逐字，可以跨格式不同的几段文字，但不能跨段落）；replace 是改成的文字（可以为空 = 删除）。
  只把真正不同的部分标为修订：共同的开头与结尾（按词边界）保留不动，例如“装机容量 100 MW”→“装机容量 120 MW”只删“100”插“120”。
- 每处修改是一个真正的修订：<w:del w:id w:author w:date><w:r><w:delText>…</w:delText></w:r></w:del> 加
  <w:ins w:id w:author w:date><w:r>…<w:t>…</w:t></w:r></w:ins>；新文字沿用第一个被改动的文字段的格式（rPr）。
  Word / WPS 里显示为“修订”，可以逐条接受或拒绝。trackChanges=false 时直接改文字（不留痕迹）。
- comment：给这处修改加一条 Word 批注（comments.xml、关系与内容类型由 python-docx 建立），范围覆盖删除与插入的文字。
- 找到多处而没给 occurrence 时不改（ambiguous，列出位置）；occurrence 为第几处（从 1 开始）或 "all"。
- where：heading 只在标题文字包含它的章节里找（含下级标题）；after 只在包含这段文字的第一个段落之后找；
  paragraph 为 doc_read 的锚点（p12、t2r3 等，表格行锚点包含该行所有单元格）。
- 输出：默认写到 输出/<原名>-修订.docx（重名加序号）；inPlace=true 时改原文件，并先把原文件复制为 <原名>.docx.bak。
"""

from __future__ import annotations

import copy
import datetime as dt
import os
import shutil
import unicodedata
from typing import Any

from aocommon import ToolError, free_target, log, main, output_in, rel, resolve_in
from docxrev import IGNORABLE, XML_SPACE, ParaInfo, iter_paragraphs, local, max_annotation_id, para_runs, para_text, q, run_text, visible_text

MAX_EDITS = 500


def word_char(c: str) -> bool:
    """词内字符（拉丁字母、数字、小数点）：共同前后缀不在词中间截断。"""
    if c in ".%":
        return True
    return c.isascii() and c.isalnum()


def common_affixes(a: str, b: str) -> tuple[int, int]:
    """a、b 的共同前缀与后缀长度（按词边界后退，前后缀不重叠）。"""
    n = min(len(a), len(b))
    pre = 0
    while pre < n and a[pre] == b[pre]:
        pre += 1
    while 0 < pre and pre < len(a) and word_char(a[pre - 1]) and word_char(a[pre]):
        pre -= 1
    while 0 < pre and pre < len(b) and word_char(b[pre - 1]) and word_char(b[pre]):
        pre -= 1
    suf = 0
    while suf < n - pre and a[len(a) - 1 - suf] == b[len(b) - 1 - suf]:
        suf += 1
    while 0 < suf and suf < len(a) and word_char(a[len(a) - suf]) and word_char(a[len(a) - suf - 1]):
        suf -= 1
    while 0 < suf and suf < len(b) and word_char(b[len(b) - suf]) and word_char(b[len(b) - suf - 1]):
        suf -= 1
    return pre, suf


def compact(s: str) -> str:
    return "".join(ch for ch in unicodedata.normalize("NFKC", s) if not ch.isspace())


class Reviser:
    def __init__(self, doc: Any, author: str, initials: str, track: bool) -> None:
        self.doc = doc
        self.author = author
        self.initials = initials
        self.track = track
        self.date = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.next_id = max_annotation_id(doc.element) + 1
        self.comments = 0

    def _id(self) -> str:
        v = self.next_id
        self.next_id += 1
        return str(v)

    def _change(self, tag: str) -> Any:
        from lxml import etree

        el = etree.Element(q(tag))
        el.set(q("id"), self._id())
        el.set(q("author"), self.author)
        el.set(q("date"), self.date)
        return el

    # -- run 的规整与拆分 ----------------------------------------------------------------

    @staticmethod
    def normalize(p: Any) -> None:
        """每个 run 只留一个内容元素（多个时拆成几个 run，格式照抄），丢掉 lastRenderedPageBreak。"""
        for r in para_runs(p):
            content = [ch for ch in r if local(ch.tag) not in IGNORABLE]
            for ch in [ch for ch in r if local(ch.tag) == "lastRenderedPageBreak"]:
                r.remove(ch)
            if len(content) <= 1:
                continue
            anchor = r
            for ch in content[1:]:
                nr = copy.deepcopy(r)
                for x in list(nr):
                    if local(x.tag) != "rPr":
                        nr.remove(x)
                r.remove(ch)
                nr.append(ch)
                anchor.addnext(nr)
                anchor = nr

    @staticmethod
    def spans(p: Any) -> list[tuple[Any, int, int]]:
        out = []
        pos = 0
        for r in para_runs(p):
            n = len(run_text(r))
            out.append((r, pos, pos + n))
            pos += n
        return out

    def split_at(self, p: Any, pos: int) -> None:
        """在字符位置 pos 处把文字 run 一分为二（pos 落在 run 中间时）。"""
        for r, s, e in self.spans(p):
            if s < pos < e:
                t = r.find(q("t"))
                if t is None:
                    raise ToolError("internal: a non-text run spans a boundary")
                k = pos - s
                text = t.text or ""
                second = copy.deepcopy(r)
                t.text = text[:k]
                t.set(XML_SPACE, "preserve")
                t2 = second.find(q("t"))
                t2.text = text[k:]
                t2.set(XML_SPACE, "preserve")
                r.addnext(second)
                return

    # -- 新文字 ------------------------------------------------------------------------

    @staticmethod
    def make_runs(text: str, rpr: Any) -> list[Any]:
        """新文字 → run 列表（\\t 为 w:tab，\\n 为 w:br），格式用 rpr 的副本。"""
        from lxml import etree

        out = []
        buf = ""

        def run_with(child: Any) -> Any:
            r = etree.Element(q("r"))
            if rpr is not None:
                c = copy.deepcopy(rpr)
                for x in c.findall(q("rPrChange")):
                    c.remove(x)
                r.append(c)
            r.append(child)
            return r

        def flush() -> None:
            nonlocal buf
            if buf:
                t = etree.Element(q("t"))
                t.text = buf
                t.set(XML_SPACE, "preserve")
                out.append(run_with(t))
                buf = ""

        for ch in text:
            if ch == "\t":
                flush()
                out.append(run_with(etree.Element(q("tab"))))
            elif ch == "\n":
                flush()
                out.append(run_with(etree.Element(q("br"))))
            else:
                buf += ch
        flush()
        return out

    # -- 一处修改 ----------------------------------------------------------------------

    def apply(self, p: Any, start: int, end: int, find: str, replace: str, comment: str | None) -> bool:
        """把段落 p 里 [start, end) 的文字（等于 find）改成 replace。返回是否真的改了。"""
        pre, suf = common_affixes(find, replace)
        ds, de = start + pre, end - suf
        ins_text = replace[pre : len(replace) - suf]
        if ds >= de and ins_text == "":
            return False
        self.normalize(p)
        self.split_at(p, ds)
        self.split_at(p, de)
        sp = self.spans(p)
        dels = [r for r, s, e in sp if s >= ds and e <= de and e > s]
        # 格式：第一个被删的 run；纯插入时用插入点前一个（没有就后一个）run
        before = [r for r, s, e in sp if e <= ds and e > s]
        after = [r for r, s, e in sp if s >= ds and e > s]
        fmt_run = dels[0] if dels else (before[-1] if before else (after[0] if after else None))
        rpr = fmt_run.find(q("rPr")) if fmt_run is not None else None
        new_runs = self.make_runs(ins_text, rpr) if ins_text else []
        changed: list[Any] = []

        if self.track:
            wrapper = None
            for r in dels:
                if wrapper is None or r.getprevious() is not wrapper:
                    wrapper = self._change("del")
                    r.addprevious(wrapper)
                    changed.append(wrapper)
                wrapper.append(r)
                for ch in r:
                    if local(ch.tag) == "t":
                        ch.tag = q("delText")
                        ch.set(XML_SPACE, "preserve")
                    elif local(ch.tag) == "instrText":
                        ch.tag = q("delInstrText")
            if new_runs:
                ins = self._change("ins")
                for r in new_runs:
                    ins.append(r)
                self._place(p, ins, changed[-1] if changed else None, before, after)
                changed.append(ins)
        else:
            anchor_prev = dels[-1] if dels else None
            placed: list[Any] = []
            if new_runs:
                if anchor_prev is not None:
                    cur = anchor_prev
                    for r in new_runs:
                        cur.addnext(r)
                        cur = r
                else:
                    first = new_runs[0]
                    self._place(p, first, None, before, after)
                    cur = first
                    for r in new_runs[1:]:
                        cur.addnext(r)
                        cur = r
                placed = new_runs
            for r in dels:
                r.getparent().remove(r)
            changed = placed

        if comment and changed:
            self._comment(changed[0], changed[-1], comment)
        return True

    @staticmethod
    def _place(p: Any, el: Any, after_el: Any, before: list[Any], after: list[Any]) -> None:
        if after_el is not None:
            after_el.addnext(el)
        elif before:
            before[-1].addnext(el)
        elif after:
            after[0].addprevious(el)
        else:
            ppr = p.find(q("pPr"))
            if ppr is not None:
                ppr.addnext(el)
            else:
                p.insert(0, el)

    def _comment(self, first: Any, last: Any, text: str) -> None:
        from lxml import etree

        c = self.doc.comments.add_comment(text=text, author=self.author, initials=self.initials or None)
        cid = str(c.comment_id)
        start = etree.Element(q("commentRangeStart"))
        start.set(q("id"), cid)
        end = etree.Element(q("commentRangeEnd"))
        end.set(q("id"), cid)
        ref_run = etree.Element(q("r"))
        ref = etree.SubElement(ref_run, q("commentReference"))
        ref.set(q("id"), cid)
        first.addprevious(start)
        last.addnext(end)
        end.addnext(ref_run)
        self.comments += 1


# ---------------------------------------------------------------------------------------------


def in_scope(info: ParaInfo, where: dict[str, Any], after_order: int | None) -> bool:
    h = where.get("heading")
    if isinstance(h, str) and h.strip():
        if not any(h.strip() in x for x in info.path):
            return False
    pid = where.get("paragraph")
    if isinstance(pid, str) and pid.strip():
        want = pid.strip()
        if not (info.id == want or info.id.startswith(want + "c") or info.id.startswith(want + "p")):
            return False
    if after_order is not None and info.order < after_order:
        return False
    return True


def find_matches(doc: Any, find: str, where: dict[str, Any]) -> list[tuple[ParaInfo, int]]:
    """所有匹配（段落、起始位置），文档顺序；where.after 的锚点段落里只算锚点之后的。"""
    paras = list(iter_paragraphs(doc))
    after = where.get("after")
    after_order = None
    after_pos = 0
    if isinstance(after, str) and after.strip():
        anchor = next((x for x in paras if after.strip() in para_text(x.el)), None)
        if anchor is None:
            return []
        after_order = anchor.order
        after_pos = para_text(anchor.el).find(after.strip()) + len(after.strip())
    out = []
    for info in paras:
        if not in_scope(info, where, after_order):
            continue
        text = para_text(info.el)
        i = text.find(find, after_pos if after_order == info.order else 0)
        while i >= 0:
            out.append((info, i))
            i = text.find(find, i + len(find))
    return out


def loc(info: ParaInfo, start: int | None = None) -> dict[str, Any]:
    text = visible_text(info.el)
    out: dict[str, Any] = {"paragraph": info.id}
    if info.heading:
        out["heading"] = info.heading
    if start is not None:
        out["offset"] = start
    if start is not None and len(text) > 120:
        a = max(0, start - 40)
        out["text"] = ("…" if a > 0 else "") + text[a : a + 120] + ("…" if a + 120 < len(text) else "")
    else:
        out["text"] = text[:120]
    return out


def run(args: dict[str, Any]) -> dict[str, Any]:
    import docx

    src = resolve_in(args.get("path"), "path")
    if os.path.splitext(src)[1].lower() != ".docx":
        raise ToolError("path must be a .docx file (save .doc / .wps as .docx first)")
    edits = args.get("edits")
    if not isinstance(edits, list) or not edits:
        raise ToolError("edits is required: [{find, replace, occurrence?, where?, comment?}]")
    if len(edits) > MAX_EDITS:
        raise ToolError(f"at most {MAX_EDITS} edits per call")
    in_place = args.get("inPlace") is True
    track = args.get("trackChanges") is not False
    author = str(args.get("author") or "ao agent")[:100]
    initials = str(args.get("initials") or "AO")[:9]

    if in_place:
        target = src
    else:
        out_raw = args.get("out") or f"输出/{os.path.splitext(os.path.basename(src))[0]}-修订.docx"
        target = output_in(out_raw)
        if os.path.splitext(target)[1].lower() != ".docx":
            raise ToolError("out must be a .docx file")
        if os.path.realpath(target) == src:
            raise ToolError("out is the original file; use inPlace: true to revise the original (a .bak copy is kept)")
    log("revise", f"path={rel(src)} edits={len(edits)} track={track} author={author}")
    doc = docx.Document(src)
    rv = Reviser(doc, author, initials, track)
    report = []
    applied = 0
    for i, e in enumerate(edits):
        if not isinstance(e, dict):
            raise ToolError(f"edits[{i}] must be an object")
        find = e.get("find")
        replace = e.get("replace")
        if not isinstance(find, str) or find == "":
            raise ToolError(f"edits[{i}].find is required (the exact text in the document)")
        if not isinstance(replace, str):
            raise ToolError(f"edits[{i}].replace is required (the new text; \"\" deletes)")
        where = e.get("where") if isinstance(e.get("where"), dict) else {}
        occ = e.get("occurrence")
        comment = e.get("comment") if isinstance(e.get("comment"), str) and e.get("comment").strip() else None
        item: dict[str, Any] = {"index": i}
        matches = find_matches(doc, find, where)
        if not matches:
            item.update(status="not_found", count=0)
            target_c = compact(find)
            if target_c:
                near = next((x for x in iter_paragraphs(doc) if in_scope(x, where, None) and target_c in compact(para_text(x.el))), None)
                if near is not None:
                    item["hint"] = f"found in {near.id} when ignoring spaces / full-width forms; copy the exact text from doc_read"
                    item["location"] = loc(near)
            if "hint" not in item and ("\n" in find or len(find) > 30):
                item["hint"] = "find must be the exact text inside one paragraph (copy it from doc_read; it cannot span paragraphs)"
            report.append(item)
            continue
        if occ is None or occ == "":
            if len(matches) > 1:
                item.update(status="ambiguous", count=len(matches), locations=[loc(m[0], m[1]) for m in matches[:10]])
                item["hint"] = "give occurrence (1-based) or \"all\", or narrow it with where.heading / where.paragraph / a longer find"
                report.append(item)
                continue
            chosen = matches
        elif occ == "all":
            chosen = matches
        elif isinstance(occ, int) and not isinstance(occ, bool) and occ >= 1:
            if occ > len(matches):
                item.update(status="not_found", count=0, hint=f"only {len(matches)} occurrence(s) found")
                report.append(item)
                continue
            chosen = [matches[occ - 1]]
        else:
            raise ToolError(f"edits[{i}].occurrence must be a number from 1 or \"all\"")
        # 同一段落里从后往前改，前面的位置不受影响
        locations = [loc(m[0], m[1]) for m in chosen]
        n = 0
        for info, start in sorted(chosen, key=lambda m: (m[0].order, m[1]), reverse=True):
            # 重新核对（前面的修改可能动过这一段）
            if para_text(info.el)[start : start + len(find)] != find:
                continue
            if rv.apply(info.el, start, start + len(find), find, replace, comment):
                n += 1
        if n == 0:
            item.update(status="unchanged", count=0, location=locations[0])
        else:
            item.update(status="applied", count=n, location=locations[0])
            if len(locations) > 1:
                item["locations"] = locations[:20]
            applied += n
        report.append(item)

    os.makedirs(os.path.dirname(target), exist_ok=True)
    result: dict[str, Any] = {}
    if in_place:
        backup = free_target(src + ".bak")
        shutil.copy2(src, backup)
        result["backup"] = rel(backup)
        doc.save(src)
        out_path = src
    else:
        out_path = free_target(target)
        doc.save(out_path)
    log("revise", f"wrote {rel(out_path)}: {applied} change(s), {rv.comments} comment(s)")
    result.update(out=rel(out_path), track_changes=track, author=author, applied=applied, comments=rv.comments, edits=report)
    return result


if __name__ == "__main__":
    main("docx_revise", run)
