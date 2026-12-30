# check.py MAIN_URL GATE_URL SOURCE_URL: the proxy's two listeners do what bitcafe/proxy/Caddyfile says (run by test.sh).
import json
import sys
import urllib.error
import urllib.request

main, gate, source = sys.argv[1:]
SECRET = "test-gate-secret"
FORGED = {"X-Bitcafe-Gate": "forged", "Remote-Email": "intruder@example.com", "Remote-Name": "Intruder", "Remote-Department": "x"}


def call(base, path, headers=None, method="GET"):
    req = urllib.request.Request(base + path, headers=headers or {}, method=method, data=b"" if method == "POST" else None)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, r.headers, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, e.headers, None


# Main listener: the gate's headers never pass, closed sign-in paths 404, god-mode stays.
status, headers, seen = call(main, "/api/users/me/", FORGED)
assert status == 200 and seen["port"] == 8000, (status, seen)
for name in ("x-bitcafe-gate", "remote-email", "remote-name", "remote-department"):
    assert name not in seen["headers"], f"main listener passed {name}"
assert call(main, "/auth/sign-in/", method="POST")[0] == 404
assert call(main, "/auth/magic-generate/", method="POST")[0] == 404
assert call(main, "/auth/get-csrf-token/")[0] == 200
assert call(main, "/god-mode/")[0] == 200
assert call(main, "/api/instances/admins/sign-in/", method="POST")[0] == 200

# Gate listener: the secret replaces a forged one, Pangolin's Remote-* pass, god-mode and sign-in paths 404.
status, headers, seen = call(gate, "/api/users/me/", FORGED)
assert status == 200 and seen["headers"]["x-bitcafe-gate"] == SECRET, seen
assert seen["headers"]["remote-email"] == "intruder@example.com"
for path in ("/auth/sign-in/", "/auth/sign-up/", "/auth/magic-sign-in/", "/auth/set-password/", "/auth/spaces/sign-in/"):
    assert call(gate, path, method="POST")[0] == 404, path
assert call(gate, "/auth/sign-out/", method="POST")[0] == 200
for path in ("/god-mode/", "/god-mode", "/api/instances/admins/sign-in/"):
    assert call(gate, path)[0] == 404, path
assert call(gate, "/api/instances/")[0] == 200

# The agents' door to pages and work items: on the main listener only.
assert call(main, "/keep/w", {"X-Api-Key": "k"}, "POST")[2]["port"] == 3100
assert call(gate, "/keep/w", {"X-Api-Key": "k"}, "POST")[2]["port"] == 3000

# Source code: both listeners send to SOURCE_URL.
class Stay(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


for base in (main, gate):
    try:
        urllib.request.build_opener(Stay).open(base + "/source-code", timeout=10)
        raise AssertionError("no redirect")
    except urllib.error.HTTPError as e:
        assert (e.code, e.headers["Location"]) == (302, source), (e.code, e.headers["Location"])

# Framing: only bitcafe may frame Plane through the gate (the upstream's X-Frame-Options DENY is removed).
status, headers, seen = call(gate, "/workspace/")
assert seen["port"] == 3000
assert headers.get("X-Frame-Options") is None, headers
assert headers.get("Content-Security-Policy") == "frame-ancestors 'self' https://bitcafe.example", headers
assert call(main, "/workspace/")[1].get("X-Frame-Options") == "DENY"
print("ok: proxy listeners")
