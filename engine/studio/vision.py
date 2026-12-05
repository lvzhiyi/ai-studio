"""画面质检：看图模型对照分镜描述打分、挑毛病，本地优先，可选云端兜底。"""
from __future__ import annotations

from pathlib import Path

from . import llm

SYSTEM = """You are a strict quality reviewer for AI-generated film stills used in a short drama.
Compare the image with the shot description and report honestly.

match_score (1-5): how well the image matches the description
  5 = everything described is present and correct
  3 = main subject and setting are right, some details missing or wrong
  1 = wrong subject, wrong setting, or unusable
defects: concrete visible problems, each a short phrase, e.g. "extra fingers on left hand",
  "arm bent unnaturally", "duplicated person", "garbled text", "face distorted", "wrong clothing color".
  Empty list if none. Do not list style preferences as defects.
summary: one sentence in Chinese describing what the image actually shows.
extreme_expression: true if the main character's face shows an extreme expression that strongly distorts the face
  (e.g. eyes squeezed shut while laughing, mouth wide open screaming, face scrunched up crying hard); otherwise false."""

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "match_score": {"type": "integer", "minimum": 1, "maximum": 5},
        "defects": {"type": "array", "items": {"type": "string"}},
        "summary": {"type": "string"},
        "extreme_expression": {"type": "boolean"},
    },
    "required": ["match_score", "defects", "summary", "extreme_expression"],
}


def review(image: Path, description: str, cfg: dict, model: str | None = None,
           ref_images: list[tuple[str, Path]] | None = None) -> dict:
    content: list = []
    if ref_images:
        content.append({
            "type": "text",
            "text": (
                "Reference sheet(s) for recurring non-human subject(s). Verify that the candidate shot matches "
                "the reference subject's species, fur/color markings, shape, and signature accessories; "
                "report any clear mismatch in defects and lower match_score:"
            ),
        })
        for label, ref_path in ref_images:
            content.append({"type": "text", "text": f"Reference [{label}]:"})
            content.append(llm.image_part(ref_path))
        content.append({"type": "text", "text": f"Candidate shot to evaluate:\n{description}"})
    else:
        content.append({"type": "text", "text": f"Shot description:\n{description}"})
    content.append(llm.image_part(image))
    messages = [
        {"role": "system", "content": SYSTEM},
        {"role": "user", "content": content},
    ]
    result = llm.chat(cfg, messages, SCHEMA, model=model, temperature=0.0, timeout=300)
    result["match_score"] = int(result.get("match_score", 0))
    result["defects"] = [d for d in result.get("defects", []) if d]
    result["extreme_expression"] = bool(result.get("extreme_expression", False))
    return result
