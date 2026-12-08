#!/usr/bin/env python3
"""Apply Dopame-specific tweaks to extracted Huly model.json files.

Currently: Board (IssueKanban) defaults to showing empty status columns
(Backlog / Todo / In Progress / Done / Canceled), so drag-between-columns
works without hunting for the \"Show empty groups\" toggle.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TARGETS = [
    ROOT / 'vendor/services/transactor/model.json',
    ROOT / 'vendor/services/fulltext/model.json',
]


def patch_issue_kanban(data: list) -> int:
    changed = 0
    for tx in data:
        if tx.get('objectId') != 'tracker:viewlet:IssueKanban':
            continue
        others = (((tx.get('attributes') or {}).get('viewOptions') or {}).get('other') or [])
        for opt in others:
            if opt.get('key') == 'shouldShowAll' and opt.get('defaultValue') is not True:
                opt['defaultValue'] = True
                changed += 1
    return changed


def main() -> int:
    total = 0
    for path in TARGETS:
        if not path.is_file():
            print(f'skip missing {path}', file=sys.stderr)
            continue
        data = json.loads(path.read_text())
        n = patch_issue_kanban(data)
        if n:
            path.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')))
            print(f'patched IssueKanban shouldShowAll defaultValue=true ({n}) in {path}')
            total += n
        else:
            print(f'ok (already patched or structure missing) {path}')
    return 0 if total >= 0 else 1


if __name__ == '__main__':
    raise SystemExit(main())
