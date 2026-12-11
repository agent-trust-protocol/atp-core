#!/usr/bin/env python3
"""Extract every normative statement from the Trust Credential section of the draft.

Mechanical on purpose: no judgement about what a statement means. It walks the
HTML of specs/atp-trust/index.html, takes the normative text inside
<section id="trust-credential"> (its informative subsections are skipped and
listed), splits it into sentences, and keeps each sentence that contains an
RFC 2119 keyword in capitals. Each kept sentence becomes one requirement with a
stable id (subsection id + position) and the SHA-256 of its text.

Usage:
  extract_requirements.py <path to specs/atp-trust/index.html> <draft commit>
Prints JSON to stdout.
"""
import hashlib
import json
import re
import sys
from html.parser import HTMLParser

ROOT_SECTION = "trust-credential"
KEYWORD = re.compile(r"\b(MUST NOT|MUST|SHALL NOT|SHALL|REQUIRED)\b")
BLOCKS = {"p", "li"}
SKIP = {"pre", "h1", "h2", "h3", "h4", "h5", "h6", "script", "style"}


class Walker(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.sections = []      # stack of (id, classes)
        self.block = None       # text parts of the open <p>/<li>
        self.skip_depth = 0
        self.units = []         # (section id, tag, text)
        self.skipped_sections = []

    def _in_scope(self):
        ids = [s[0] for s in self.sections]
        if ROOT_SECTION not in ids:
            return False
        return not any("informative" in s[1] for s in self.sections[ids.index(ROOT_SECTION):])

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "section":
            sid, classes = a.get("id", ""), (a.get("class") or "").split()
            ids = [s[0] for s in self.sections]
            if ROOT_SECTION in ids and "informative" in classes:
                self.skipped_sections.append(sid)
            self.sections.append((sid, classes))
        elif tag in SKIP:
            self.skip_depth += 1
        elif tag in BLOCKS and self._in_scope() and self.skip_depth == 0:
            self._close_block()
            self.block = (tag, [])

    def handle_endtag(self, tag):
        if tag == "section":
            self._close_block()
            if self.sections:
                self.sections.pop()
        elif tag in SKIP:
            self.skip_depth = max(0, self.skip_depth - 1)
        elif tag in BLOCKS:
            self._close_block()

    def handle_data(self, data):
        if self.block is not None and self.skip_depth == 0:
            self.block[1].append(data)

    def _close_block(self):
        if self.block is None:
            return
        tag, parts = self.block
        text = re.sub(r"\s+", " ", "".join(parts)).strip()
        if text:
            self.units.append((self.sections[-1][0], tag, text))
        self.block = None


def sentences(text):
    # A sentence ends at ". " followed by a capital letter.
    # Abbreviations that appear in the draft are protected first.
    protected = re.sub(r"\b(v\d+)\.(\d)", r"\1<dot>\2", text)
    parts = re.split(r"(?<=\.)\s+(?=[A-Z])", protected)
    return [p.replace("<dot>", ".").strip() for p in parts if p.strip()]


def main():
    path, commit = sys.argv[1], sys.argv[2]
    with open(path, "rb") as handle:
        raw = handle.read()
    w = Walker()
    w.feed(raw.decode("utf-8"))

    # A paragraph that ends with ":" introduces the list items that follow it:
    # join them so "MUST be an array containing: (a), (b)" is one statement.
    merged = []
    for sid, tag, text in w.units:
        if tag == "li" and merged and merged[-1][2]:
            merged[-1][1] += " " + text
            continue
        merged.append([sid, text, text.endswith(":")])
        if tag == "li":
            merged[-1][2] = False
    # Once a non-list block arrives, the open list is over.
    out, counters = [], {}
    for sid, text, _ in merged:
        for s in sentences(text):
            if not KEYWORD.search(s):
                continue
            counters[sid] = counters.get(sid, 0) + 1
            out.append({
                "id": f"{sid}.{counters[sid]}",
                "section": sid,
                "text": s,
                "textSha256": hashlib.sha256(s.encode("utf-8")).hexdigest(),
                "keywords": sorted(set(KEYWORD.findall(s))),
            })
    json.dump({
        "source": "w3c-cg/atp specs/atp-trust/index.html",
        "draftCommit": commit,
        "sourceSha256": hashlib.sha256(raw).hexdigest(),
        "rootSection": ROOT_SECTION,
        "informativeSubsectionsSkipped": w.skipped_sections,
        "requirements": out,
    }, sys.stdout, indent=2, ensure_ascii=False)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
