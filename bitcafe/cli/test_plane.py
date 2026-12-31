#!/usr/bin/env python3
# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""bitcafe/cli/plane against a stand-in for the door: what it sends, what it prints, and how it ends."""

import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PLANE = pathlib.Path(__file__).with_name("plane")
sent, answers = [], []


class Door(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        sent.append((self.path, self.headers["X-Api-Key"], body))
        status, out = answers.pop(0)
        self.send_response(status)
        self.end_headers()
        self.wfile.write(json.dumps(out).encode() if isinstance(out, dict) else out)

    def log_message(self, *args):
        pass


door = ThreadingHTTPServer(("127.0.0.1", 0), Door)
threading.Thread(target=door.serve_forever, daemon=True).start()
home = pathlib.Path(tempfile.mkdtemp())
(home / "deep" / "er").mkdir(parents=True)
(home / "plane.key").write_text("key-1\n")
(home / "cli.json").write_text(json.dumps({"url": f"http://127.0.0.1:{door.server_port}/", "workspace": "w"}))
ENV = {"PATH": os.environ["PATH"], "PLANE_CONFIG": str(home / "cli.json"), "T3CODE_THREAD_ID": "the-chats-own-id"}


def run(*args, say=(), stdin="", env=ENV, cwd=home / "deep" / "er"):
    answers[:], sent[:] = say, []
    r = subprocess.run([sys.executable, PLANE, *args], input=stdin, capture_output=True, text=True, env=env, cwd=cwd)
    return r.returncode, r.stdout + r.stderr


def row(n, **more):
    return {"id": n, "at": "2026-01-02T03:04:05", "actor": "ann", "verb": "set", "name": "P", "why": "w", "run": "ann/r",
            "state": "done", "undoes": None, "undone_by": None, "entity": "e", **more}  # fmt: skip


code, out = run("set", "P1", "b1", "-", "--why", "new count", say=[(200, row(7))], stdin="# x\n")
path, key, body = sent[0]
assert (code, path, key) == (0, "/keep/w", "key-1") and "change 7" in out and "plane undo 7" in out, out
chat = body.pop("chat")
assert body == {"op": "set", "ref": "P1", "block": "b1", "text": "# x\n", "html": False, "why": "new count"}, body
assert chat == hashlib.sha256(b"the-chats-own-id").hexdigest()[:8], "the chat's own id stays here"

code, out = run("read", "P1", say=[(200, {"name": "P", "kind": "page", "id": "e", "archived": False, "blocks": [
    {"name": "b1", "agent": True, "text": "mine"}, {"name": "b2", "agent": False, "text": "theirs"}]})])  # fmt: skip
assert code == 0 and "[b1] agent\nmine" in out and "[b2] PERSON: only answer beside it\ntheirs" in out, out

code, out = run("append", "P1", "x", "--why", "w", say=[(200, row(7, state="unsure"))])
assert code == 1 and "change 7 is UNSURE" in out and "plane settle 7 done|failed" in out and "done: " not in out, out
unsure = {"name": "P", "kind": "page", "id": "e", "archived": False, "unsure": 7, "blocks": []}
assert "change 7 is UNSURE" in run("read", "P1", say=[(200, unsure)])[1]
code, out = run("settle", "7", "failed", "--why", "it is not there", say=[(200, row(7, state="failed"))])
sent[0][2].pop("chat")
assert sent[0][2] == {"op": "settle", "change": 7, "state": "failed", "why": "it is not there"}, sent
assert code == 0 and out == "change 7 is failed\n", out
for wrong in (("7", "maybe"), ("x", "done")):
    assert run("settle", *wrong, "--why", "w")[0] == 2 and not sent

code, out = run("append", "P1", "x", "--why", "w", say=[(409, {"error": "the page is locked"})])
assert code == 1 and out == "plane: refused: the page is locked\n", out
code, out = run("append", "P1", "x", "--why", "w", say=[(502, b"<html>")])
assert code == 1 and "error 502" in out, out
assert run("append", "P1", "x")[0] == 2 and not sent, "no change without a reason"
assert run("new", "folder", "ONE", "x", "--why", "w")[0] == 2 and not sent
assert run("delete", "P1", "--why", "w")[0] == 2 and not sent, "there is no such command"

rows = [row(9), row(8, undone_by=10), row(7, undoes=3), row(6, state="failed"), row(5)]
code, out = run(
    "undo", "ann/r", "--why", "w", say=[(200, {"changes": rows}), (409, {"error": "a person"}), (200, row(11))]
)
assert [b.get("change") for _, _, b in sent] == [None, 9, 5], "the newest first, and only what still stands"
assert code == 1 and "change 9: NOT undone: a person" in out and "change 5: undone, by change 11" in out, out
code, out = run("undo", "5", "--why", "w", say=[(200, row(11))])
assert code == 0 and [b["op"] for _, _, b in sent] == ["undo"], out
code, out = run("undo", "5", "--why", "w", say=[(200, row(11, state="unsure"))])
assert code == 1 and "change 11 is UNSURE" in out and "undone" not in out, out
code, out = run("new", "item", "ONE", "N", "--why", "w", say=[(200, row(12, verb="new", key="ONE-1"))])
assert code == 0 and "ONE-1" in out and "plane undo" not in out, out
assert run("undo", "ann/none", "--why", "w", say=[(200, {"changes": []})])[0] == 1

code, out = run("log", "P1", "-n", "3", say=[(200, {"changes": rows})])
assert (
    code == 0 and sent[0][2] == {"op": "log", "ref": "P1", "limit": 3} and "undone by 10" in out and "undo of 3" in out
)

assert "no plane.key" in run("read", "P1", cwd="/")[1]
assert "PLANE_URL" in run("read", "P1", env={"PATH": os.environ["PATH"], "PLANE_CONFIG": "/none"})[1]
assert "does not answer" in run("read", "P1", env={**ENV, "PLANE_URL": "http://127.0.0.1:1"})[1]
print("ok: the plane command")
