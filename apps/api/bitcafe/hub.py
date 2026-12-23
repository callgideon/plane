# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""hub2 for the Agent inbox and Channels pages: a fixed allow-list of hub2 ops (systems/hub2/channels-api.md in
whiteboard), called with the signed-in person's own hub key, read per call from a 0600 file and never sent on.

BITCAFE_HUB_PEOPLE names a JSON file (root 0600, mounted read-only) mapping each person's email to their key file
and the spaces they may see: {"<email>": {"keyFile": "/run/bitcafe-hub/<who>.token", "spaces": ["whiteboard"]}}.
Every op names one of those spaces; the hub checks the thread, post or ask against it (another space is a 404), and
rows of other spaces are dropped from every answer. Writes pass the page's `idem` to the hub, so a retry writes once.
BITCAFE_HUB_URL is hub2's base URL; BITCAFE_HUB_PROXY (host:port), if set, is a CONNECT proxy to reach it through
(the egress container: Plane's own network has no route out).
"""

import http.client
import json
import os
import re
import urllib.parse

SPACE = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
KEY = re.compile(r"[A-Za-z0-9._~+/=-]{16,512}")  # one hub2 key on one line: nothing else may reach a header
TIMEOUT_S = 10
WRITE_TIMEOUT_S = 30  # a write cut short may still land: wait longer, and a retry carries the same idem
MAX_ANSWER = 4 * 1024 * 1024


class HubError(Exception):
    def __init__(self, status, error, message):
        super().__init__(message)
        self.status, self.error, self.message = status, error, message


def in_space(field):
    return lambda row, space: row.get(field) == space


def not_other(row, space):
    """Rows of an answer the hub scopes itself: drop any that names another space."""
    return row.get("space", space) == space


def keep(field, test):
    def apply(data, space):
        return {**data, field: [r for r in data.get(field) or [] if isinstance(r, dict) and test(r, space)]}

    return apply


# op: (writes, argument names passed on, filter of the answer). Every op takes `space`, which must be the person's.
OPS = {
    "whoami": (False, (), None),  # who the key is (to mark your own posts); takes no space
    "board_agents": (False, (), keep("agents", in_space("space"))),
    "board_waits": (False, (), keep("waits", in_space("space"))),
    "needs_me": (False, ("limit", "cursor"), keep("asks", in_space("space"))),
    "answer": (True, ("ask", "text", "option", "idem"), None),
    "channel_list": (False, ("limit", "cursor"), keep("channels", in_space("space"))),
    "channel_create": (True, ("name", "title"), None),
    "thread_posts": (
        False,
        ("thread", "channel", "task", "before", "after", "cursor", "limit"),
        keep("posts", not_other),
    ),
    "channel_read": (
        False,
        ("thread", "channel", "task", "before", "after", "cursor", "limit"),
        keep("posts", not_other),
    ),
    "channel_members": (False, ("thread", "channel", "limit", "cursor"), keep("members", not_other)),
    "channel_post": (True, ("thread", "channel", "text", "due_s", "idem"), None),
    "thread_reply": (True, ("post", "thread", "task", "text", "due_s", "idem"), None),
    "chat_edit": (True, ("post", "text"), None),
    "search": (False, ("q", "thread", "channel", "task", "limit", "cursor"), keep("posts", in_space("space"))),
}
# The hub answers these itself for every space it lets the key read: the answer's `space` is checked too.
SPACE_IN_ANSWER = {"thread_posts", "channel_read", "channel_members"}


def people():
    path = os.environ.get("BITCAFE_HUB_PEOPLE", "")
    if not path:
        return {}
    with open(path, encoding="utf-8") as f:
        try:
            data = json.load(f)
        except ValueError:
            raise OSError(f"{path} is not JSON") from None
    return data if isinstance(data, dict) else {}


def person(email):
    """The person's {keyFile, spaces}, or None if they have no hub key here."""
    entry = people().get((email or "").lower())
    if not isinstance(entry, dict) or not isinstance(entry.get("keyFile"), str):
        return None
    spaces = [s for s in entry.get("spaces") or [] if isinstance(s, str) and SPACE.fullmatch(s)]
    return {"keyFile": entry["keyFile"], "spaces": spaces}


def post(op, args, token, timeout):
    url = urllib.parse.urlsplit(os.environ.get("BITCAFE_HUB_URL", ""))
    if url.scheme not in ("http", "https") or not url.hostname:
        raise HubError(503, "hub", "BITCAFE_HUB_URL is not set")
    port = url.port or (443 if url.scheme == "https" else 80)
    proxy = os.environ.get("BITCAFE_HUB_PROXY", "")
    kind = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    if proxy:
        host, _, pport = proxy.rpartition(":")
        conn = kind(host, int(pport), timeout=timeout)
        conn.set_tunnel(url.hostname, port)
    else:
        conn = kind(url.hostname, port, timeout=timeout)
    body = json.dumps(args).encode()
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    try:
        conn.request("POST", f"{url.path.rstrip('/')}/v1/{op}", body=body, headers=headers)
        r = conn.getresponse()
        raw = r.read(MAX_ANSWER + 1)
    except (OSError, ValueError, http.client.HTTPException):
        raise HubError(502, "hub", "hub2 did not answer") from None
    finally:
        conn.close()
    if token.encode() in raw:  # never hand the key to the page, whatever the hub put in its answer
        raise HubError(502, "hub", "hub2's answer carried your key: not passed on")
    try:
        data = json.loads(raw) if len(raw) <= MAX_ANSWER else None
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise HubError(502, "hub", f"hub2 answered {r.status} without a JSON object")
    if r.status != 200:
        if r.status in (400, 403, 404, 409, 429):
            raise HubError(r.status, str(data.get("error", "hub")), str(data.get("message", ""))[:500])
        raise HubError(502, "hub", f"hub2 answered {r.status}")
    return data


def call(email, op, args):
    """The answer of `op` for this person, or HubError. `args` comes from the page and is never trusted."""
    if op not in OPS:
        raise HubError(404, "op", f"{op} is not offered here")
    me = person(email)
    if me is None:
        raise HubError(403, "hub_key", "no hub key is set up for you here")
    space = args.get("space") if isinstance(args, dict) else None
    if space not in me["spaces"]:
        raise HubError(404, "space", "not one of your spaces")
    writes, names, keep_rows = OPS[op]
    out = {k: args[k] for k in names if k in args and args[k] is not None}
    if op != "whoami":
        out["space"] = space
    with open(me["keyFile"], encoding="utf-8") as f:
        token = f.read().strip()
    if not KEY.fullmatch(token):
        raise HubError(503, "hub_key", "your hub key file here is not one key on one line")
    data = post(op, out, token, WRITE_TIMEOUT_S if writes else TIMEOUT_S)
    if op in SPACE_IN_ANSWER:
        named = (data.get("thread") or {}).get("space") if op != "channel_members" else data.get("space")
        if named is not None and named != space:
            raise HubError(404, "space", "not one of your spaces")
    return keep_rows(data, space) if keep_rows else data


def spaces(email):
    me = person(email)
    return None if me is None else me["spaces"]
