"""Integration checks use a local database, never real platform APIs."""
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

PLATFORM = 'youtube'
ROOT = Path(__file__).resolve().parents[1]


SNAPSHOT = '{"generated_at": "2026-12-01T04:00:00Z", "top_games": []}'


@pytest.fixture
def database(monkeypatch):
    """The frontend source in a database with Git projection off, as in production."""
    from radar_core.storage import data_home, documents, primary, primary_store
    from radar_core.storage.sql import SqliteClient
    from scripts.publish_youtube import FRONTEND
    db = SqliteClient()
    documents.initialize(db)
    primary_store.bootstrap_primary(db, FRONTEND + '@main', {
        'data/catalog.json': b'{"version": 1}\n',
        data_home.FLAG: data_home.document(site='database', git_projection=False)}, 'a' * 40)
    monkeypatch.setattr(primary, 'client', lambda: db)
    yield db
    db.close()


def test_publish_retry_preserves_concurrent_frontend_changes(tmp_path, database, monkeypatch):
    from radar_core.storage import primary_store
    from scripts.publish_youtube import FRONTEND, run_publication
    snapshot = tmp_path/f'{PLATFORM}_live.json'
    snapshot.write_text(SNAPSHOT)
    original, raced = primary_store.publish_patch, []
    def race(client, source, **options):
        if not raced:
            raced.append(True)
            original(client, source, base_generation=options['base_generation'], operation_id='concurrent',
                     changed={'data/catalog.json': b'{"version": 2}\n', 'data/other-live.json': b'{"keep": true}\n'},
                     projection_required=False)
        return original(client, source, **options)
    monkeypatch.setattr(primary_store, 'publish_patch', race)
    monkeypatch.setattr(subprocess, 'run', lambda *args, **kwargs: pytest.fail('no Git'))
    receipt = run_publication(snapshot, {'RUNNER_TEMP': str(tmp_path)})
    head, files = primary_store.read_files(database, FRONTEND + '@main')
    assert receipt.attempts == 2 and receipt.published_revision == head['manifest_digest']
    assert json.loads(files['data/catalog.json']) == {'version': 2}
    assert json.loads(files['data/other-live.json']) == {'keep': True}
    assert json.loads(files[f'data/{PLATFORM}_live.json'])['top_games'] == []
    assert json.loads((tmp_path/'youtube_publication.json').read_text())['attempts'] == 2


def test_missing_database_credentials_publish_nothing(tmp_path):
    snapshot = tmp_path/'snapshot.json'
    snapshot.write_text(SNAPSHOT)
    env = {k: v for k, v in os.environ.items() if not k.startswith('TURSO_')}
    result = subprocess.run(['bash', str(ROOT/'scripts/publish_frontend.sh'), str(snapshot)],
                            env=env, capture_output=True, text=True, timeout=30)
    assert result.returncode != 0
    assert 'YouTube publication failed' in result.stderr
    assert not (tmp_path/'youtube_publication.json').exists()


def test_cli_rejects_missing_platform_credentials_before_collection(monkeypatch):
    import importlib
    module = importlib.import_module(f'scripts.update_{PLATFORM}')
    for key in ('YOUTUBE_API_KEY','TWITCH_CLIENT_ID','TWITCH_CLIENT_SECRET','STEAM_API_KEY'):
        monkeypatch.delenv(key,raising=False)
    monkeypatch.setattr(sys,'argv',['collector'])
    monkeypatch.setattr(module,f'collect_{PLATFORM}',lambda **kwargs: pytest.fail('Must not call API'))
    with pytest.raises(SystemExit,match='required'):
        module.main()
