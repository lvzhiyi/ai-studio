"""Only publish a reusable artifact after its writer finishes successfully."""
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4


@contextmanager
def artifact_path(target: Path):
    temp = target.with_name(f".{target.stem}-{uuid4().hex}{target.suffix}")
    try:
        yield temp
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)
