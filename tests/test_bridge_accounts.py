"""Friend accounts and the admin API. Offline: nothing here reaches Google."""
import json
import pathlib
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

sys.dont_write_bytecode = True
sys.path.insert(0, str(pathlib.Path(__file__).parents[1]))
import bridge_accounts  # noqa: E402
import vertex_bridge as bridge  # noqa: E402

FLASH, CARBON = 'gemini-3.6-flash-minimal', 'gemini-4-carbon-low'
OWNER_TOKEN = 'owner-token-0123456789abcdef'


class AccountsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.accounts = bridge_accounts.Accounts(self.tmp.name, bridge.MODELS)

    def tearDown(self):
        self.tmp.cleanup()

    def test_token_is_hashed_and_found(self):
        uid, token = self.accounts.create({'name': '  Mio  ', 'models': None, 'daily_requests': 5})
        stored = (pathlib.Path(self.tmp.name) / 'accounts.json').read_text(encoding='utf-8')
        self.assertNotIn(token, stored)
        self.assertEqual(self.accounts.find(token), uid)
        self.assertIsNone(self.accounts.find(token + 'x'))
        self.assertEqual(self.accounts.state()['users'][0]['name'], 'Mio')
        self.assertNotIn('token_sha256', self.accounts.state()['users'][0])

    def test_cap_allowlist_and_switch_off(self):
        uid, _ = self.accounts.create({'name': 'Mio', 'models': [FLASH], 'daily_requests': 2})
        self.assertIn('may not use', self.accounts.begin(uid, CARBON))
        self.assertIsNone(self.accounts.begin(uid, FLASH))
        self.assertIsNone(self.accounts.begin(uid, FLASH))
        self.assertIn('Daily limit reached', self.accounts.begin(uid, FLASH))
        self.accounts.update(uid, {'daily_requests': None, 'disabled': True})
        self.assertIn('switched off', self.accounts.begin(uid, FLASH))
        row = self.accounts.state()['usage'][bridge_accounts.today()][uid]
        self.assertEqual((row['requests'], row['refused']), (2, 3))
        self.assertEqual(self.accounts.allowed_models(uid), [FLASH])

    def test_owner_is_unlimited_and_counted(self):
        for _ in range(3):
            self.assertIsNone(self.accounts.begin(bridge_accounts.OWNER, CARBON))
        self.accounts.finish(bridge_accounts.OWNER, CARBON, {'prompt_tokens': 10, 'completion_tokens': 4}, True)
        row = self.accounts.state()['usage'][bridge_accounts.today()]['owner']
        self.assertEqual(row['models'][CARBON], {'requests': 3, 'prompt_tokens': 10, 'completion_tokens': 4})

    def test_rotate_delete_and_reload(self):
        uid, old = self.accounts.create({'name': 'Mio', 'models': None, 'daily_requests': None})
        new = self.accounts.rotate(uid)
        self.assertIsNone(self.accounts.find(old))
        self.assertEqual(bridge_accounts.Accounts(self.tmp.name, bridge.MODELS).find(new), uid)
        self.accounts.delete(uid)
        self.assertIsNone(self.accounts.find(new))

    def test_validation(self):
        for bad in ({'name': '', 'models': None, 'daily_requests': 1}, {'name': 'a', 'models': ['nope'], 'daily_requests': 1},
                    {'name': 'a', 'models': [], 'daily_requests': 1}, {'name': 'a', 'models': None, 'daily_requests': 0},
                    {'name': 'a', 'models': None, 'daily_requests': True}):
            with self.assertRaises(ValueError):
                self.accounts.create(bad)


class OriginTests(unittest.TestCase):
    def test_origins(self):
        ext = 'chrome-extension://' + 'a' * 32
        self.assertTrue(bridge.origin_permitted('', 'h:1'))
        self.assertTrue(bridge.origin_permitted(ext, 'h:1'))
        self.assertFalse(bridge.origin_permitted(ext, 'h:1', admin=True))
        self.assertTrue(bridge.origin_permitted('https://h:1', 'h:1', admin=True))
        self.assertFalse(bridge.origin_permitted('https://h:1', 'h:1'))
        self.assertFalse(bridge.origin_permitted('https://evil.example', 'h:1', admin=True))


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), bridge.Handler)
        cls.server.project, cls.server.location, cls.server.extra_hosts = 'p', 'us', set()
        cls.server.token = OWNER_TOKEN
        cls.server.accounts = bridge_accounts.Accounts(cls.tmp.name, bridge.MODELS)
        cls.server.credentials = None   # any call that got as far as Google would crash here
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.base = f'http://127.0.0.1:{cls.server.server_port}'

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def call(self, path, token=None, body=None, origin=None):
        headers = {'Content-Type': 'application/json'} if body is not None else {}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        if origin:
            headers['Origin'] = origin
        request = urllib.request.Request(self.base + path, json.dumps(body).encode() if body is not None else None, headers)
        try:
            with urllib.request.urlopen(request, timeout=10) as r:
                data = r.read()
                return r.status, (json.loads(data) if r.headers.get_content_type() == 'application/json' else data.decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b'{}')

    def test_admin_flow(self):
        status, page = self.call('/admin')
        self.assertEqual(status, 200)
        self.assertIn('Bridge accounts', page)
        self.assertEqual(self.call('/admin/api/state')[0], 401)
        status, made = self.call('/admin/api/users', OWNER_TOKEN, {'name': 'Mio', 'models': [FLASH], 'daily_requests': 1}, origin=self.base)
        self.assertEqual(status, 200)
        friend = made['token']
        # A friend's token is not an admin token, and other sites may not drive the admin API.
        self.assertEqual(self.call('/admin/api/state', friend)[0], 401)
        self.assertEqual(self.call('/admin/api/users', OWNER_TOKEN, {'name': 'x', 'models': None, 'daily_requests': 1}, origin='https://evil.example')[0], 403)
        self.assertEqual(self.call('/admin/api/users', OWNER_TOKEN, {'name': '', 'models': None, 'daily_requests': 1})[0], 400)
        # The friend sees only their models, and a disallowed model is refused before anything is sent to Google.
        self.assertEqual([m['id'] for m in self.call('/v1/models', friend)[1]['data']], [FLASH])
        chat = {'model': CARBON, 'stream': True, 'messages': [{'role': 'user', 'content': 'Hi'}]}
        status, refused = self.call('/v1/chat/completions', friend, chat)
        self.assertEqual(status, 403)
        self.assertIn('may not use', refused['error']['message'])
        self.assertEqual(self.call('/v1/chat/completions', 'lmt_wrong', chat)[0], 401)
        status, state = self.call('/admin/api/state', OWNER_TOKEN)
        self.assertEqual(state['usage'][state['today']][made['id']]['refused'], 1)
        self.assertNotIn(friend, json.dumps(state))
        self.assertEqual(self.call(f"/admin/api/users/{made['id']}/delete", OWNER_TOKEN, {})[0], 200)
        self.assertEqual(self.call('/v1/models', friend)[0], 401)


if __name__ == '__main__':
    unittest.main()
