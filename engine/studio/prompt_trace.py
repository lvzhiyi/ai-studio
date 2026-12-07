"""Per-job model input snapshots. Never store transport headers or binary inputs."""
import json
import os
from pathlib import Path

from .config import ROOT

DIRECTORY = ROOT / 'tmp' / 'job-prompts'


def record(stage, model, text):
    job = os.environ.get('STUDIO_PROMPT_JOB')
    if not job or not text:
        return
    append(job, stage, model, text)


def append(job, stage, model, text):
    DIRECTORY.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (DIRECTORY / f'{job}.jsonl').open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(dict(stage=stage, model=model, text=text), ensure_ascii=False) + '\n')


def entries(job):
    file = DIRECTORY / f'{job}.jsonl'
    if not file.is_file():
        return []
    with file.open(encoding='utf-8') as stream:
        return [json.loads(line) for line in stream if line.endswith('\n')]
