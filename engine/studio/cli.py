"""命令行入口：uv run studio <命令>

  studio check                         检查环境（ComfyUI / LM Studio / ffmpeg / 配音模型）
  studio image "画面描述"               只出一张图，快速试提示词
  studio plan 剧本.txt                  本地优先拆分镜，可选云端兜底 → storyboards/
  studio import 镜头本导出.json          导入镜头本（jingtouben）的分镜和角色卡 → storyboards/
  pbpaste | studio import -            从剪贴板导入（镜头本 Web 版「导出 JSON」会复制全文）
  studio run storyboards/xxx.json      跑完整流水线 → output/（出图带 AI 质检）
  studio i2v storyboards/xxx.json      图生视频：每个镜头的图 → 几秒动态镜头（LTX-2.3，本地 MLX）
  studio cast storyboards/xxx.json     只生成角色定妆照（质检用的"标准脸"）
  studio runs                          查看运行历史：每次的耗时、通过率，和上一次对比
  studio web                           打开网页控制台（http://127.0.0.1:8780）：编辑分镜、跑任务、看结果
  studio qa storyboards/xxx.json       只质检已有的图，不重画，出报告
  studio label storyboards/xxx.json    人工标注"像不像同一个人"（校准用的正确答案）
  studio calibrate storyboards/xxx.json  用人工标注 + 对照组校准人脸相似度阈值
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from .config import ROOT, load_config


def cmd_check(cfg: dict, _args) -> int:
    from .checks import run

    icon = {"ok": "✅", "warn": "⚪", "fail": "❌"}
    items = run(cfg)
    for it in items:
        print(f"{icon[it['status']]} {it['name']}：{it['detail']}")
    return 1 if any(it["status"] == "fail" for it in items) else 0


def cmd_image(cfg: dict, args) -> int:
    import os
    from .comfy import make_editor, make_image
    from .lab import next_quick_path

    out = next_quick_path("png")
    t0 = time.time()
    if args.with_reference:
        ref = os.environ.get('STUDIO_QUICK_REFERENCE')
        if not ref or not Path(ref).is_file():
            raise ValueError('参考图不存在，请重新选择图片')
        editor = make_editor(cfg['comfy'])
        if editor is None:
            raise ValueError('图片模型未启用参考图工作流')
        editor.generate(args.prompt, out, seed=args.seed, ref_image=Path(ref))
    else:
        make_image(cfg['comfy']).generate(args.prompt, out, seed=args.seed)
    print(f"✅ {out}（用时 {time.time() - t0:.0f}s）")
    return 0


def cmd_video(cfg: dict, args) -> int:
    from . import lab

    if args.lab_spec:
        try:
            lab.run_video_from_spec(cfg, args.lab_spec)
        finally:
            lab.cleanup_spec(args.lab_spec)
        return 0
    if not args.prompt or not args.prompt.strip():
        raise ValueError("请提供视频描述 prompt")
    img = Path(args.image).expanduser() if args.image else None
    if img is not None and not img.is_file():
        raise FileNotFoundError(f"找不到输入图片：{img}")
    lab.run_video(
        cfg,
        prompt=args.prompt.strip(),
        image=img,
        duration=float(args.duration),
        seed=args.seed,
        character_reference=bool(args.character_reference),
    )
    return 0


def cmd_tts(cfg: dict, args) -> int:
    from . import lab

    if args.lab_spec:
        try:
            lab.run_tts_from_spec(cfg, args.lab_spec)
        finally:
            lab.cleanup_spec(args.lab_spec)
        return 0
    if not args.text or not args.text.strip():
        raise ValueError("请提供配音台词 text")
    lab.run_tts(
        cfg,
        text=args.text.strip(),
        mode="design" if args.design else "builtin",
        voice=args.voice,
        instruct=args.instruct or "",
        lang_code=args.lang,
        design_prompt=args.design or "",
    )
    return 0


def cmd_qa_check(cfg: dict, args) -> int:
    from . import lab

    if args.lab_spec:
        try:
            lab.run_qa_check_from_spec(cfg, args.lab_spec)
        finally:
            lab.cleanup_spec(args.lab_spec)
        return 0
    if not args.candidate:
        raise ValueError("请提供待测图片路径")
    candidate = Path(args.candidate).expanduser()
    if not candidate.is_file():
        raise FileNotFoundError(f"找不到待测图片：{candidate}")
    ref_img = Path(args.ref).expanduser() if args.ref else None
    if ref_img is not None and not ref_img.is_file():
        raise FileNotFoundError(f"找不到基准图片：{ref_img}")
    lab.run_qa_check(
        cfg,
        candidate=candidate,
        ref_type="image" if ref_img else "none",
        ref_image=ref_img,
        with_vision=bool(args.with_vision),
        description=args.description or "",
    )
    return 0


def cmd_plan(cfg: dict, args) -> int:
    from .plan import plan

    script = Path(args.script).read_text(encoding="utf-8")
    mode_name = {"local": "仅本地", "cloud": "仅云端", "auto": "本地优先，云端兜底"}[cfg["lmstudio"].get("routing_mode", "auto")]
    print(f"正在拆分镜（{mode_name}）...")
    sb = plan(script, cfg["lmstudio"], max_shots=args.max_shots)
    out = ROOT / "storyboards" / f"{Path(args.script).stem}.json"
    out.write_text(json.dumps(sb, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"✅ 分镜表：{out}（{len(sb.get('shots', []))} 个镜头）")
    print("   先打开检查、修改，再运行：uv run studio run " + str(out.relative_to(ROOT)))
    print("   提示：出图前记得在 LM Studio 里卸载模型，把内存让给 ComfyUI")
    return 0


def cmd_import(cfg: dict, args) -> int:
    from . import storyboard as sbmod
    from .jingtouben import import_storyboard
    from .web.projects import safe_name

    text = sys.stdin.read() if args.file == "-" else Path(args.file).read_text(encoding="utf-8")
    data = json.loads(text)
    print("正在把镜头本分镜改写成英文提示词...")
    sb, warnings = import_storyboard(data, cfg["lmstudio"])
    out = ROOT / "storyboards" / safe_name(args.name or sb["title"])
    if out.exists() and not args.force:
        raise FileExistsError(f"{out.relative_to(ROOT)} 已存在，换个 --name 或加 --force 覆盖")
    tmp = out.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(sb, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        sbmod.load(tmp)  # 用流水线自己的校验再检查一遍，通过了才落到正式文件名
    except Exception:
        tmp.unlink()
        raise
    tmp.replace(out)
    print(f"✅ 分镜表：{out}（{len(sb['shots'])} 个镜头，{len(sb['characters'])} 个角色）")
    for w in warnings:
        print(f"   ⚠️ {w}")
    print("   先打开检查、修改，再运行：uv run studio run " + str(out.relative_to(ROOT)))
    return 0


def _load_sb(path: str):
    from . import storyboard as sbmod
    from .pipeline import project_dir

    sb_path = Path(path)
    sb = sbmod.load(sb_path)
    out = project_dir(sb, sb_path)
    out.mkdir(parents=True, exist_ok=True)
    return sb, out


def cmd_cast(cfg: dict, args) -> int:
    from .comfy import make_image, make_editor
    from .face import FaceMatcher
    from .qa import cast_angles, ensure_cast

    sb, out = _load_sb(args.storyboard)
    if not sb["characters"]:
        print("分镜表里没有定义 characters，不需要定妆照")
        return 0
    comfy = make_image(cfg["comfy"])
    comfy.ping()
    faces = FaceMatcher()
    front = ensure_cast(sb, out, comfy, faces, force=args.force)
    editor = make_editor(cfg["comfy"]) if cfg.get("qa", {}).get("cast_angles", True) else None
    refs = cast_angles(sb, out, front, editor, force=args.force, faces=faces,
                       threshold=float(cfg.get("qa", {}).get("angle_threshold", 0.35)))
    for cid, items in refs.items():
        for label, p in items:
            print(f"✅ {cid} {label}：{p}")
    print("满意就保留；不满意加 --force 重画，或在分镜表里给角色指定 ref（自己挑的图）")
    return 0


def cmd_qa(cfg: dict, args) -> int:
    from .comfy import make_image, ComfyError
    from .qa import inspect_existing

    sb, out = _load_sb(args.storyboard)
    if args.no_vision:
        cfg.setdefault("qa", {})["vision"] = False
    comfy = make_image(cfg["comfy"])
    try:
        comfy.ping()
    except ComfyError:
        comfy = None  # 定妆照都已存在时不需要 ComfyUI
    inspect_existing(sb, out, cfg, comfy)
    return 0


def cmd_label(cfg: dict, args) -> int:
    from .label import serve

    sb, out = _load_sb(args.storyboard)
    serve(sb, out, port=args.port)
    return 0


def cmd_calibrate(cfg: dict, args) -> int:
    from .calibrate import run as calibrate
    from .comfy import make_image, ComfyError

    sb, out = _load_sb(args.storyboard)
    comfy = make_image(cfg["comfy"])
    try:
        comfy.ping()
    except ComfyError:
        comfy = None  # 对照组都生成过了就不需要 ComfyUI
    r = calibrate(sb, out, cfg, comfy, people=args.people)
    s, d = r["same"], r["diff"]
    print()
    print(f"同一个人：{s['n']} 对，相似度 {s['min']:.2f} ~ {s['max']:.2f}（中位 {s['median']:.2f}）")
    print(f"不同的人：{d['n']} 对，相似度 {d['min']:.2f} ~ {d['max']:.2f}（中位 {d['median']:.2f}）")
    print(f"结论：{r['verdict']}")
    cur = cfg.get("qa", {}).get("face_threshold", 0.40)
    if r["separable"]:
        print(f"建议阈值：{r['suggested']}（当前 config.toml 里是 {cur}）")
    else:
        print(f"建议阈值：不可靠（两组重叠太多），先别改 config.toml（当前 {cur}）")
    for c in r["compare"]:
        agree = f"   和你的判断一致 {c['agreement']:>4.0%}" if "agreement" in c else ""
        print(f"  阈值 {c['threshold']:<6} 误拒 {c['false_reject_rate']:>4.0%}   误收 {c['false_accept_rate']:>4.0%}{agree}")
    return 0


def cmd_runs(cfg: dict, args) -> int:
    from .metrics import read_history

    rows = read_history(args.project)[-args.n:]
    if not rows:
        print("还没有运行记录（每次 studio run 会自动记录到 output/runs.csv）")
        return 0
    f = lambda v: "-" if v in ("", None) else (f"{float(v) / 60:.1f}m" if float(v) >= 90 else f"{float(v):.0f}s")  # noqa: E731
    print(f"{'时间':<17} {'项目':<10} {'git':<12} {'状态':<4} {'文生图':<10} {'总耗时':>6} {'出图':>6} {'配音':>6} {'每张图':>6} {'一次通过':>6}")
    for r in rows:
        print(f"{r['time'][5:16]:<17} {r['project'][:10]:<10} {r['git'][:12]:<12} {'✅' if r['status'] == 'ok' else '❌':<4} "
              f"{r['t2i'][:10]:<10} {f(r['total_sec']):>6} {f(r['images_sec']):>6} {f(r['audio_sec']):>6} "
              f"{f(r['avg_image_sec']):>6} {r['first_pass']:>6}")
    print("\n每次运行的详细报告：output/<项目>/runs/<时间>/report.md")
    return 0


def cmd_run(cfg: dict, args) -> int:
    from .pipeline import run

    if args.i2v:
        cfg.setdefault("i2v", {})["enabled"] = True
    run(Path(args.storyboard), cfg, only=args.only, force=args.force,
        command="studio " + " ".join(sys.argv[1:]), vlog_shot=args.vlog_shot, vlog_export=args.vlog_export,
        vlog_variant=args.vlog_variant)
    return 0


def cmd_i2v(cfg: dict, args) -> int:
    """只跑图生视频（图和配音要先有），然后重新拼预览视频。"""
    from .pipeline import run

    shots = {x.strip() for x in args.shots.split(",")} if args.shots else None
    if args.seed is not None:
        cfg.setdefault("i2v", {})["seed"] = args.seed
    command = "studio " + " ".join(sys.argv[1:])
    run(Path(args.storyboard), cfg, only="i2v", force=args.force, command=command, shots=shots)
    run(Path(args.storyboard), cfg, only="video", command=command + " (video)")
    return 0


def cmd_web(cfg: dict, args) -> int:
    from .web.app import serve

    serve(host=args.host, port=args.port, open_browser=not args.no_browser)
    return 0


def cmd_character(cfg: dict, args) -> int:
    from .web.characters import generate

    generate(cfg, args.scope, args.id, args.action, args.view)
    return 0


def cmd_voice_sample(cfg: dict, args) -> int:
    from .web.assets import generate_sample

    generate_sample(cfg, args.scope, args.id)
    return 0


def cmd_voice_design(cfg: dict, args) -> int:
    from .web.assets import generate_design

    generate_design(cfg, args.scope, args.id)
    return 0


def cmd_scene_image(cfg: dict, args) -> int:
    from .web.assets import generate_scene_image

    generate_scene_image(cfg, args.scope, args.id)
    return 0


def cmd_opening(cfg, args):
    from .web.opening import generate
    generate(cfg, args.file)
    return 0


def cmd_dance_frame(cfg: dict, args) -> int:
    from .dance_clone import generate_dance_frame

    generate_dance_frame(cfg, args.scope, args.id, args.track)
    return 0


def cmd_dance_motion(cfg: dict, args) -> int:
    from .dance_clone import run_motion_control

    run_motion_control(cfg, args.scope, args.id, args.track)
    return 0


def cmd_dance_compose(cfg: dict, args) -> int:
    from .dance_clone import compose_dance_video

    compose_dance_video(cfg, args.scope, args.id)
    return 0


def cmd_dance_pool_import(_cfg: dict, args) -> int:
    from .dance_pool import run_url_import_batch

    run_url_import_batch(args.scope, args.batch_id)
    return 0


def cmd_transcode_spec(_cfg: dict, args) -> int:
    from . import packaging

    spec_path = packaging.resolve_output_rel(args.spec_rel, allow_prefixes=("_publish/",))
    if not spec_path.is_file():
        raise FileNotFoundError("找不到规格转码参数文件")
    payload = json.loads(spec_path.read_text(encoding="utf-8"))
    src = packaging.resolve_output_rel(payload["sourceRelPath"])
    out = packaging.resolve_output_rel(payload["outputRelPath"], allow_prefixes=("_publish/",))
    print(f"[{time.strftime('%H:%M:%S')}] 规格转码：开始转换 {payload['outputRelPath']}", flush=True)
    result = packaging.transcode_video_spec(src, out, payload.get("spec") or {})
    print(f"[{time.strftime('%H:%M:%S')}] 规格转码：完成 {result.get('width')}×{result.get('height')} @ {result.get('fps')}fps", flush=True)
    return 0


def cmd_explainer_compose(cfg: dict, args) -> int:
    from . import explainer

    explainer.compose(cfg, args.scope, args.id)
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="studio", description="本地 AI 短剧生产线")
    p.add_argument("--llm-mode", choices=["local", "cloud", "auto"], help="拆分镜/看图：仅本地、仅云端或自动兜底")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("check", help="检查环境")

    s = sub.add_parser("image", help="出一张图")
    s.add_argument("prompt")
    s.add_argument("--seed", type=int)
    s.add_argument('--with-reference', action='store_true', help=argparse.SUPPRESS)

    s = sub.add_parser("video", help="试一段视频（文生 / 图生 / 角色参考）")
    s.add_argument("prompt", nargs="?")
    s.add_argument("--image", help="可选首帧图或人物参考图")
    s.add_argument("--duration", type=float, default=5.0)
    s.add_argument("--seed", type=int)
    s.add_argument("--character-reference", action="store_true")
    s.add_argument("--lab-spec", help=argparse.SUPPRESS)

    s = sub.add_parser("tts", help="试一段配音")
    s.add_argument("text", nargs="?")
    s.add_argument("--voice", default="Vivian")
    s.add_argument("--instruct", default="")
    s.add_argument("--design", help="用文本捏音色的描述")
    s.add_argument("--lang", default="chinese", choices=["chinese", "english", "japanese", "korean"])
    s.add_argument("--lab-spec", help=argparse.SUPPRESS)

    s = sub.add_parser("qa-check", help="单图人脸与看图质检诊断")
    s.add_argument("candidate", nargs="?")
    s.add_argument("--ref", help="可选基准图路径")
    s.add_argument("--with-vision", action="store_true", help="同时跑看图模型打分与瑕疵诊断")
    s.add_argument("--description", default="", help="可选画面描述")
    s.add_argument("--lab-spec", help=argparse.SUPPRESS)

    s = sub.add_parser("plan", help="剧本 → 分镜表（本地优先，可选云端兜底）")
    s.add_argument("script", help="剧本文本文件")
    s.add_argument("--max-shots", type=int, default=12)

    s = sub.add_parser("import", help="镜头本导出的 JSON → 分镜表")
    s.add_argument("file", help="镜头本导出的 JSON 文件；- 表示从标准输入读（如 pbpaste | studio import -）")
    s.add_argument("--name", help="分镜表文件名（默认用项目标题）")
    s.add_argument("--force", action="store_true", help="同名分镜表已存在时覆盖")

    s = sub.add_parser("run", help="分镜表 → 图片/配音/字幕/预览视频")
    s.add_argument("storyboard")
    s.add_argument("--only", choices=["images", "audio", "i2v", "subtitle", "video"], help="只跑某一步")
    s.add_argument("--i2v", action="store_true", help="加上图生视频（默认关，较慢）")
    s.add_argument("--force", action="store_true", help="已有文件也重新生成")
    s.add_argument("--no-qa", action="store_true", help="关闭 AI 质检（只画一次）")
    s.add_argument("--no-edit", action="store_true", help="不用参考图编辑，全部文生图（做对比实验用）")
    vlog = s.add_mutually_exclusive_group()
    vlog.add_argument('--vlog-shot', type=int, help='只生成一个 Vlog 节拍')
    vlog.add_argument('--vlog-export', action='store_true', help='把已完成的 Vlog 片段合成竖屏视频')
    vlog.add_argument('--vlog-variant', choices=['zh', 'en'], help='复用已有片段派生指定语种 Vlog 版本')

    s = sub.add_parser("i2v", help="图生视频：镜头图 → 动态镜头，并重拼预览视频")
    s.add_argument("storyboard")
    s.add_argument("--shots", help="只做某几个镜头，如 2,4 或 02,04")
    s.add_argument("--force", action="store_true", help="已有片段也重新生成")
    s.add_argument("--seed", type=int, help="换一个随机种子（同样的图和描述，换种子才会生成不同的动作）")

    s = sub.add_parser("web", help="网页控制台")
    s.add_argument("--port", type=int, default=8780)
    s.add_argument("--host", default="127.0.0.1", help="只给本机用；局域网访问改成 0.0.0.0")
    s.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")

    from .web.characters import PORTRAIT_VIEWS

    s = sub.add_parser('character', help='生成角色库定妆照或旁白')
    s.add_argument('scope')
    s.add_argument('id')
    s.add_argument('action', choices=['portrait', 'portrait-reference', 'sample'])
    s.add_argument('--view', choices=[*PORTRAIT_VIEWS, 'missing'], default='half')

    s = sub.add_parser('voice-sample', help='生成资产库音色试听')
    s.add_argument('scope')
    s.add_argument('id')

    s = sub.add_parser('voice-design', help='根据音色描述生成资产库参考干声')
    s.add_argument('scope')
    s.add_argument('id')

    s = sub.add_parser('scene-image', help='根据描述生成资产库场景图')
    s.add_argument('scope')
    s.add_argument('id')

    sub.add_parser('vlog-opening', help='生成故事首帧').add_argument('file')

    s = sub.add_parser('dance-frame', help='生成动作复刻首帧')
    s.add_argument('scope')
    s.add_argument('id')
    s.add_argument('track', nargs='?', choices=['a'], default='a')

    s = sub.add_parser('dance-motion', help='执行远端动作驱动生成')
    s.add_argument('scope')
    s.add_argument('id')
    s.add_argument('track', nargs='?', choices=['a'], default='a')

    s = sub.add_parser('dance-compose', help='合成单轨舞蹈视频')
    s.add_argument('scope')
    s.add_argument('id')

    s = sub.add_parser('dance-pool-import', help='批量拉取并筛选参考视频')
    s.add_argument('scope')
    s.add_argument('batch_id')

    s = sub.add_parser('transcode-spec', help='按技术规格转码输出视频')
    s.add_argument('spec_rel')

    s = sub.add_parser('explainer-compose', help='合成 AI 口播成片与封面')
    s.add_argument('scope')
    s.add_argument('id')

    s = sub.add_parser("runs", help="查看运行历史（耗时、通过率）")
    s.add_argument("--project", help="只看某个项目（分镜表里的 title）")
    s.add_argument("-n", type=int, default=15, help="显示最近几次")

    s = sub.add_parser("cast", help="生成角色定妆照")
    s.add_argument("storyboard")
    s.add_argument("--force", action="store_true", help="重画定妆照")

    s = sub.add_parser("qa", help="质检已有的图（不重画）")
    s.add_argument("storyboard")
    s.add_argument("--no-vision", action="store_true", help="只做人脸比对，不用看图模型")

    s = sub.add_parser("label", help="人工标注：两张图像不像同一个人")
    s.add_argument("storyboard")
    s.add_argument("--port", type=int, default=8765)

    s = sub.add_parser("calibrate", help="校准人脸相似度阈值")
    s.add_argument("storyboard")
    s.add_argument("--people", type=int, default=6, help="对照组人数（每人约 4 分钟）")

    args = p.parse_args(argv)
    cfg = load_config()
    if args.llm_mode:
        cfg["lmstudio"]["routing_mode"] = args.llm_mode
        cfg["lmstudio"].setdefault("cloud", {})["enabled"] = args.llm_mode != "local"
    if getattr(args, "no_qa", False):
        cfg.setdefault("qa", {})["enabled"] = False
    if getattr(args, "no_edit", False):
        cfg["comfy"]["disable_edit"] = True
    if args.cmd in {"plan", "import", "run", "qa", "calibrate", "i2v", "video"} or (args.cmd == "qa-check" and getattr(args, "with_vision", False)):
        mode = cfg["lmstudio"].get("routing_mode", "auto")
        label = {"local": "仅本地", "cloud": "仅云端", "auto": "本地优先、云端兜底"}.get(mode, "未知模式")
        from .remote_media import describe, enabled
        if enabled('text'):
            label = f"模型管理 · {describe('text') or '已选远端文字模型'}"
        image_engine = f"远端 · {describe('image') or 'GPT Image'}" if enabled('image') else 'ComfyUI'
        video_engine = (
            f"远端 · {describe('video') or '已选远端视频模型'}"
            if enabled('video')
            else f"本地 · {cfg.get('i2v', {}).get('model', 'LTX')}"
        )
        print(f"[{time.strftime('%H:%M:%S')}] 模型路由：{label}（用于引擎拆分镜和看图质检；出图由 {image_engine} 执行；图生视频由 {video_engine} 执行）", flush=True)
    handler = {"check": cmd_check, "image": cmd_image, "video": cmd_video, "tts": cmd_tts, "qa-check": cmd_qa_check,
               "plan": cmd_plan, "import": cmd_import, "run": cmd_run,
               "cast": cmd_cast, "qa": cmd_qa, "calibrate": cmd_calibrate, "label": cmd_label, "runs": cmd_runs,
               "i2v": cmd_i2v, "web": cmd_web, 'character': cmd_character,
               'voice-sample': cmd_voice_sample, 'voice-design': cmd_voice_design, 'scene-image': cmd_scene_image,
               'vlog-opening': cmd_opening, 'dance-frame': cmd_dance_frame,
               'dance-motion': cmd_dance_motion, 'dance-compose': cmd_dance_compose,
               'dance-pool-import': cmd_dance_pool_import,
               'transcode-spec': cmd_transcode_spec,
               'explainer-compose': cmd_explainer_compose}[args.cmd]
    try:
        return handler(cfg, args)
    except KeyboardInterrupt:
        print("\n已中断。已生成的文件会保留，下次运行自动跳过。")
        return 130
    except Exception as e:  # 给出可读的错误，而不是一大段堆栈
        print(f"\n❌ {type(e).__name__}: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
