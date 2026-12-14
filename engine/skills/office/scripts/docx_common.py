#!/usr/bin/env python3
# MIT License. Shared helpers for the docx skill scripts.
"""Shared helpers: paragraph iteration and run-preserving text replacement."""
from __future__ import annotations


def iter_all_paragraphs(doc, include_headers_footers: bool = True):
    """Yield every paragraph in body, tables (recursively), headers, footers."""
    yield from _iter_container(doc)
    if include_headers_footers:
        for section in doc.sections:
            for part in (
                section.header, section.footer,
                section.first_page_header, section.first_page_footer,
                section.even_page_header, section.even_page_footer,
            ):
                if part is not None:
                    yield from _iter_container(part)


def _iter_container(container):
    yield from container.paragraphs
    for table in container.tables:
        yield from _iter_table(table)


def _iter_table(table):
    for row in table.rows:
        for cell in row.cells:
            yield from cell.paragraphs
            for nested in cell.tables:
                yield from _iter_table(nested)


def iter_part_roots(doc):
    """Yield the XML root of the body plus every header/footer part."""
    yield doc.element.body
    seen = set()
    for section in doc.sections:
        for part in (
            section.header, section.footer,
            section.first_page_header, section.first_page_footer,
            section.even_page_header, section.even_page_footer,
        ):
            if part is not None and id(part._element) not in seen:
                seen.add(id(part._element))
                yield part._element


def replace_in_paragraph(para, old: str, new: str) -> int:
    """Replace `old` with `new` in a paragraph, preserving run formatting.

    Strategy: first replace occurrences fully contained in a single run
    (formatting fully preserved). If the needle spans multiple runs, the
    matched runs are collapsed: the replacement inherits the formatting of
    the run where the match starts. Returns number of replacements made.
    """
    if not old or old not in para.text:
        return 0
    runs = para.runs
    texts = [r.text for r in runs]
    full = "".join(texts)
    # Occurrences in the ORIGINAL text (non-overlapping, left to right, like
    # str.replace). Searching once means text that `new` brings in is never
    # matched again (e.g. "Mundo" -> "Mundo editado" used to loop forever).
    matches = []
    pos = full.find(old)
    while pos >= 0:
        matches.append(pos)
        pos = full.find(old, pos + len(old))
    if not matches:
        return 0  # the paragraph text has parts outside its runs
    bounds = []  # (start, end) of each run in `full`
    pos = 0
    for t in texts:
        bounds.append((pos, pos + len(t)))
        pos += len(t)
    # Apply right to left so the offsets of earlier matches stay valid.
    for start in reversed(matches):
        end = start + len(old)
        spans = [(i, max(start, rs) - rs, min(end, re_) - rs)
                 for i, (rs, re_) in enumerate(bounds) if re_ > start and rs < end]
        for n, (i, cs, ce) in enumerate(spans):
            t = texts[i]
            texts[i] = t[:cs] + (new if n == 0 else "") + t[ce:]
    for r, t in zip(runs, texts):
        if r.text != t:
            r.text = t
    return len(matches)
