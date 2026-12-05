import argparse
from pathlib import Path

from studio.config import load_config
from studio.tts import BUILTIN_VOICE_IDS, Voice

p = argparse.ArgumentParser(description="本地配音（Qwen3-TTS：内置音色 / 声音克隆 / 捏音色）")
p.add_argument("text", help="要读的台词")
p.add_argument("-v", "--voice", default=None, help=f"内置音色：{' / '.join(BUILTIN_VOICE_IDS)}")
p.add_argument("-i", "--instruct", default=None, help="语气指令（内置音色）或音色描述（--design 模式）")
p.add_argument("-l", "--lang", default=None, help="语种，默认读 config.toml（如 chinese / english）")
p.add_argument("--ref-audio", default=None, help="参考音频路径（启用 Base 克隆模式）")
p.add_argument("--ref-text", default=None, help="参考音频对应的文本（克隆模式必填）")
p.add_argument("--design", action="store_true", help="使用 VoiceDesign 根据 --instruct 捏新音色")
p.add_argument("-o", "--out", default="tts_output", help="输出文件名（不含扩展名或带 .wav）")
a = p.parse_args()

cfg = load_config()["tts"]
out_path = Path(a.out if a.out.endswith(".wav") else f"{a.out}.wav")
synth = Voice(cfg)
if a.design:
    synth.design(a.text, out_path, instruct=a.instruct or "", lang_code=a.lang)
else:
    synth.say(
        a.text,
        out_path,
        voice=a.voice,
        instruct=a.instruct,
        lang_code=a.lang,
        ref_audio=a.ref_audio,
        ref_text=a.ref_text,
    )
print(f"✅ 已生成：{out_path}")
