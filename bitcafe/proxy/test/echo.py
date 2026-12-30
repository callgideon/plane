# Stand-in for every Plane upstream (api, web, space, admin, live, pages): answers with the request's headers as
# JSON and sends X-Frame-Options DENY the way Plane's web image does.
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Echo(BaseHTTPRequestHandler):
    def answer(self):
        headers = {k.lower(): v for k, v in self.headers.items()}
        body = json.dumps({"port": self.server.server_port, "path": self.path, "headers": headers}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = answer


for port in (8000, 3100):
    threading.Thread(target=ThreadingHTTPServer(("0.0.0.0", port), Echo).serve_forever, daemon=True).start()
ThreadingHTTPServer(("0.0.0.0", 3000), Echo).serve_forever()
