"""本机口播导出收尾。时间线、译文和现成媒体由导出方指定，服务端只接收分镜元数据。"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess as sp
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse
from uuid import NAMESPACE_URL, uuid5

import httpx
import soundfile as sf
from PIL import Image, ImageDraw

from . import explainer, flow_quality, flow_reference, flow_studio, packaging

FPS = 24
SIZE = (1920, 1080)
RATE = 48_000
SAMPLES = RATE // FPS


def digest(path: Path) -> str:
    with path.open('rb') as fp:
        return hashlib.file_digest(fp, 'sha256').hexdigest()


def read(path: Path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def _checked_line(value: str, limit: int, field: str) -> str:
    """在固化媒体目录前按工坊的 UTF-16 长度检查，不静默截断作者的标题。"""
    if (not isinstance(value, str) or not value.strip() or len(value.encode('utf-16-le')) > limit * 2
            or re.search(r'[\x00-\x1f\x7f-\x9f\u2028\u2029]', value)):
        raise ValueError(f'{field}须为非空单行，最多 {limit} 字')
    return value.strip()


def timestamp(frame: int) -> str:
    sec, ms = divmod(round(frame * 1000 / FPS), 1000)
    return f'{sec // 3600:02}:{(sec // 60) % 60:02}:{sec % 60:02},{ms:03}'


def streams(file: Path) -> list[dict]:
    return json.loads(sp.check_output([
        'ffprobe', '-v', 'error', '-show_streams', '-of', 'json', str(file)
    ]))['streams']


def video_info(file: Path, frames: int | None = None, *, sound=False) -> dict:
    info = streams(file)
    video = next((v for v in info if v['codec_type'] == 'video'), None)
    if not video or video['avg_frame_rate'] != '24/1' or not video.get('nb_frames'):
        raise ValueError('需要固定 24 fps 的本地来源视频')
    count = int(video['nb_frames'])
    if frames is not None and count != frames:
        raise ValueError(f'时间线有 {frames} 帧，视频实际有 {count} 帧')
    if sound:
        audio = next((v for v in info if v['codec_type'] == 'audio'), None)
        if not audio or abs(float(audio['duration']) - count / FPS) > 1 / FPS:
            raise ValueError('原声轨道缺失或与画面时长不符')
    return video


def split_cues(timeline: dict, translations: list[str]) -> list[list[dict]]:
    """用原始帧号切分。空缺或跨段不能悄悄对齐到另一句。"""
    cues, cuts = timeline['subtitles'], timeline['cut']
    if not isinstance(translations, list) or not cues or len(cues) != len(translations):
        raise ValueError('中英字幕条数不一致')
    if not 1 <= len(cuts) <= 60:
        raise ValueError('同步项目须包含 1 到 60 段')
    position = end = idx = 0
    result = []
    for cut in cuts:
        start, length = cut['start'], cut['length']
        if (any(type(cut[k]) is not int for k in ('start', 'length', 'src')) or
                start != position or length < 1 or cut['src'] < 0 or type(cut['host']) is not bool):
            raise ValueError('分镜时码无效或不连续')
        position += length
        rows = []
        while idx < len(cues) and cues[idx][0] < position:
            a, b, en = cues[idx]
            zh = translations[idx]
            if type(a) is not int or type(b) is not int or not max(start, end) <= a < b <= position:
                raise ValueError(f'第 {idx + 1} 条字幕重叠或跨越分镜边界')
            if any(not isinstance(s, str) or not s.strip() or '\n' in s or '\r' in s for s in (zh, en)):
                raise ValueError(f'第 {idx + 1} 条字幕无效')
            rows.append(dict(startSec=(a - start) / FPS, endSec=(b - start) / FPS, en=en, zh=zh))
            idx += 1
            end = b
        if not rows:
            raise ValueError(f'第 {len(result) + 1} 段没有对应字幕')
        result.append(rows)
    if position != timeline['frames'] or idx != len(cues):
        raise ValueError('时间线尾部有缺失')
    return result


def bilingual_srt(timeline: dict, zh: list[str]) -> str:
    return ''.join(f'{i}\n{timestamp(a)} --> {timestamp(b)}\n{t}\n{en}\n\n'
                   for i, ((a, b, en), t) in enumerate(zip(timeline['subtitles'], zh, strict=True), 1))


def _strip(text: str, path: Path) -> None:
    strip = Image.new('RGBA', (1920, 56))
    if text:
        font = packaging.find_font(40, bold=True)
        left, top, right, bottom = font.getbbox(text)
        if right - left > 1650 or bottom - top > 51:
            raise ValueError('中文字幕过长，请先调整断句')
        draw = ImageDraw.Draw(strip)
        pad = (right - left) // 2 + 26
        draw.rounded_rectangle((960 - pad, 0, 960 + pad, 55), radius=15, fill=(3, 9, 15, 225))
        draw.text((960 - (right + left) / 2, 28 - (top + bottom) / 2), text, font=font,
                  fill=(255, 255, 255), stroke_width=1, stroke_fill=(255, 255, 255))
    strip.save(path)


def add_chinese(source: Path, dest: Path, timeline: dict, zh: list[str]) -> None:
    """为本地英文硬字幕版加第二行。用稀疏图层保留每个字幕间隙及原 AAC。"""
    total = timeline['frames']
    v = video_info(source, total, sound=True)
    if (v['width'], v['height']) != SIZE or tuple(packaging.find_font(40).getname())[0].startswith('DejaVu'):
        raise ValueError('需 1080p 横屏成片及可用的中文字体')
    with tempfile.TemporaryDirectory(dir=dest.parent) as folder:
        tmp = Path(folder)
        _strip('', tmp / 'clear.png')
        events = []
        last = 0
        for i, ((a, b, _), text) in enumerate(zip(timeline['subtitles'], zh, strict=True)):
            if last < a:
                events.append((last, a, 'clear.png'))
            name = f'{i}.png'
            _strip(text, tmp / name)
            events.append((a, b, name))
            last = b
        if last < total:
            events.append((last, total, 'clear.png'))
        playlist = tmp / 'layer.ffconcat'
        playlist.write_text('ffconcat version 1.0\n' + ''.join(
            f"file '{name}'\noption framerate 24\nduration {(b - a) / FPS:.9f}\n" for a, b, name in events))
        new = tmp / 'preview.mp4'
        sp.run(['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-y', '-threads', '3', '-i', str(source),
                '-f', 'concat', '-safe', '0', '-i', str(playlist), '-filter_complex_threads', '2',
                '-filter_complex', '[1:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[c];'
                '[0:v][c]overlay=0:852:repeatlast=1,format=yuv420p[v]',
                '-map', '[v]', '-map', '0:a:0', '-c:a', 'copy', '-c:v', 'libx264', '-crf', '14', '-preset', 'fast',
                '-threads', '5', '-colorspace', 'bt709', '-color_trc', 'bt709', '-color_primaries', 'bt709',
                '-video_track_timescale', '24000', '-movflags', '+faststart', str(new)], check=True)
        video_info(new, total, sound=True)
        new.replace(dest)


def make_preview(source: Path, timeline: dict, zh: list[str], dest: Path) -> None:
    """按内容缓存字幕版；失败后重试上传不再编码。"""
    dest.parent.mkdir(exist_ok=True, parents=True)
    srt = bilingual_srt(timeline, zh)
    srt_path = dest.with_suffix('.srt')
    marker = dest.with_suffix('.sync.json')
    inputs = hashlib.sha256((digest(source) + srt).encode()).hexdigest()
    if marker.exists() and dest.exists():
        old = read(marker)
        if (old['inputs'] == inputs and digest(dest) == old['video']
                and (not srt_path.exists() or srt_path.read_text(encoding='utf-8-sig') == srt)):
            if not srt_path.exists():
                srt_path.write_text(srt)
            return
        raise FileExistsError('双语文件已有改动，另存一个版本后再同步')
    if dest.exists() or srt_path.exists() or marker.exists():
        raise FileExistsError('目标同名文件已存在，保留原文件')
    add_chinese(source, dest, timeline, zh)
    srt_path.write_text(srt)
    marker.write_text(json.dumps(dict(inputs=inputs, video=digest(dest))))


def slice_picture(source: Path, src: int, frames: int, target: Path) -> None:
    """从无字幕画面按帧拆分，避免非关键帧切点带入前一镜。"""
    sec, delta = divmod(src, FPS)
    sp.run(['ffmpeg', '-nostdin', '-y', '-v', 'error', '-xerror', '-threads', '2',
            '-ss', str(sec), '-i', str(source), '-map', '0:v:0', '-an',
            '-vf', f'trim=start_frame={delta}:end_frame={delta + frames},setpts=PTS-STARTPTS',
            '-c:v', 'libx264', '-threads', '3', '-preset', 'veryfast', '-crf', '13',
            '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(target)], check=True)
    video_info(target, frames)


def _asset_paths(timeline: dict, master: Path, root: Path) -> list[tuple[Path, Path | None]]:
    """主轨和可选演示轨须受同一目录约束。两轨均只传受控编号，不把本机路径传给服务端。"""
    def resolve(track: dict) -> Path:
        if not isinstance(track.get('file'), str) or not track['file'].strip():
            raise ValueError('分镜缺少素材路径')
        source = (master / track['file']).resolve(strict=True)
        if not source.is_relative_to(root) or source.suffix.lower() != '.mp4' or not source.is_file():
            raise ValueError('素材必须位于本次导出指定的素材目录内')
        return source

    files = []
    for cut in timeline['cut']:
        demo = cut.get('broll')
        if demo is not None and (not cut['host'] or not isinstance(demo, dict)
                                 or type(demo.get('src')) is not int or demo['src'] < 0):
            raise ValueError('附加演示须绑定出镜段并指定非负整数起帧')
        allowed = ({'demo'} if not cut['host'] else
                   flow_studio.FLOW_LAYOUTS if demo else {'auto', 'presenter'})
        if 'flowLayout' in cut and (not isinstance(cut['flowLayout'], str) or cut['flowLayout'] not in allowed):
            raise ValueError('分镜版式和出镜或演示素材不匹配')
        primary = resolve(cut)
        secondary = resolve(demo) if demo else None
        if primary == secondary:
            raise ValueError('出镜与演示不可使用同一个视频')
        files.append((primary, secondary))
    return files


def _segments(stage: Path, timeline: dict, pieces: list[list[dict]], sources: list[tuple[Path, Path | None]],
              wav: Path, labels: dict) -> list[dict]:
    segments = []
    with sf.SoundFile(str(wav)) as master:
        if master.samplerate != RATE or len(master) != SAMPLES * timeline['frames']:
            raise ValueError('母带长度和画面不符或采样率不是 48 kHz')
        for i, (cut, rows, (src, demo)) in enumerate(zip(timeline['cut'], pieces, sources, strict=True), 1):
            ident = f'shot_{i:02}'
            host, length = cut['host'], cut['length']
            narration = _checked_line(' '.join(row['en'] for row in rows), 400, f'第 {i} 段口播')
            label = labels.get(cut['key'])
            if not label:
                generated = ('出镜' if host else '演示') + f' {i:02} · ' + rows[0]['zh']
                label = generated.encode('utf-16-le')[:60].decode('utf-16-le', errors='ignore')
            label = _checked_line(label, 30, f'第 {i} 段标签')
            layout = cut.get('flowLayout', 'auto' if demo else 'presenter' if host else 'demo')
            visual = '正面出镜，保留 Flow 原声。' if host else '全屏演示。'
            if demo:
                visual = '出镜与演示双轨，保留 Flow 原声。'
            segment = dict(id=ident, label=label, narration=narration, subtitles=rows,
                           visual=visual + label, flowLayout=layout, hasBroll=bool(demo or not host),
                           durationSec=length / FPS, host=host)
            if host:
                v = video_info(src, sound=True)
                if cut['src'] != 0 or int(v['nb_frames']) < length:
                    raise ValueError('出镜片段应从原片开头使用')
                tag = timeline.get('originalHostSHA256', {}).get(cut['key'])
                if tag and tag != digest(src):
                    raise ValueError('出镜素材已改变，不能用其他视频替代')
                segment['sourceDurationSec'] = int(v['nb_frames']) / FPS
                shutil.copyfile(src, stage / f'seg_{ident}_flow_s1.mp4')
            if demo or not host:
                start = cut['broll']['src'] if demo else cut['src']
                slice_picture(demo or src, start, length, stage / f'seg_{ident}_broll.mp4')
            sf.write(str(stage / f'seg_{ident}_rec.wav'), master.read(length * SAMPLES), RATE, subtype='PCM_24')
            segments.append(segment)
    return segments


def audit_film(movie: Path, timeline: dict, sources: list[tuple[Path, Path | None]]) -> float:
    """在生成双语副本和落盘分镜前审片。自动双轨尚未确定实际版式时不预支出镜时长。"""
    cuts = timeline['cut']
    for shot, label in ((cuts[0], '开场'), (cuts[-1], '结尾')):
        if not shot['host'] or shot.get('flowLayout', 'auto' if shot.get('broll') else 'presenter') != 'presenter':
            raise ValueError(f'{label}须由本人全屏出镜')
    if not any('?' in text or '？' in text for start, _, text in timeline['subtitles']
               if start < cuts[0]['length']):
        raise ValueError('第一镜须口头点明主题并提出具体问题')
    flow_quality.check_film(movie, timeline['frames'])
    reference = flow_reference.approved_frame()
    if reference is None:
        raise ValueError('请先用 studio.flow_reference 指定已确认的本人首帧')
    flow_reference.check_start_frame(movie, reference)
    audit = flow_quality.PresenterAudit(fps=FPS, reference=reference)
    for i, (cut, (path, secondary)) in enumerate(zip(cuts, sources, strict=True)):
        if not cut['host']:
            continue
        layout = cut.get('flowLayout', 'auto' if secondary else 'presenter')
        if layout in ('presenter', 'split', 'pip') or (layout == 'auto' and not secondary):
            if cut['src'] != 0:
                raise ValueError('出镜镜头应从本人原片第一帧开始')
            audit.add(path, cut['length'], opening=i == 0)
    return audit.validate(timeline['frames'])


def prepare(root: Path, number: str, *, media_root: Path | None = None, long_form: bool = False) -> tuple[dict, Path]:
    """先备齐新工程，再原子落盘。已登记的版本重试时完全不写回工作区。"""
    if not re.fullmatch(r'[0-9]{2,4}', number):
        raise ValueError('需要两到四位的片号')
    root = root.resolve(strict=True)
    master = root / 'master'
    exports = root / 'Bilingual'
    films = list((root / 'Films').glob(number + '-*-EN.mp4'))
    if len(films) != 1:
        raise ValueError(f'{number} 需要唯一一份英文母片')
    movie = films[0]
    timeline = read(master / f'{number}-timeline.json')
    wav = master / f'{number}master.wav'
    zh = read(exports / f'{number}.zh.json')
    pieces = split_cues(timeline, zh)
    editorial = master / f'{number}-editorial.json'
    meta = read(editorial) if editorial.is_file() else {}
    # 这里只记录实际使用的旁白音色，不用导入时的默认音色推断旧片的来源。
    if 'voiceId' in meta and (not isinstance(meta['voiceId'], str)
                              or not re.fullmatch(r'[0-9a-f]{32}', meta['voiceId'])):
        raise ValueError('旁白音色须为本机音色资产 ID')
    title = meta.get('title') or movie.stem.removesuffix('-EN').replace('-', ' ')[:80]
    title = _checked_line(title, 80, '作品标题')
    topic = _checked_line(meta.get('topic') or title, 240, '讲解主题')
    sources = _asset_paths(timeline, master, (media_root or root).resolve(strict=True))
    key = hashlib.sha256(str(movie.resolve()).encode()).hexdigest()
    ident = str(uuid5(NAMESPACE_URL, 'studio/explainer/' + key))
    work = explainer.folder('local', ident)
    version = exports / movie.name.replace('-EN.mp4', '-ZH-EN.mp4')
    # 已交付版本只做原有的幂等回读，不追溯新标准。
    measured = audit_film(movie, timeline, sources) if long_form and not work.exists() else None
    make_preview(movie, timeline, zh, version)
    if measured is not None:
        flow_quality.check_film(version, timeline['frames'])
    media = {path for pair in sources for path in pair if path}
    hashes = {str(path): digest(path) for path in {wav, movie, version, *media}}
    revision = hashlib.sha256(json.dumps([meta, timeline, zh, hashes], sort_keys=True).encode()).hexdigest()
    parent = work.parent
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    marker = 'delivery.json'
    if work.exists():
        if work.is_symlink() or not (work / marker).is_file():
            raise FileExistsError('项目目录已有内容，不能覆盖')
        previous = read(work / marker)
        if (previous.get('revision'), previous.get('sourceKey'), previous.get('id')) != (revision, key, ident):
            raise FileExistsError('同源工程已存在，导出新版本须另用片名或片号')
        return previous, work
    with tempfile.TemporaryDirectory(prefix='.sync-', dir=parent) as tmp:
        stage = Path(tmp) / ident
        stage.mkdir(mode=0o700)
        segments = _segments(stage, timeline, pieces, sources, wav, meta.get('labels', {}))
        pack = stage / 'chatcut_pack'
        pack.mkdir()
        shutil.copyfile(version, pack / explainer.FLOW_PREVIEW)
        shutil.copyfile(version.with_suffix('.srt'), pack / 'subtitles.srt')
        # 首次导出的英文母版和时间轴独立留底，手工再编辑不会改写它们。
        archive = stage / 'original'
        archive.mkdir()
        shutil.copyfile(movie, archive / 'english.mp4')
        if movie.with_suffix('.srt').is_file():
            shutil.copyfile(movie.with_suffix('.srt'), archive / 'english.srt')
        shutil.copyfile(version.with_suffix('.srt'), archive / 'bilingual.srt')
        payload = dict(id=ident, sourceKey=key, revision=revision, title=title, topic=topic, segments=segments)
        if 'voiceId' in meta:
            payload['voiceId'] = meta['voiceId']
        if measured is not None:
            payload.update(longForm=True, presenterDurationSec=measured)
        (stage / marker).write_text(json.dumps(payload, ensure_ascii=False))
        stage.rename(work)
    return payload, work


def register(payload: dict, server: str) -> dict:
    url = urlparse(server)
    if (url.scheme != 'http' or url.hostname not in ('127.0.0.1', 'localhost', '::1')
            or url.username or url.password or url.path not in ('', '/') or url.query or url.fragment):
        raise ValueError('仅支持本机工作台')
    # 同步请求不经过环境代理，不转发素材路径、Cookie 或凭据。
    with httpx.Client(base_url=server, trust_env=False, timeout=90) as client:
        response = client.post('/api/explainer/sync', json=payload)
        response.raise_for_status()
        result = response.json()
        project = result['project']
        if (project['id'] != payload['id'] or project['delivery']['revision'] != payload['revision']
                or project['delivery']['sourceKey'] != payload['sourceKey']):
            raise RuntimeError('服务端返回了不同的项目版本')
        check = client.get('/api/explainer/' + payload['id'])
        check.raise_for_status()
        current = check.json()['project']
        if (current.get('delivery') != project.get('delivery') or current['segments'] != project['segments']
                or current['id'] != project['id']):
            raise RuntimeError('项目回读验证失败')
        if result['created']:
            if payload.get('voiceId') and current.get('voiceId') != payload['voiceId']:
                raise RuntimeError('回填的旁白音色与实际配音不一致')
            if payload.get('longForm') and (not current.get('longForm') or
                    current.get('presenterDurationSec') != payload['presenterDurationSec']):
                raise RuntimeError('成片验收数据回读不一致')
            if current.get('previewAsset') != explainer.FLOW_PREVIEW:
                raise RuntimeError('新建项目缺少成片')
            if len(payload['segments']) != len(current['segments']):
                raise RuntimeError('新建项目的分镜数量不一致')
            for original, saved in zip(payload['segments'], current['segments'], strict=True):
                if (any(original[k] != saved.get(k) for k in ('id', 'label', 'narration', 'subtitles'))
                        or original['durationSec'] != saved.get('recordingDurationSec')
                        or not saved.get('recordingAsset')
                        or ('flowLayout' in original and original['flowLayout'] != saved.get('flowLayout'))
                        or bool(saved.get('flowClips')) != original['host']
                        or bool(saved.get('brollAsset')) != original.get('hasBroll', not original['host'])):
                    raise RuntimeError('分镜或素材回读不一致')
                if original.get('hasBroll') and original['host']:
                    stem = f"seg_{original['id']}"
                    if (saved['brollAsset'] != stem + '_broll.mp4'
                            or saved['recordingAsset'] != stem + '_rec.wav'
                            or [clip['asset'] for clip in saved['flowClips']] != [stem + '_flow_s1.mp4']):
                        raise RuntimeError('出镜与演示双轨绑定不一致')
        return dict(id=project['id'], created=result['created'], segments=len(current['segments']),
                    revision=payload['revision'])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('numbers', nargs='+')
    parser.add_argument('--media-root', type=Path, help='显式授权的原素材根目录，默认为本次导出目录')
    parser.add_argument('--server', default='http://127.0.0.1:3000')
    parser.add_argument('--prepare-only', action='store_true', help='只准备媒体，暂不登记项目')
    parser.add_argument('--archive', action='store_true', help='仅归档旧剪辑或短片，保留原本的片长与开场')
    args = parser.parse_args()
    failed = []
    for number in dict.fromkeys(args.numbers):
        try:
            payload, _ = prepare(args.root, number, media_root=args.media_root, long_form=not args.archive)
            if args.prepare_only:
                print(number, '已准备', payload['id'], len(payload['segments']), flush=True)
                continue
            receipt = register(payload, args.server)
            (args.root / 'Bilingual' / f'{number}.receipt.json').write_text(json.dumps(receipt, indent=2))
            print(number, '已建项' if receipt['created'] else '已同步，保留原项目', receipt['id'], flush=True)
        except (httpx.HTTPError, OSError, sp.SubprocessError, ValueError, RuntimeError, KeyError, TypeError) as exc:
            # 一条缺译文或离线时继续处理其他成片，最后以非零退出码通知交付流程。
            failed.append(number)
            if isinstance(exc, httpx.HTTPStatusError):
                reason = f'工坊返回 HTTP {exc.response.status_code}'
            elif isinstance(exc, httpx.HTTPError):
                reason = '本机口播工坊暂时无法连接'
            elif isinstance(exc, FileNotFoundError):
                reason = f'缺少文件 {Path(exc.filename).name}' if exc.filename else '缺少源文件'
            else:
                reason = str(exc) if type(exc) in (ValueError, RuntimeError, FileExistsError) else type(exc).__name__
            print(number, reason, file=sys.stderr)
    if failed:
        raise SystemExit('以下片号未完成，请修复后单独重试同步：' + '、'.join(failed))


if __name__ == '__main__':
    main()
