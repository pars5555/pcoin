#!/usr/bin/env python3
"""pcoin-contact-sync against a panel that is restarting, refusing or away.

    python3 contrib/seed-monitoring/test_contact_sync.py
"""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading

HERE = os.environ.get('SEEDMON_DIR') or os.path.dirname(os.path.abspath(__file__))
bad = 0


def check(name, ok, detail=''):
    global bad
    print('  %s %s%s' % ('ok  ' if ok else 'FAIL', name, '' if ok else '  -- %s' % detail))
    bad += not ok


def run(answers, port=None):
    """Run it once; the panel gives these statuses in turn, then keeps the last."""
    got = []

    class Panel(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers['content-length']))
            code = answers[min(len(got), len(answers) - 1)]
            got.append((self.path, self.headers.get('authorization'), json.loads(body)))
            self.send_response(code)
            self.end_headers()
            self.wfile.write(b'{"ok":true}' if code == 200 else b'no')

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(('127.0.0.1', 0), Panel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory() as d:
        with open(os.path.join(d, 'submissions.jsonl'), 'w', encoding='utf-8') as f:
            f.write('{"id": "C-1", "message": "Բարև"}\nbroken line\n{"id": "C-2"}\n')
        env = dict(os.environ, CONTACT_DATA_DIR=d, CONTACT_SYNC_TOKEN='t', JOBS_REPORT_CONF=os.path.join(d, 'none'),
                   CONTACT_SYNC_URL='http://127.0.0.1:%d/ingest/jobs' % (port or srv.server_address[1]), CONTACT_SYNC_WAITS='0.05,0.05')
        r = subprocess.run([sys.executable, os.path.join(HERE, 'pcoin-contact-sync')], env=env, capture_output=True, text=True, timeout=60)
    srv.shutdown()
    return r.returncode, r.stdout + r.stderr, got


code, out, got = run([200])
check('the messages arrive, the broken line is skipped', code == 0 and len(got) == 1 and got[0][0] == '/ingest/contacts'
      and [s['id'] for s in got[0][2]['submissions']] == ['C-1', 'C-2'], (code, out, got))
code, out, got = run([502, 200])
check('a panel that is restarting is asked again, and the run succeeds', code == 0 and len(got) == 2, (code, out, len(got)))
code, out, got = run([502])
check('a panel that stays away is a failure after three tries', code == 1 and len(got) == 3, (code, out, len(got)))
code, out, got = run([401])
check('a refused token is an answer: one try, then a failure', code == 1 and len(got) == 1 and '401' in out, (code, out, len(got)))
code, out, got = run([200], port=9)
check('nobody listening at all: a failure', code == 1 and not got, (code, out))
print('\nALL PASSED' if not bad else '\n%d FAILED' % bad)
sys.exit(1 if bad else 0)
