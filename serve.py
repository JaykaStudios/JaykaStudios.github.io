"""Local dev server mirroring GitHub Pages behaviour:
- extensionless URL -> <path>.html file (e.g. /games/tilecade)
- unknown path -> 404.html (not-found page + legacy URL redirects)
Run: python serve.py   (http://localhost:8765) — not deployed.
"""
import http.server
import os
import urllib.parse

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = 8765


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def _serve404(self):
        with open(os.path.join(ROOT, "404.html"), "rb") as f:
            body = f.read()
        self.send_response(404)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _redirect(self, location):
        self.send_response(301)
        self.send_header("Location", location)
        self.end_headers()

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        candidates = [path, path.rstrip("/"), path + ".html",
                      path.rstrip("/") + ".html"]
        for cand in candidates:
            if not cand:
                continue
            fs = self.translate_path(cand)
            if os.path.isfile(fs):
                # Trailing-slash form of an extensionless page (e.g.
                # /privacy/): redirect to the canonical slashless URL
                # so relative asset paths resolve correctly.
                if path.endswith("/") and cand == path.rstrip("/") + ".html":
                    return self._redirect(path.rstrip("/"))
                self.path = cand
                return super().do_GET()
            if os.path.isdir(fs) and os.path.isfile(
                    os.path.join(fs, "index.html")):
                self.path = cand
                return super().do_GET()
        self._serve404()

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    with http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler) as srv:
        print(f"Serving {ROOT} at http://localhost:{PORT}")
        srv.serve_forever()
