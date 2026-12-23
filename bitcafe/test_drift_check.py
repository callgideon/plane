#!/usr/bin/env python3
# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""drift_check.py against throwaway repos: each case changes an upstream tree and expects pass or fail."""

import subprocess
import sys
import tempfile
from pathlib import Path

CHECK = Path(__file__).resolve().parent / "drift_check.py"
SEAMS = "| File | Lines | Why |\n|---|---|---|\n| `seam.txt` | 2 | test |\n"


def run(change, seams=SEAMS, base_ahead=False, base_file="base/v1.0.0\n"):
    with tempfile.TemporaryDirectory() as d:
        git = lambda *a: subprocess.run(["git", "-C", d, *a], check=True, capture_output=True)  # noqa: E731
        git("init", "-q")
        git("config", "user.email", "t@t")
        git("config", "user.name", "t")
        root = Path(d)
        (root / "seam.txt").write_text("a\nb\nc\n")
        (root / "other file.txt").write_text("x\n")
        git("add", "-A")
        git("commit", "-qm", "base")
        git("tag", "base/v1.0.0")
        git("tag", "v1.0.0")
        (root / "bitcafe").mkdir()
        (root / "bitcafe/BASE").write_text(base_file)
        (root / "bitcafe/SEAMS.md").write_text(seams)
        (root / "bitcafe/ours.py").write_text("print(1)\n" * 50)
        change(root)
        git("add", "-A")
        git("commit", "-qm", "ours")
        if base_ahead:  # a later upstream commit, tagged as BASE but never merged
            git("checkout", "-q", "-b", "up", "base/v1.0.0")
            (root / "seam.txt").write_text("upstream\n")
            git("commit", "-qam", "upstream")
            git("tag", "-f", "base/v1.0.0")
            git("tag", "-f", "v1.0.0")
            git("checkout", "-q", "-")
        return subprocess.run([sys.executable, CHECK], cwd=d, capture_output=True, text=True).returncode


def write(path, text):
    return lambda root: (root / path).write_text(text) if isinstance(text, str) else (root / path).write_bytes(text)


cases = {
    "seam within budget": (write("seam.txt", "a\nB\nc\n"), 0),
    "seam over budget": (write("seam.txt", "A\nB\nC\n"), 1),
    "seam unchanged": (lambda root: None, 1),
    "binary replaces a seam": (write("seam.txt", b"\x89PNG\x00\x01\x02" * 9), 1),
    "unlisted file with a space": (lambda root: [write("seam.txt", "a\nB\nc\n")(root), write("other file.txt", "y\n")(root)], 1),
    "unlisted file deleted": (lambda root: [write("seam.txt", "a\nB\nc\n")(root), (root / "other file.txt").unlink()], 1),
    "new upstream-looking file": (lambda root: [write("seam.txt", "a\nB\nc\n")(root), write("new.txt", "n\n")(root)], 1),
}
# A copy pins its upstream file's blob ("x\n" is other file.txt at the base).
BLOB = subprocess.run(["git", "hash-object", "--stdin"], input=b"x\n", capture_output=True, check=True).stdout
COPY = "| Copy | Upstream | Blob |\n|---|---|---|\n| `bitcafe/copy` | `other file.txt` | {} |\n"
within = write("seam.txt", "a\nB\nc\n")
copies = {
    "copy current": (within, 0, SEAMS + COPY.format(BLOB.decode().strip())),
    "copy behind its upstream": (within, 1, SEAMS + COPY.format("0" * 40)),
    "copy pin too short": (within, 1, SEAMS + COPY.format("0" * 39)),
    "copy pin too long": (within, 1, SEAMS + COPY.format("0" * 41)),
    "copy row without its last bar": (within, 1, SEAMS + COPY.format("abc").replace("abc |", "abc")),
}
failed = [name for name, (change, want) in cases.items() if run(change) != want]
failed += [name for name, (change, want, seams) in copies.items() if run(change, seams) != want]
if run(within, base_ahead=True) != 1:
    failed.append("BASE ahead of HEAD, never merged")
for bad in ("HEAD~1\n", "v1.0.0\n", "base/v9.9.9\n"):  # not a release tag, or no such upstream release
    if run(write("seam.txt", "a\nB\nc\n"), base_file=bad) != 1:
        failed.append(f"BASE {bad.strip()}")
print("\n".join(f"FAIL: {n}" for n in failed) or f"ok: {len(cases) + len(copies) + 4} drift cases")
sys.exit(1 if failed else 0)
