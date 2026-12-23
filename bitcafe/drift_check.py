#!/usr/bin/env python3
# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Seam check: against the upstream tag in bitcafe/BASE, every changed file is ours (a path with a
`bitcafe` folder, or .github/workflows/bitcafe*.yml) or a seam listed in bitcafe/SEAMS.md, changed by
no more lines (added + removed) than its budget there. Run from the repo root; exits 1 on drift."""

import re
import subprocess
import sys
from pathlib import Path

base = Path("bitcafe/BASE").read_text().strip()
# BASE names an upstream release: base/vX.Y.Z on the same commit as upstream's own tag vX.Y.Z.
release = re.fullmatch(r"base/(v\d+\.\d+\.\d+)", base)
if not release:
    sys.exit(f"bitcafe/BASE is {base!r}: it must be base/vX.Y.Z, an upstream release")
commit = lambda ref: subprocess.run(["git", "rev-parse", "-q", "--verify", f"{ref}^{{commit}}"],  # noqa: E731
                                    capture_output=True, text=True).stdout.strip()
if not commit(base) or commit(base) != commit(release[1]):
    sys.exit(f"{base} is not on the same commit as upstream's {release[1]} (fetch upstream's tags)")
budget, copies = {}, {}
for line in Path("bitcafe/SEAMS.md").read_text().splitlines():
    m = re.match(r"\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|", line)
    if m:
        budget[m[1]] = int(m[2])
    m = re.match(r"\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*([^|]*?)\s*(\||$)", line)
    if m:
        if not re.fullmatch(r"[0-9a-f]{40}", m[3]):
            sys.exit(f"bitcafe/SEAMS.md: copy {m[1]} pins {m[3]!r}, not a 40-hex blob id")
        copies[m[1]] = (m[2], m[3])

ours = re.compile(r"(^|/)bitcafe/|^\.github/workflows/bitcafe[^/]*\.yml$")
# BASE must be merged: a tag moved ahead without merging its release would make every upstream file look ours.
if subprocess.run(["git", "merge-base", "--is-ancestor", base, "HEAD"]).returncode != 0:
    sys.exit(f"{base} (bitcafe/BASE) is not an ancestor of HEAD: merge that release before moving BASE")
out = subprocess.run(["git", "diff", "--numstat", "--no-renames", base, "HEAD"], check=True,
                     capture_output=True, text=True).stdout
bad = []
for row in out.splitlines():
    added, removed, path = row.split("\t")
    if ours.search(path):
        continue
    if added == "-":  # git counts no lines in a binary change, so no budget can bound it
        bad.append(f"{path}: binary change to an upstream file")
        continue
    n = int(added) + int(removed)
    if path not in budget:
        bad.append(f"{path}: upstream file changed ({n} lines) but not a seam in bitcafe/SEAMS.md")
    elif n > budget[path]:
        bad.append(f"{path}: {n} lines changed, its seam budget is {budget[path]}")
for path in sorted(set(budget) - {r.split("\t")[2] for r in out.splitlines()}):
    bad.append(f"{path}: listed in bitcafe/SEAMS.md but unchanged (drop it)")
for copy, (upstream, pinned) in sorted(copies.items()):
    blob = subprocess.run(["git", "rev-parse", f"HEAD:{upstream}"], capture_output=True, text=True).stdout.strip()
    if blob != pinned:
        bad.append(f"{copy}: its upstream {upstream} is now {blob or 'gone'}, pinned {pinned}; update the copy")
print("\n".join(bad) or f"ok: {len(budget)} seams within budget, {len(copies)} copies current against {base}")
sys.exit(1 if bad else 0)
