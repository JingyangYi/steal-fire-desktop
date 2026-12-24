# Plays the part of the server for the notices: the answer comes when the file items.json changes, or after the wait. Usage: notices.py <port> <items.json>
import hashlib, http.server, sys, time, urllib.parse
port, path = int(sys.argv[1]), sys.argv[2]

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        if "sf_session=test" not in self.headers.get("Cookie", ""): return self.say(401, b"{}")
        end = time.time() + float(q.get("wait", ["0"])[0])
        while True:
            items = open(path, encoding="utf8").read().strip(); tag = hashlib.sha1(items.encode()).hexdigest()[:16]
            if q.get("after", [""])[0] != tag or time.time() > end: break
            time.sleep(0.2)
        self.say(200, ('{"tag":"%s","count":0,"items":%s}' % (tag, items)).encode())
    def say(self, code, body):
        self.send_response(code); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

http.server.ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
