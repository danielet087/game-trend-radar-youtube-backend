"""This public repository must not store or show collected YouTube data."""
import importlib
from pathlib import Path
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_cli_rejects_a_missing_key_before_collection(monkeypatch):
    module = importlib.import_module('scripts.update_youtube')
    monkeypatch.delenv('YOUTUBE_API_KEY', raising=False)
    monkeypatch.setattr(sys, 'argv', ['collector'])
    monkeypatch.setattr(module, 'collect_youtube', lambda **kwargs: pytest.fail('Must not call API'))
    with pytest.raises(SystemExit, match='required'):
        module.main()


def test_no_workflow_can_write_to_the_shared_database_or_attach_collected_data():
    # YouTube data may be kept for 30 days at most. The shared database is copied
    # into backups that are kept, and attachments here are public.
    for path in (ROOT / '.github/workflows').glob('*.yml'):
        text = path.read_text(encoding='utf-8')
        for forbidden in ('TURSO_', 'YOUTUBE_API_KEY', 'upload-artifact'):
            assert forbidden not in text, f'{path.name}: {forbidden}'
