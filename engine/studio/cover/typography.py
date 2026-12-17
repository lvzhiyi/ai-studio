"""口播封面的中文断行、重点词和字形实测。所有行先测量再绘制，不省略正文。"""
from __future__ import annotations

import re
from dataclasses import dataclass
from functools import lru_cache

from PIL import ImageDraw, ImageFont

from ..packaging import find_font

_NUMBER = re.compile(r"\d+(?:[.,:]\d+)*(?:\s*(?:[a-zA-Z]+|小时|分钟|[%％倍万亿元秒天年次步]))?")
_WORDS = re.compile(r"[0-9a-zA-Z]+(?:[.,:+/-][0-9a-zA-Z]+)*[%％]?|.")
_STOP = "，、。！：；？）》】”……,.!?:;)"


@lru_cache(maxsize=64)
def _font(size: int, latin: bool = False):
    try:
        if latin:
            return ImageFont.truetype("/System/Library/Fonts/HelveticaNeue.ttc", size, index=1)
        # 本机 GB 字体 0、1 都是 W3，封面使用 W6。
        return ImageFont.truetype("/System/Library/Fonts/Hiragino Sans GB.ttc", size, index=2)
    except OSError:
        return find_font(size, bold=True, language="en" if latin else "zh")


def emphasis(title: str, highlight: str) -> str:
    if highlight and highlight in title:
        return highlight
    # 遇到「3D 建模只要 1.2MB」时，优先突出真正的量值。
    match = max(_NUMBER.finditer(title), key=lambda m: len(m[0]), default=None)
    if not match:
        match = re.search("[a-zA-Z][a-zA-Z0-9.+-]*", title)
    return match[0] if match else ""


def _lines(text: str, size: int, width: int, highlight: str = "") -> list[str]:
    """拉丁单词/量词尽量整体换行，避开孤字与行首标点。"""
    font = _font(size)
    tokens = []
    for word in _WORDS.findall(text):
        if word in _STOP and tokens:
            tokens[-1] += word
        elif font.getlength(word) > width:
            tokens.extend(word)
        else:
            tokens.append(word)
    if highlight and highlight in text and font.getlength(highlight) <= width:
        start = text.find(highlight)
        end = start + len(highlight)
        boundaries = [0]
        for token in tokens:
            boundaries.append(boundaries[-1] + len(token))
        if start in boundaries and end in boundaries:
            tokens[boundaries.index(start):boundaries.index(end)] = [highlight]
    lines: list[str] = []
    current: list[str] = []
    for word in tokens:
        trial = "".join(current) + word
        if current and font.getlength(trial) > width:
            lines.append("".join(current).strip())
            current = []
        if current or word.strip():
            current.append(word)
    if current and lines:
        prev = lines[-1]
        while (len(prev) > len("".join(current)) + 1 and not prev[-1].isascii()
               and prev[-1] not in _STOP and not prev.endswith(highlight or " ")
               and font.getlength(prev[-1] + "".join(current)) <= width):
            lines[-1] = prev[:-1]
            current.insert(0, prev[-1])
            prev = lines[-1]
    if current:
        lines.append("".join(current).strip())
    return lines


@dataclass(frozen=True)
class Run:
    text: str
    font: ImageFont.FreeTypeFont
    stroke: int
    marked: bool

    @property
    def box(self):
        return self.font.getbbox(self.text, stroke_width=self.stroke)

    @property
    def width(self) -> int:
        return self.box[2] - self.box[0]

    @property
    def height(self) -> int:
        return self.box[3] - self.box[1]


def _row(line: str, size: int, highlight: str, hero: bool = False) -> list[Run]:
    parts = line.partition(highlight) if highlight else (line, "", "")
    runs = []
    for i, text in enumerate(parts):
        if not text:
            continue
        unit = re.fullmatch(r"([\d.,]+)\s*([a-zA-Z%％]+)", text) if hero else None
        if unit:
            runs.append(Run(unit[1], _font(size, True), 0, True))
            runs.append(Run(unit[2], _font(round(size * .54), True), 0, True))
        else:
            latin = text.isascii()
            scaled = round(size * .49) if hero and i != 1 else size
            runs.append(Run(text, _font(scaled, latin), 0 if latin else max(1, scaled // 63), i == 1))
    return runs


def _width(row: list[Run]) -> int:
    return sum(run.width for run in row)


def _height(row: list[Run]) -> int:
    return max(run.height for run in row)


def _fit_row(text: str, size: int, width: int, highlight: str = "", hero: bool = False):
    row = _row(text, size, highlight, hero)
    while _width(row) > width and size > 8:
        size = max(8, min(size - 1, int(size * width / _width(row))))
        row = _row(text, size, highlight, hero)
    return row


def layout(title: str, highlight: str, width: int, height: int, *, metric: bool = False):
    """短前缀独立放大。其余内容按原顺序、原文字保留，允许长标题增加行数。"""
    key = emphasis(title, highlight)
    prefix = ""
    if key and len(key) <= 10 and (title.startswith(key) or (metric and title.index(key) <= 5)):
        prefix = title[:title.index(key) + len(key)]
        if title[len(prefix):].startswith("的") and len(title) > len(prefix) + 1:
            prefix += "的"
    rest = title[len(prefix):].strip()
    # 短词末尾仅剩标点时同排，避免产生单独一行问号。
    if rest and all(ch in _STOP for ch in rest):
        prefix, rest = "", title
    limit = 1 if prefix and len(rest) <= 7 else max(1, min(3, (len(rest) + 4) // 5))
    size = int(min(width * .26, height * .79))
    while True:
        rows = []
        if prefix:
            hero_size = round(min(width * (.51 if metric else .43), height * (.77 if not rest else .56)))
            if rest:
                hero_size = min(hero_size, int(size * 2.3))
            rows.append(_fit_row(prefix, hero_size, width, key, True))
        lines = _lines(rest, size, width - max(6, size // 18), key)
        for i, line in enumerate(lines):
            mark = key or (line.strip() if i == 0 else "")
            if key and not prefix and not any(key in part for part in lines):
                # 超长强调词跨行时，逐行计算与强调范围的交集。
                offset = rest.find(line, sum(map(len, lines[:i])))
                start = rest.find(key)
                mark = line[max(0, start - offset):max(0, start + len(key) - offset)]
            rows.append(_fit_row(line, size, width, mark))
        gap = max(5, round(size * .20))
        total = sum(_height(r) for r in rows) + gap * (len(rows) - 1)
        if (len(lines) <= limit and total <= height) or size <= 10:
            return rows, gap, total
        size = max(10, int(size * .93))


def draw_copy(draw: ImageDraw.ImageDraw, box, title: str, subtitle: str, highlight: str,
              accent, ink, *, metric: bool = False) -> None:
    x, y, w, h = box
    badge = []
    if subtitle:
        badge = _fit_row(subtitle, min(50, w // 17), int(w * .86))
    head = _height(badge) + int(w * .065) if badge else 0
    rows, gap, total = layout(title, highlight, w, h - head, metric=metric)
    y += (h - head - total) // 2
    if badge:
        run = badge[0]
        bar = max(4, run.height // 4)
        for j in range(3):
            left = x + j * bar * 1.5
            draw.polygon([(left, y + run.height), (left + bar, y),
                          (left + 2 * bar, y), (left + bar, y + run.height)], fill=accent)
        draw.text((x + bar * 7 - run.box[0], y - run.box[1]), run.text, font=run.font, fill=ink)
        y += head
    for row in rows:
        dx = x
        bottom = y + _height(row)
        for run in row:
            fill = accent if run.marked else ink
            draw.text((dx - run.box[0], bottom - run.box[3]), run.text, font=run.font,
                      fill=fill, stroke_width=run.stroke, stroke_fill=fill)
            dx += run.width
        y = bottom + gap
