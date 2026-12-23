# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""The hub2 proxy behind Agent inbox and Channels (bitcafe/hub.py), against a stub hub2 on 127.0.0.1."""

import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from django.test import Client
from rest_framework.test import APIClient

from plane.db.models import User, Workspace, WorkspaceMember
from plane.db.models.api import APIToken

TOKEN = "hub-token-of-ada-not-a-real-one"


class StubHub(BaseHTTPRequestHandler):
    calls = []
    answers = {}

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        op = self.path.rsplit("/", 1)[1]
        StubHub.calls.append((op, body, self.headers.get("Authorization")))
        status, data = StubHub.answers.get(op, (200, {"ok": True}))
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *a):
        pass


class Tunnel(threading.Thread):
    """A one-connection CONNECT proxy: answers 200 and pipes the rest to the hub (as egress.py does)."""

    def __init__(self, hub_port):
        super().__init__(daemon=True)
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(4)
        self.port, self.hub_port, self.connects = self.sock.getsockname()[1], hub_port, []

    def run(self):
        while True:
            c, _ = self.sock.accept()
            head = b""
            while b"\r\n\r\n" not in head:
                head += c.recv(1)
            self.connects.append(head.split(b"\r\n")[0].decode())
            up = socket.create_connection(("127.0.0.1", self.hub_port))
            c.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            for a, b in ((c, up), (up, c)):
                threading.Thread(target=self.pipe, args=(a, b), daemon=True).start()

    @staticmethod
    def pipe(a, b):
        try:
            while data := a.recv(65536):
                b.sendall(data)
        except OSError:
            pass
        finally:
            b.close()


@pytest.fixture
def env(db, settings, monkeypatch, tmp_path):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    server = ThreadingHTTPServer(("127.0.0.1", 0), StubHub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    StubHub.calls, StubHub.answers = [], {}
    key = tmp_path / "ada.token"
    key.write_text(TOKEN + "\n")
    people = tmp_path / "people.json"
    people.write_text(json.dumps({"ada@bitcafe.example": {"keyFile": str(key), "spaces": ["whiteboard"]}}))
    monkeypatch.setenv("BITCAFE_HUB_URL", f"http://127.0.0.1:{server.server_address[1]}")
    monkeypatch.setenv("BITCAFE_HUB_PEOPLE", str(people))
    monkeypatch.delenv("BITCAFE_HUB_PROXY", raising=False)
    owner = User.objects.create(email="owner@bitcafe.example", username="owner")
    ws = Workspace.objects.create(name="Bitcafe", slug="bitcafe", owner=owner)
    clients = {}
    for name, role in (("ada", 15), ("bob", 15), ("gus", 5)):
        user = User.objects.create(email=f"{name}@bitcafe.example", username=name)
        WorkspaceMember.objects.create(workspace=ws, member=user, role=role)
        clients[name] = Client()
        clients[name].force_login(user)
    yield {"server": server, "clients": clients, "user": User.objects.get(username="ada")}
    server.shutdown()


def op(client, name, **body):
    r = client.post(f"/api/v1/workspaces/bitcafe/bitcafe-hub/{name}/", body, content_type="application/json")
    return r.status_code, r.json()


@pytest.mark.django_db
def test_a_person_reads_and_writes_their_spaces_with_their_own_key(env):
    ada = env["clients"]["ada"]
    assert ada.get("/api/v1/workspaces/bitcafe/bitcafe-hub/").json() == {"spaces": ["whiteboard"]}
    StubHub.answers["channel_list"] = (
        200,
        {"channels": [{"id": 1, "space": "whiteboard"}, {"id": 2, "space": "oi"}], "next": None},
    )
    assert op(ada, "channel_list", space="whiteboard") == (
        200,
        {"channels": [{"id": 1, "space": "whiteboard"}], "next": None},
    )
    status, data = op(ada, "channel_post", space="whiteboard", thread=1, text="hi @w1", idem="i" * 12, sneaky="x")
    assert status == 200 and TOKEN not in json.dumps(data)
    name, body, auth = StubHub.calls[-1]
    assert (name, auth) == ("channel_post", f"Bearer {TOKEN}")
    assert body == {"space": "whiteboard", "thread": 1, "text": "hi @w1", "idem": "i" * 12}  # unknown args dropped


@pytest.mark.django_db
def test_refusals_never_reach_the_hub(env):
    ada, bob, gus = (env["clients"][n] for n in ("ada", "bob", "gus"))
    assert op(ada, "board_post", space="whiteboard")[0] == 404  # not offered here
    assert op(ada, "channel_list", space="oi")[0] == 404  # not one of hers
    assert op(ada, "channel_list")[0] == 404  # every op names a space
    assert op(bob, "channel_list", space="whiteboard") == (
        403,
        {"error": "hub_key", "message": "no hub key is set up for you here"},
    )
    assert op(gus, "channel_list", space="whiteboard")[0] == 403  # a guest
    assert Client().post(
        "/api/v1/workspaces/bitcafe/bitcafe-hub/channel_list/", {}, content_type="application/json"
    ).status_code in (401, 403)
    keyed = APIClient()
    keyed.credentials(HTTP_X_API_KEY=APIToken.objects.create(user=env["user"], label="t").token)
    assert keyed.post(
        "/api/v1/workspaces/bitcafe/bitcafe-hub/channel_list/", {"space": "whiteboard"}, format="json"
    ).status_code in (401, 403)
    r = ada.post(
        "/api/v1/workspaces/bitcafe/bitcafe-hub/channel_list/",
        {"space": "whiteboard"},
        content_type="application/json",
        HTTP_ORIGIN="https://evil.example",
    )
    assert r.status_code == 403  # a cross-site write
    assert StubHub.calls == []


@pytest.mark.django_db
def test_answers_naming_another_space_and_hub_errors(env):
    ada = env["clients"]["ada"]
    StubHub.answers["thread_posts"] = (200, {"thread": {"id": 9, "space": "oi"}, "posts": []})
    assert op(ada, "thread_posts", space="whiteboard", thread=9)[0] == 404
    StubHub.answers["channel_post"] = (409, {"error": "paused", "message": "paused"})
    assert op(ada, "channel_post", space="whiteboard", thread=1, text="x") == (
        409,
        {"error": "paused", "message": "paused"},
    )
    StubHub.answers["needs_me"] = (500, {"error": "boom", "message": "internal detail"})
    assert op(ada, "needs_me", space="whiteboard") == (502, {"error": "hub", "message": "hub2 answered 500"})


@pytest.mark.django_db
def test_rows_of_another_space_are_dropped_from_scoped_answers(env):
    ada = env["clients"]["ada"]
    rows = [{"n": 1, "space": "whiteboard"}, {"n": 2, "space": "oi"}, {"n": 3}]
    for name, field in (("thread_posts", "posts"), ("channel_read", "posts"), ("channel_members", "members")):
        StubHub.answers[name] = (200, {"thread": {"id": 9, "space": "whiteboard"}, "space": "whiteboard", field: rows})
        status, data = op(ada, name, space="whiteboard", thread=9)
        assert (status, [r["n"] for r in data[field]]) == (200, [1, 3]), name


@pytest.mark.django_db
def test_the_key_never_reaches_the_page(env, tmp_path):
    ada = env["clients"]["ada"]
    StubHub.answers["needs_me"] = (200, {"asks": [], "echo": TOKEN})
    assert op(ada, "needs_me", space="whiteboard")[0] == 502
    StubHub.answers["channel_post"] = (400, {"error": "bad", "message": f"bad token {TOKEN}"})
    status, data = op(ada, "channel_post", space="whiteboard", thread=1, text="x")
    assert status == 502 and TOKEN not in json.dumps(data)
    calls = len(StubHub.calls)
    (tmp_path / "ada.token").write_text(TOKEN + "\nX-Other: " + TOKEN + "\n")  # a key file with two lines
    status, data = op(ada, "needs_me", space="whiteboard")
    assert (status, data["error"]) == (503, "hub_key") and TOKEN not in json.dumps(data)
    assert len(StubHub.calls) == calls  # never sent


@pytest.mark.django_db
def test_through_a_connect_proxy(env, monkeypatch):
    tunnel = Tunnel(env["server"].server_address[1])
    tunnel.start()
    monkeypatch.setenv("BITCAFE_HUB_URL", "http://hub.invalid:8091")
    monkeypatch.setenv("BITCAFE_HUB_PROXY", f"127.0.0.1:{tunnel.port}")
    StubHub.answers["needs_me"] = (200, {"asks": [], "total": 0, "next": None})
    assert op(env["clients"]["ada"], "needs_me", space="whiteboard")[0] == 200
    assert tunnel.connects == ["CONNECT hub.invalid:8091 HTTP/1.1"]
