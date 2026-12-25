"""创建两库快照，或恢复到全新的 HOME 目录。调用方持有 reconciler 锁。"""
import argparse
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
from datetime import datetime, timezone
from contextlib import closing

os.umask(0o077)
parser = argparse.ArgumentParser()
parser.add_argument('action', choices=['backup', 'restore'])
parser.add_argument('paths', nargs='*', type=Path)
args = parser.parse_args()
home = Path.home()
names = ['journal.db', 'graft.db']
locations = [Path('.heimdall/journal.db'), Path('.graft/graft.db')]
if args.action == 'backup':
    if args.paths:
        parser.error('backup 无位置参数')
    parent = home / '.heimdall/backups'
    parent.mkdir(parents=True, exist_ok=True)
    target = parent / datetime.now(timezone.utc).strftime('snapshot-%Y%m%dT%H%M%S%fZ')
    sources = [home / locations[0], Path(os.getenv('GRAFT_DB') or home / locations[1])]
    outputs = names
else:
    if len(args.paths) != 2:
        parser.error('restore 快照目录 全新目录')
    source, target = args.paths
    parent = target.parent
    sources = [source / name for name in names]
    outputs = locations
if target.exists() or target.is_symlink():
    parser.error('目标已存在')
stage = Path(tempfile.mkdtemp(prefix='.heimdall-stage-', dir=parent))
try:
    for source, output, required in zip(sources, outputs, [('paths', 'queue', 'owned_nodes'), ('nodes', 'fts')]):
        dest = stage / output
        dest.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(source.resolve().as_uri() + '?mode=ro', uri=True)) as src, closing(sqlite3.connect(dest)) as dst:
            src.backup(dst)
            for table in required:
                if not dst.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                    raise ValueError(f'缺少 {table}')
            if dst.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                raise ValueError(f'校验失败 {source}')
    # mkdir is exclusive even if another restore has completed concurrently.
    target.mkdir()
    try:
        stage.replace(target)
    except BaseException:
        target.rmdir()
        raise
    print(target.resolve())
finally:
    if stage.exists():
        shutil.rmtree(stage)
