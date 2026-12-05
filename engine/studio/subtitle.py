"""根据台词和音频时长直接生成 SRT 字幕（台词是已知的，不需要再语音识别）。"""
from __future__ import annotations

import re

_BREAK = "。！？!?；;，,、：:…"
_STRIP_TAIL = "。，,、；;：:"


def _split_clause_words(clause: str, max_chars: int) -> list[str]:
    """Split a long English clause on word boundaries before falling back to hard slices."""
    words = clause.strip().split()
    if not words:
        return []
    parts: list[str] = []
    buf = ""
    for word in words:
        candidate = f"{buf} {word}" if buf else word
        if len(candidate) <= max_chars:
            buf = candidate
            continue
        if buf:
            parts.append(buf)
            buf = ""
        while len(word) > max_chars:
            parts.append(word[:max_chars])
            word = word[max_chars:]
        buf = word
    if buf:
        parts.append(buf)
    return parts


def split_text(text: str, max_chars: int = 16, language: str = "zh") -> list[str]:
    """把一句台词按标点切成适合屏幕显示的短句，每段不超过 max_chars 个字。"""
    text = re.sub(r"\s+", " ", text.strip())
    if not text:
        return []
    # 先按标点切成小分句（标点留在分句末尾）
    clauses = re.findall(rf"[^{_BREAK}]+[{_BREAK}]*|[{_BREAK}]+", text)
    chunks: list[str] = []
    buf = ""
    for c in clauses:
        if language == "en":
            c = c.strip()
            if not c:
                continue
        joiner = " " if (language == "en" and buf and not buf.endswith(" ") and not c.startswith(tuple(_BREAK))) else ""
        if len(buf) + len(joiner) + len(c) <= max_chars:
            buf = f"{buf}{joiner}{c}"
            continue
        if buf:
            chunks.append(buf)
            buf = ""
        if language == "en" and " " in c:
            word_parts = _split_clause_words(c, max_chars)
            chunks.extend(word_parts[:-1])
            buf = word_parts[-1] if word_parts else ""
        else:
            while len(c) > max_chars:  # 单个分句太长就硬切
                chunks.append(c[:max_chars])
                c = c[max_chars:]
            buf = c
    if buf:
        chunks.append(buf)
    cleaned = [c.strip().rstrip(_STRIP_TAIL).strip() for c in chunks]
    return [c for c in cleaned if c]


def _ts(sec: float) -> str:
    ms = int(round(sec * 1000))
    h, ms = divmod(ms, 3600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def build_cues(
    lines: list[tuple[float, float, str]],
    max_chars: int | None = None,
    language: str = "zh",
) -> list[tuple[float, float, str]]:
    """lines: [(开始秒, 结束秒, 台词)]。按字数比例分配每段字幕的时间。"""
    limit = max_chars if max_chars is not None else (36 if language == "en" else 16)
    entries: list[tuple[float, float, str]] = []
    for start, end, text in lines:
        chunks = split_text(text, limit, language=language)
        total = sum(len(c) for c in chunks) or 1
        t = start
        for c in chunks:
            d = (end - start) * len(c) / total
            entries.append((t, t + d, c))
            t += d
    return entries


def build_srt(lines: list[tuple[float, float, str]], max_chars: int = 16, language: str = "zh") -> str:
    """lines: [(开始秒, 结束秒, 台词)]。按字数比例分配每段字幕的时间。"""
    entries = build_cues(lines, max_chars=max_chars, language=language)
    return "\n".join(f"{i}\n{_ts(a)} --> {_ts(b)}\n{txt}\n" for i, (a, b, txt) in enumerate(entries, 1))
