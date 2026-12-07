"""Builtin female character reference library for portrait generation."""
from __future__ import annotations

import hashlib
from pathlib import Path

from PIL import Image, ImageOps

from .artifacts import artifact_path
from .config import ROOT

CATEGORY_ORDER = ('face', 'styling')
IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.webp'}
MAX_API_IMAGE_BYTES = 5 * 1024 * 1024


def refs_root() -> Path:
    return ROOT / 'output' / '_character_refs'


def _category_sort_key(name: str) -> tuple[int, str]:
    try:
        idx = CATEGORY_ORDER.index(name)
    except ValueError:
        idx = len(CATEGORY_ORDER)
    return (idx, name)


def resolve_ref(ref_id: str) -> Path:
    if not isinstance(ref_id, str) or '\\' in ref_id or '/' not in ref_id:
        raise ValueError('找不到指定的人物参考图')
    parts = ref_id.split('/')
    if len(parts) != 2:
        raise ValueError('找不到指定的人物参考图')
    category, filename = parts
    if (
        not category
        or not filename
        or category in ('.', '..')
        or filename in ('.', '..')
        or category.startswith('.')
        or filename.startswith('.')
        or Path(filename).suffix.lower() not in IMAGE_EXTS
    ):
        raise ValueError('找不到指定的人物参考图')

    root = refs_root()
    cat_dir = root / category
    target = cat_dir / filename
    if not root.is_dir() or cat_dir.is_symlink() or target.is_symlink():
        raise ValueError('找不到指定的人物参考图')
    resolved_root = root.resolve()
    resolved_target = target.resolve()
    if not resolved_target.is_relative_to(resolved_root) or not resolved_target.is_file():
        raise ValueError('找不到指定的人物参考图')
    return resolved_target


def list_refs(category: str = '', query: str = '', offset: int = 0, limit: int = 36) -> dict:
    root = refs_root()
    bounded_limit = max(1, min(100, int(limit)))
    bounded_offset = max(0, int(offset))
    if not root.is_dir():
        return {
            'categories': [],
            'total': 0,
            'offset': bounded_offset,
            'limit': bounded_limit,
            'items': [],
        }

    cat_dirs = [
        d for d in root.iterdir()
        if not d.name.startswith('.') and not d.is_symlink() and d.is_dir()
    ]
    cat_dirs.sort(key=lambda d: _category_sort_key(d.name))

    categories: list[dict] = []
    matched: list[dict] = []
    q = (query or '').strip().lower()
    cat_filter = (category or '').strip()

    for cat_dir in cat_dirs:
        files = sorted(
            (
                p for p in cat_dir.iterdir()
                if not p.name.startswith('.')
                and not p.is_symlink()
                and p.is_file()
                and p.suffix.lower() in IMAGE_EXTS
            ),
            key=lambda p: p.name,
        )
        if not files:
            continue
        categories.append({'name': cat_dir.name, 'count': len(files)})
        if cat_filter and cat_dir.name != cat_filter:
            continue
        for p in files:
            rel_id = f'{cat_dir.name}/{p.name}'
            if q and q not in p.name.lower() and q not in rel_id.lower():
                continue
            matched.append({
                'id': rel_id,
                'category': cat_dir.name,
                'name': p.stem,
            })

    total = len(matched)
    page_items = matched[bounded_offset:bounded_offset + bounded_limit]
    return {
        'categories': categories,
        'total': total,
        'offset': bounded_offset,
        'limit': bounded_limit,
        'items': page_items,
    }


def ref_thumbnail(ref_id: str, max_side: int = 260) -> Path:
    src = resolve_ref(ref_id)
    stat = src.stat()
    side = max(64, min(800, int(max_side)))
    digest = hashlib.sha256(f'{ref_id}:{stat.st_mtime_ns}:{side}'.encode('utf-8')).hexdigest()
    thumb = refs_root() / '.thumbs' / f'{digest}.jpg'
    if thumb.is_file():
        return thumb

    thumb.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(src) as opened:
        im = ImageOps.exif_transpose(opened)
        if im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info):
            bg = Image.new('RGB', im.size, (242, 242, 242))
            rgba = im.convert('RGBA')
            bg.paste(rgba, mask=rgba.getchannel('A'))
            im = bg
        else:
            im = im.convert('RGB')
        im.thumbnail((side, side), Image.Resampling.LANCZOS)
        with artifact_path(thumb) as temp:
            im.save(temp, format='JPEG', quality=82, optimize=True)
    return thumb


def save_library_reference(ref_id: str, dst: Path, max_bytes: int = MAX_API_IMAGE_BYTES) -> Path:
    src = resolve_ref(ref_id)
    dst.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with Image.open(src) as opened:
        clean = ImageOps.exif_transpose(opened).convert('RGB')
        clean.thumbnail((1536, 1536), Image.Resampling.LANCZOS)
        clean.info.clear()
        with artifact_path(dst) as temp:
            clean.save(temp, format='PNG', optimize=True)
            while temp.stat().st_size > max_bytes and max(clean.size) > 512:
                next_size = (max(256, int(clean.width * 0.85)), max(256, int(clean.height * 0.85)))
                clean = clean.resize(next_size, Image.Resampling.LANCZOS)
                clean.save(temp, format='PNG', optimize=True)
        if dst.stat().st_size > max_bytes:
            dst.unlink(missing_ok=True)
            raise ValueError(f'人物参考图压缩后仍超过 5 MB 上限：{src.name}')
    return dst
