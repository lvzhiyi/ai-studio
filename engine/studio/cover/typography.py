"""口播封面的中文断行、重点词和字形实测。所有行先测量再绘制，不省略正文。"""
from __future__ import annotations

import re
from dataclasses import dataclass
from functools import lru_cache

from PIL import ImageDraw, ImageFont

from ..packaging import find_font

_NUMBER = re.compile(r"\d+(?:[.,:]\d+)*(?:\s*(?:[a-zA-Z]+|小时|分钟|[%％倍万亿元秒天年次步]))?")
_WORDS = re.compile(r"[0-9a-zA-Z]+(?:[.,:+/-][0-9a-zA-Z]+)*[%％]?|.")
_SCRIPT_RUNS = re.compile(r"[\x00-\x7f]+|[^\x00-\x7f]+")
_STOP = "，、。！：；？）》】”……,.!?:;)"
_LATIN_OPTICAL = 1.24


FONT_CHOICES = {
    "default": (
        [("/System/Library/Fonts/Hiragino Sans GB.ttc", 2)],
        [("/System/Library/Fonts/HelveticaNeue.ttc", 1)],
    ),
    "impact": (
        [("/System/Library/Fonts/Hiragino Sans GB.ttc", 2)],
        [("/System/Library/Fonts/Supplemental/Impact.ttf", 0), ("/System/Library/Fonts/Supplemental/Arial Black.ttf", 0)],
    ),
    "serif": (
        [("/System/Library/Fonts/Supplemental/Songti.ttc", 1), ("/System/Library/Fonts/Hiragino Sans GB.ttc", 2)],
        [("/System/Library/Fonts/Supplemental/Georgia Bold.ttf", 0), ("/System/Library/Fonts/Times.ttc", 1)],
    ),
    "mono": (
        [("/System/Library/Fonts/Hiragino Sans GB.ttc", 0)],
        [("/System/Library/Fonts/Menlo.ttc", 1)],
    ),
    "rounded": (
        [("/System/Library/Fonts/STHeiti Medium.ttc", 1), ("/System/Library/Fonts/STHeiti Medium.ttc", 0), ("/System/Library/Fonts/Hiragino Sans GB.ttc", 2)],
        [("/System/Library/Fonts/Supplemental/Arial Rounded Bold.ttf", 0)],
    ),
}


@lru_cache(maxsize=256)
def _font(size: int, latin: bool = False, style: str = "default"):
    sz = max(8, int(size))
    zh_list, en_list = FONT_CHOICES.get(style, FONT_CHOICES["default"])
    candidates = en_list if latin else zh_list
    for path, idx in candidates:
        try:
            return ImageFont.truetype(path, sz, index=idx)
        except OSError:
            continue
    try:
        if latin:
            return ImageFont.truetype("/System/Library/Fonts/HelveticaNeue.ttc", sz, index=1)
        # 本机 GB 字体 0、1 都是 W3，封面使用 W6。
        return ImageFont.truetype("/System/Library/Fonts/Hiragino Sans GB.ttc", sz, index=2)
    except OSError:
        return find_font(sz, bold=True, language="en" if latin else "zh")


@lru_cache(maxsize=256)
def _ref_baseline(size: int, latin: bool, style: str = "default") -> int:
    font = _font(size, latin, style)
    if latin:
        return font.getbbox("H")[3]
    box = font.getbbox("国")
    return box[3] - round((box[3] - box[1]) * 0.04)


def emphasis(title: str, highlight: str) -> str:
    if highlight:
        if highlight in title:
            return highlight
        needle = re.sub(r"\s+", "", highlight).lower()
        if needle:
            compact_chars = []
            spans = []
            for idx, ch in enumerate(title):
                if ch.isspace():
                    continue
                compact_chars.append(ch.lower())
                spans.append(idx)
            pos = "".join(compact_chars).find(needle)
            if pos >= 0:
                return title[spans[pos]:spans[pos + len(needle) - 1] + 1]
    # 遇到「3D 建模只要 1.2MB」时，优先突出真正的量值。
    match = max(_NUMBER.finditer(title), key=lambda m: len(m[0]), default=None)
    if not match:
        match = re.search("[a-zA-Z][a-zA-Z0-9.+-]*", title)
    return match[0] if match else ""


def _is_latin_copy(text: str) -> bool:
    letters = sum(1 for ch in text if ch.isascii() and ch.isalpha())
    return letters >= max(4, int(len(text) * 0.45))


@dataclass(frozen=True)
class Run:
    text: str
    font: ImageFont.FreeTypeFont
    stroke: int
    marked: bool
    baseline: int

    @property
    def box(self):
        return self.font.getbbox(self.text, stroke_width=self.stroke)

    @property
    def width(self) -> int:
        return self.box[2] - self.box[0]

    @property
    def above(self) -> int:
        if not self.text.strip():
            return 0
        return max(0, self.baseline - self.box[1])

    @property
    def below(self) -> int:
        if not self.text.strip():
            return 0
        return max(0, self.box[3] - self.baseline)

    @property
    def height(self) -> int:
        return self.above + self.below


def _row_above(row: list[Run]) -> int:
    return max((run.above for run in row), default=0)


def _row_below(row: list[Run]) -> int:
    return max((run.below for run in row), default=0)


def _width(row: list[Run]) -> int:
    return sum(run.width for run in row)


def _height(row: list[Run]) -> int:
    return _row_above(row) + _row_below(row)


def _cjk_stroke(size: int, style: str) -> int:
    if style == "impact":
        return max(2, size // 28)
    if style == "mono":
        return 0
    return max(1, size // 63)


def _row(line: str, size: int, highlight: str = "", hero: bool = False, *,
         style: str = "default", pure_latin: bool = False) -> list[Run]:
    parts = line.partition(highlight) if (highlight and highlight in line) else (line, "", "")
    runs: list[Run] = []
    for i, part in enumerate(parts):
        if not part:
            continue
        marked = i == 1
        unit = re.fullmatch(r"([\d.,]+)\s*([a-zA-Z%％]+)", part) if (hero and marked) else None
        if unit:
            s1, s2 = size, max(8, round(size * 0.54))
            runs.append(Run(unit[1], _font(s1, True, style), 0, True, _ref_baseline(s1, True, style)))
            runs.append(Run(unit[2], _font(s2, True, style), 0, True, _ref_baseline(s2, True, style)))
            continue
        base_sz = max(8, round(size * 0.49)) if (hero and not marked) else size
        for seg in _SCRIPT_RUNS.findall(part):
            latin = seg.isascii()
            sz = base_sz if (not latin or pure_latin or hero) else max(8, round(base_sz * _LATIN_OPTICAL))
            stroke = 0 if latin else _cjk_stroke(sz, style)
            runs.append(Run(seg, _font(sz, latin, style), stroke, marked, _ref_baseline(sz, latin, style)))
    return runs


def _measure(text: str, size: int, style: str, pure_latin: bool) -> int:
    return _width(_row(text, size, style=style, pure_latin=pure_latin))


def _lines(text: str, size: int, width: int, highlight: str = "", *,
           style: str = "default", pure_latin: bool = False) -> list[str]:
    """拉丁单词/量词尽量整体换行，避开孤字与行首标点。"""
    tokens: list[str] = []
    for word in _WORDS.findall(text):
        if word in _STOP and tokens:
            tokens[-1] += word
        elif _measure(word, size, style, pure_latin) > width:
            tokens.extend(word)
        else:
            tokens.append(word)
    if highlight and highlight in text and _measure(highlight, size, style, pure_latin) <= width:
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
        if current and _measure(trial.strip(), size, style, pure_latin) > width:
            lines.append("".join(current).strip())
            current = []
        if current or word.strip():
            current.append(word)
    if current and lines:
        prev = lines[-1]
        while (len(prev) > len("".join(current)) + 1 and not prev[-1].isascii()
               and prev[-1] not in _STOP and not prev.endswith(highlight or " ")
               and _measure((prev[-1] + "".join(current)).strip(), size, style, pure_latin) <= width):
            lines[-1] = prev[:-1]
            current.insert(0, prev[-1])
            prev = lines[-1]
    if current:
        lines.append("".join(current).strip())
    return lines


def _fit_row(text: str, size: int, width: int, highlight: str = "", hero: bool = False, *,
             style: str = "default", pure_latin: bool = False) -> list[Run]:
    row = _row(text, size, highlight, hero, style=style, pure_latin=pure_latin)
    while _width(row) > width and size > 8:
        size = max(8, min(size - 1, int(size * width / _width(row))))
        row = _row(text, size, highlight, hero, style=style, pure_latin=pure_latin)
    return row


def layout(title: str, highlight: str, width: int, height: int, *, metric: bool = False,
           font_style: str = "default", font_scale: float = 1.0):
    """仅数字大字（metric）模板放大前缀；其余模板保持全行字号统一、字号滑块真实线性生效。"""
    key = emphasis(title, highlight)
    prefix = ""
    if metric and key and len(key) <= 10 and title.find(key) <= 5:
        prefix = title[:title.index(key) + len(key)]
        if title[len(prefix):].startswith("的") and len(title) > len(prefix) + 1:
            prefix += "的"
    rest = title[len(prefix):].strip()
    # 短词末尾仅剩标点时同排，避免产生单独一行问号。
    if rest and all(ch in _STOP for ch in rest):
        prefix, rest = "", title
    pure_latin = _is_latin_copy(rest or title)
    scale = max(0.5, min(1.8, float(font_scale or 1.0)))
    base_cjk = max(12, round(min(width * 0.15, height * 0.22)))
    base = round(base_cjk * _LATIN_OPTICAL) if pure_latin else base_cjk
    size = max(10, round(base * scale))
    while True:
        rows: list[list[Run]] = []
        if prefix:
            hero_cap = height * (0.75 if not rest else 0.52)
            hero_sz = max(12, round(min(width * 0.45 * scale, hero_cap, size * 2.3 if rest else height)))
            rows.append(_fit_row(prefix, hero_sz, width, key, True, style=font_style, pure_latin=pure_latin))
        if rest:
            lines = _lines(rest, size, width - max(4, size // 20), key, style=font_style, pure_latin=pure_latin)
            key_start = rest.find(key) if key else -1
            key_end = key_start + len(key) if key_start >= 0 else -1
            cursor = 0
            for i, line in enumerate(lines):
                pos = rest.find(line, cursor)
                if pos < 0:
                    pos = cursor
                cursor = pos + len(line)
                if key and key in line:
                    mark = key
                elif key_start >= 0 and pos < key_end and cursor > key_start:
                    mark = line[max(0, key_start - pos):min(len(line), key_end - pos)]
                elif not key and not prefix and i == 0:
                    mark = line.strip()
                else:
                    mark = ""
                rows.append(_row(line, size, mark, False, style=font_style, pure_latin=pure_latin))
        gap = max(4, round(size * (0.12 if pure_latin else 0.18)))
        total = sum(_height(r) for r in rows) + gap * max(0, len(rows) - 1)
        max_w = max((_width(r) for r in rows), default=0)
        if (max_w <= width and total <= height) or size <= 10:
            return rows, gap, total
        size = max(10, size - 2 if size < 80 else min(size - 2, int(size * 0.96)))


def _draw_row(draw: ImageDraw.ImageDraw, x: int, y: int, row: list[Run], accent, ink, *,
              force_ink: bool = False) -> None:
    baseline_y = y + _row_above(row)
    dx = x
    for run in row:
        fill = ink if force_ink else (accent if run.marked else ink)
        draw.text((dx - run.box[0], baseline_y - run.baseline), run.text, font=run.font,
                  fill=fill, stroke_width=run.stroke, stroke_fill=fill)
        dx += run.width


def draw_copy(draw: ImageDraw.ImageDraw, box, title: str, subtitle: str, highlight: str,
              accent, ink, *, metric: bool = False, font_style: str = "default",
              font_scale: float = 1.0) -> None:
    x, y, w, h = box
    scale = max(0.5, min(1.8, float(font_scale or 1.0)))
    badge: list[Run] = []
    if subtitle:
        sub_pure_latin = _is_latin_copy(subtitle)
        sub_sz = max(12, round(min(50, w // 17) * min(1.3, max(0.75, scale))))
        badge = _fit_row(subtitle, sub_sz, int(w * 0.86), style=font_style, pure_latin=sub_pure_latin)
    head = _height(badge) + int(w * 0.065) if badge else 0
    rows, gap, total = layout(title, highlight, w, h - head, metric=metric,
                              font_style=font_style, font_scale=font_scale)
    y += (h - head - total) // 2
    if badge:
        bh = _height(badge)
        bar = max(4, bh // 4)
        for j in range(3):
            left = x + j * bar * 1.5
            draw.polygon([(left, y + bh), (left + bar, y),
                          (left + 2 * bar, y), (left + bar, y + bh)], fill=accent)
        _draw_row(draw, x + round(bar * 7), y, badge, accent, ink, force_ink=True)
        y += head
    for row in rows:
        _draw_row(draw, x, y, row, accent, ink)
        y += _height(row) + gap
