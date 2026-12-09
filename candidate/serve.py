import mimetypes
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = 8008
ROOT = Path(__file__).parent.resolve()

# Ensure .wasm and .mjs always get the exact MIME types browsers require
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".mjs")


class IsolatedStaticHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def translate_path(self, path):
        # Map /libreoffice/... directly to ./static/libreoffice/...
        if path.startswith("/libreoffice/"):
            path = "/static" + path
        return super().translate_path(path)

    def end_headers(self):
        # Required for SharedArrayBuffer in LibreOffice WASM pthreads
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")

        if self.path.startswith("/libreoffice/wasm/"):
            self.send_header("Cache-Control", "public, max-age=86400")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), IsolatedStaticHandler)
    print(f"Serving at http://127.0.0.1:{PORT}")
    server.serve_forever()
