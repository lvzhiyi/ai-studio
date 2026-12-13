"""Pure MLX MuseTalk 1.5 inference core for Apple Silicon."""

from .pipeline import (
    MuseTalkPipeline,
    default_repo_id,
    get_pipeline,
    is_model_cached,
    resolve_model_dir,
)

__all__ = [
    "MuseTalkPipeline",
    "default_repo_id",
    "get_pipeline",
    "is_model_cached",
    "resolve_model_dir",
]
