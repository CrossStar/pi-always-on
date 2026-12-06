"""docxrev：Word 修订（tracked changes）与批注的公共部分（docx_revise / docx_changes 共用；design/plugins.md C5）。

- 段落编号与 doc_read 一致：正文段落 p1、p2…（只数正文里直接的段落）；表格里的段落为 t<表>r<行>c<列>p<段>
  （doc_read 的表格行锚点 t2r3 是它的前缀）；正文里内容控件（w:sdt）中的段落为 sdt<序号>p<段>。
- 可见文字：段落里的 w:r（含 w:hyperlink、w:ins、w:smartTag、w:customXml、w:fldSimple、w:sdt 里的），不含 w:del / w:moveFrom；
  w:tab 为 \\t，w:br / w:cr 为 \\n，图片、域代码等其他内容为 \\uFFFC（匹配不能跨过它们）。
"""

from __future__ import annotations

import re
from typing import Any, Iterator

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML_SPACE = "{http://www.w3.org/XML/1998/namespace}space"
BARRIER = "\ufffc"


def q(tag: str) -> str:
    return f"{{{W}}}{tag}"


def local(tag: Any) -> str:
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


# 段落里含可见 run 的容器（递归进去找 w:r）
RUN_CONTAINERS = {"hyperlink", "ins", "smartTag", "customXml", "fldSimple", "sdt", "sdtContent", "moveTo"}
# run 里不占字符、拆分时丢掉的缓存提示
IGNORABLE = {"rPr", "lastRenderedPageBreak"}


def child_text(ch: Any) -> str:
    """run 里一个内容元素对应的字符。"""
    t = local(ch.tag)
    if t == "t":
        return ch.text or ""
    if t == "tab":
        return "\t"
    if t in ("br", "cr"):
        return "\n"
    if t == "noBreakHyphen":
        return "-"
    if t in ("softHyphen", "lastRenderedPageBreak", "rPr", "delText", "delInstrText"):
        return ""
    return BARRIER


def run_text(r: Any) -> str:
    return "".join(child_text(ch) for ch in r)


def para_runs(p: Any) -> list[Any]:
    """段落里可见的 w:r（按文档顺序）。"""
    out: list[Any] = []

    def walk(el: Any) -> None:
        for ch in el:
            t = local(ch.tag)
            if t == "r":
                out.append(ch)
            elif t in RUN_CONTAINERS:
                walk(ch)

    walk(p)
    return out


def para_text(p: Any) -> str:
    return "".join(run_text(r) for r in para_runs(p))


def visible_text(p: Any) -> str:
    """给人看的段落文字（去掉占位符）。"""
    return para_text(p).replace(BARRIER, "")


# ---------------------------------------------------------------------------------------------
# 标题


class Headings:
    """段落是否为标题、标题级别（样式名 Heading N / 标题 N，或段落 / 样式的大纲级别）。"""

    def __init__(self, doc: Any) -> None:
        self.levels: dict[str, int] = {}
        try:
            styles_el = doc.styles.element
        except Exception:  # noqa: BLE001 —— 没有样式部件
            return
        for s in styles_el.iter(q("style")):
            sid = s.get(q("styleId"))
            if sid is None:
                continue
            name_el = s.find(q("name"))
            name = (name_el.get(q("val")) if name_el is not None else "") or ""
            lvl = None
            m = re.match(r"^\s*(?:heading|标题)\s*(\d)\s*$", name, re.I)
            if m:
                lvl = int(m.group(1))
            else:
                ol = s.find(f"{q('pPr')}/{q('outlineLvl')}")
                if ol is not None and (ol.get(q("val")) or "").isdigit() and int(ol.get(q("val"))) < 9:
                    lvl = int(ol.get(q("val"))) + 1
            if name.lower() == "title" or name == "标题":
                lvl = 0
            if lvl is not None:
                self.levels[sid] = lvl

    def level(self, p: Any) -> int | None:
        ppr = p.find(q("pPr"))
        if ppr is None:
            return None
        ol = ppr.find(q("outlineLvl"))
        if ol is not None and (ol.get(q("val")) or "").isdigit() and int(ol.get(q("val"))) < 9:
            return int(ol.get(q("val"))) + 1
        ps = ppr.find(q("pStyle"))
        if ps is None:
            return None
        return self.levels.get(ps.get(q("val")) or "")


# ---------------------------------------------------------------------------------------------
# 遍历


class ParaInfo:
    __slots__ = ("el", "id", "heading", "path", "order")

    def __init__(self, el: Any, pid: str, heading: str | None, path: list[str], order: int) -> None:
        self.el = el
        self.id = pid
        self.heading = heading
        self.path = path
        self.order = order


def iter_paragraphs(doc: Any) -> Iterator[ParaInfo]:
    """正文与表格里的全部段落（文档顺序），带编号与所在标题。"""
    heads = Headings(doc)
    stack: list[tuple[int, str]] = []
    pi = ti = si = 0
    order = 0

    def cur() -> tuple[str | None, list[str]]:
        return (stack[-1][1] if stack else None), [t for _, t in stack]

    for el in doc.element.body.iterchildren():
        t = local(el.tag)
        if t == "p":
            pi += 1
            lvl = heads.level(el)
            if lvl is not None:
                txt = visible_text(el).strip()
                if txt:
                    while stack and stack[-1][0] >= lvl:
                        stack.pop()
                    stack.append((lvl, txt))
            h, path = cur()
            order += 1
            yield ParaInfo(el, f"p{pi}", h, path, order)
        elif t == "tbl":
            ti += 1
            h, path = cur()
            for ri, tr in enumerate(el.findall(q("tr")), start=1):
                for ci, tc in enumerate(tr.findall(q("tc")), start=1):
                    for k, p in enumerate(tc.iter(q("p")), start=1):
                        order += 1
                        yield ParaInfo(p, f"t{ti}r{ri}c{ci}p{k}", h, path, order)
        elif t == "sdt":
            si += 1
            h, path = cur()
            for k, p in enumerate(el.iter(q("p")), start=1):
                order += 1
                yield ParaInfo(p, f"sdt{si}p{k}", h, path, order)


def max_annotation_id(root: Any) -> int:
    """文档里已有的 w:id 的最大值（修订 ID 从它之后编）。"""
    m = 0
    attr = q("id")
    for el in root.iter():
        v = el.get(attr)
        if v is not None and v.lstrip("-").isdigit():
            m = max(m, int(v))
    return m


def ancestor_para(el: Any) -> Any:
    cur = el.getparent()
    while cur is not None and local(cur.tag) != "p":
        cur = cur.getparent()
    return cur


def comments_part(doc: Any) -> Any:
    """文档的批注部件（没有时 None）。"""
    for rel in doc.part.rels.values():
        if rel.reltype.endswith("/comments") and not rel.is_external:
            return rel.target_part
    return None


def part_element(part: Any) -> Any:
    el = getattr(part, "element", None)
    if el is not None:
        return el
    from lxml import etree

    return etree.fromstring(part.blob)
