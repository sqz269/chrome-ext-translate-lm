"""OpenAI-compatible streaming adapter for Vertex. No third-party packages.

Local use (default): listens on 127.0.0.1 and accepts only loopback Host headers and Chrome-extension origins.
Remote use (e.g. behind `tailscale serve`): add --allow-host for the public name and --token-file so every
request must carry `Authorization: Bearer <token>`.
Sharing with friends: add --data-dir. The token file's token becomes the owner token; /admin (a page served
by this bridge, opened with the owner token) makes per-friend tokens with model allowlists and daily caps and
shows usage counts. See bridge_accounts.py.
"""
import argparse
import base64
import hmac
import json
import pathlib
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from bridge_accounts import OWNER, Accounts

MODELS = {
    'gemini-3.6-flash-minimal': ('gemini-3.6-flash', 'MINIMAL'),
    'gemini-3.8-flash-low': ('gemini-3.8-flash', 'LOW'),
    'gemini-4-argon-low': ('gemini-4-argon', 'LOW'),  # Argon has no MINIMAL level.
    'gemini-4-carbon-low': ('gemini-4-carbon', 'LOW'),  # Carbon has no MINIMAL level either.
    'gemini-4-hydrogen-low': ('gemini-4-hydrogen', 'LOW'),  # Nor does Hydrogen.
    'gemini-4-neon-low': ('gemini-4-neon', 'LOW'),  # Nor does Neon.
}
MAX_BODY = 20 * 1024 * 1024
# USD per million tokens (input, output) for the admin page's estimate: reported launch prices, unverified
# with Google. Models without an entry are shown as unpriced.
PRICES = {'gemini-3.6-flash-minimal': (0.75, 3.75), 'gemini-3.8-flash-low': (0.75, 3.75),
          'gemini-4-argon-low': (2, 10), 'gemini-4-carbon-low': (2, 10)}


class Credentials:
    """Google access tokens from the gcloud CLI, cached for 5 minutes.

    gcloud caches tokens locally until near expiry; a short bridge TTL avoids
    holding an almost-expired token returned by gcloud past its real expiry,
    and 401 responses invalidate the cache and retry once.

    mode 'adc' uses application-default credentials (gcloud auth application-default login);
    mode 'gcloud-user' uses the CLI's own signed-in account (gcloud auth login).
    """
    TTL = 300

    def __init__(self, mode='adc'):
        self.token = None
        self.expires = 0
        self.lock = threading.Lock()
        self.command = ['auth', 'application-default', 'print-access-token'] if mode == 'adc' else ['auth', 'print-access-token']

    def invalidate(self, bad_token=None):
        with self.lock:
            if bad_token is None or self.token == bad_token:
                self.token = None
                self.expires = 0

    def get(self):
        with self.lock:
            if self.token and time.monotonic() < self.expires:
                return self.token
            executable = shutil.which('gcloud.cmd') or shutil.which('gcloud')
            if not executable:
                raise RuntimeError('gcloud is missing. Install Google Cloud CLI and run gcloud auth application-default login.')
            proc = subprocess.run(
                [executable, *self.command],
                capture_output=True, text=True, timeout=40,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            if proc.returncode or not proc.stdout.strip():
                raise RuntimeError('Google authentication failed. Run gcloud auth application-default login '
                                   '(or gcloud auth login with --auth gcloud-user).')
            self.token = proc.stdout.strip()
            self.expires = time.monotonic() + self.TTL
            return self.token


def open_vertex(url, payload, credentials, timeout=30, opener=urllib.request.urlopen):
    """Open the Vertex SSE stream, invalidating the cached token and retrying once on HTTP 401."""
    data = json.dumps(payload).encode()
    for attempt in range(2):
        token = credentials.get()
        request = urllib.request.Request(url, data, {
            'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
        })
        try:
            return opener(request, timeout=timeout)
        except urllib.error.HTTPError as error:
            if error.code == 401 and attempt == 0:
                error.close()
                credentials.invalidate(token)
                continue
            raise


def vertex_schema(schema):
    """Translate the supported subset of the extension's JSON schemas."""
    allowed = {'type', 'properties', 'items', 'required', 'minItems', 'maxItems', 'description', 'enum'}
    result = {k: v for k, v in schema.items() if k in allowed}
    if 'type' in result:
        result['type'] = result['type'].upper()
    if 'properties' in result:
        result['properties'] = {k: vertex_schema(v) for k, v in result['properties'].items()}
        result['propertyOrdering'] = list(result['properties'])
    if 'items' in result:
        result['items'] = vertex_schema(result['items'])
    return result


def build_request(body):
    alias = body.get('model', 'gemini-3.6-flash-minimal')
    if alias not in MODELS:
        raise ValueError('Unknown model. Use one of the bridge /v1/models entries.')
    model, thinking = MODELS[alias]
    contents, system = [], []
    for message in body.get('messages', []):
        role = message.get('role')
        if role not in ('system', 'user', 'assistant'):
            raise ValueError('Unsupported message role.')
        content = message.get('content', '')
        parts = []
        for item in ([{'type': 'text', 'text': content}] if isinstance(content, str) else content):
            if item.get('type') == 'text':
                parts.append({'text': item['text']})
            elif item.get('type') == 'image_url':
                url = item.get('image_url', {}).get('url', '')
                match = re.fullmatch(r'data:(image/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)', url)
                if not match:
                    raise ValueError('Images must be inline PNG, JPEG or WebP data URLs.')
                base64.b64decode(match[2], validate=True)
                parts.append({'inlineData': {'mimeType': match[1], 'data': match[2]}})
            else:
                raise ValueError('Unsupported message content.')
        if role == 'system':
            if any('inlineData' in p for p in parts):
                raise ValueError('System instructions must be text.')
            system.extend(parts)
        else:
            contents.append({'role': 'model' if role == 'assistant' else 'user', 'parts': parts})
    if not contents:
        raise ValueError('At least one user message is required.')
    resolution = body.get('media_resolution', 'high')  # image token budget: low 260, medium 532, high 1080 (3.6 Flash)
    if resolution not in ('low', 'medium', 'high'):
        raise ValueError('media_resolution must be low, medium or high.')
    config = {
        'temperature': body.get('temperature', 0.2),
        'maxOutputTokens': min(8192, max(1, int(body.get('max_tokens', 8192)))),
        'thinkingConfig': {'thinkingLevel': thinking},
        'mediaResolution': 'MEDIA_RESOLUTION_' + resolution.upper(),
    }
    response_format = body.get('response_format', {})
    if response_format.get('type') == 'json_schema':
        config['responseMimeType'] = 'application/json'
        config['responseSchema'] = vertex_schema(response_format['json_schema']['schema'])
    result = {'contents': contents, 'generationConfig': config}
    if system:
        result['systemInstruction'] = {'parts': system}
    return model, result


POLICY_FINISH = {'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT'}


def incomplete_message(block_reason, finish_reason):
    # Vertex reports input blocks in promptFeedback.blockReason and output blocks as the finish reason.
    reason = block_reason or (finish_reason if finish_reason in POLICY_FINISH else None)
    if reason:
        return f'Blocked by Google content policy ({reason}).'
    return f'Vertex returned no complete answer ({finish_reason}).'


def host_permitted(host, port, extra_hosts):
    return host in (f'127.0.0.1:{port}', f'localhost:{port}') or host in extra_hosts


def origin_permitted(origin, host, admin=False):
    """Requests with no Origin (the extension's background worker, scripts) pass. Extension pages may call the
    API but not the admin routes; the admin page may call only its own origin's admin routes."""
    if not origin:
        return True
    if re.fullmatch(r'chrome-extension://[a-p]{32}', origin):
        return not admin
    return admin and origin in (f'http://{host}', f'https://{host}')


def token_ok(header, token):
    """True when no token is configured, or the Authorization header carries it (constant-time compare)."""
    if not token:
        return True
    scheme, _, value = (header or '').partition(' ')
    return scheme.lower() == 'bearer' and hmac.compare_digest(value.strip().encode(), token.encode())


def usage_openai(usage):
    prompt = usage.get('promptTokenCount', 0)
    thinking = usage.get('thoughtsTokenCount', 0)
    completion = usage.get('candidatesTokenCount', 0) + thinking
    return {
        'prompt_tokens': prompt, 'completion_tokens': completion,
        'total_tokens': prompt + completion,
        'prompt_tokens_details': {'cached_tokens': usage.get('cachedContentTokenCount', 0)},
        'completion_tokens_details': {'reasoning_tokens': thinking},
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass  # Do not log user content, request headers, or credentials.

    def permitted(self, admin=False):
        host = self.headers.get('Host', '')
        return host_permitted(host, self.server.server_port, self.server.extra_hosts) and origin_permitted(
            self.headers.get('Origin', ''), host, admin)

    def principal(self):
        """-> 'owner', a friend's account id, or None when the request carries no valid token."""
        header = self.headers.get('Authorization')
        if token_ok(header, self.server.token):
            return OWNER
        scheme, _, value = (header or '').partition(' ')
        if self.server.accounts and scheme.lower() == 'bearer':
            return self.server.accounts.find(value.strip())
        return None

    def headers_for(self, status, mime):
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if self.headers.get('Origin') and self.permitted():
            self.send_header('Access-Control-Allow-Origin', self.headers['Origin'])
            self.send_header('Vary', 'Origin')
        self.send_header('Connection', 'close')
        self.close_connection = True

    def reply(self, status, value):
        self.headers_for(status, 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps(value).encode())

    def do_OPTIONS(self):
        if not self.permitted():
            return self.reply(403, {'error': 'Origin or host not allowed.'})
        self.headers_for(204, 'text/plain')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
        self.end_headers()

    def do_GET(self):
        if self.path.split('?')[0].startswith('/admin'):
            return self.admin('GET')
        if not self.permitted():
            return self.reply(403, {'error': 'Origin or host not allowed.'})
        who = self.principal()
        if who is None:
            return self.reply(401, {'error': {'message': 'Missing or wrong bridge token.'}})
        if self.path == '/health':
            return self.reply(200, {'service': 'lm-translate-vertex', 'project': self.server.project, 'location': self.server.location})
        if self.path == '/v1/models':
            models = self.server.accounts.allowed_models(who) if self.server.accounts else list(MODELS)
            return self.reply(200, {'object': 'list', 'data': [{'id': m, 'object': 'model'} for m in models]})
        self.reply(404, {'error': 'Route not found.'})

    def admin(self, method):
        """The accounts page and its API. Only with --data-dir and a token file; the API needs the owner token."""
        accounts, path = self.server.accounts, self.path.split('?')[0].rstrip('/')
        if not accounts or not self.server.token:
            return self.reply(404, {'error': 'Accounts are off. Start the bridge with --data-dir and --token-file.'})
        if not self.permitted(admin=True):
            return self.reply(403, {'error': 'Origin or host not allowed.'})
        if method == 'GET' and path == '/admin':
            page = (pathlib.Path(__file__).resolve().parent / 'bridge_admin.html').read_bytes()
            self.headers_for(200, 'text/html; charset=utf-8')
            self.send_header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'")
            self.send_header('Referrer-Policy', 'no-referrer')
            self.end_headers()
            return self.wfile.write(page)
        if not path.startswith('/admin/api/'):
            return self.reply(404, {'error': 'Route not found.'})
        if not token_ok(self.headers.get('Authorization'), self.server.token):
            return self.reply(401, {'error': {'message': 'Missing or wrong owner token.'}})
        parts = path[len('/admin/api/'):].split('/')
        try:
            if method == 'GET' and parts == ['state']:
                return self.reply(200, {**accounts.state(), 'prices': PRICES, 'project': self.server.project, 'location': self.server.location})
            if method != 'POST' or parts[0] != 'users' or len(parts) > 3:
                return self.reply(404, {'error': 'Route not found.'})
            if self.headers.get_content_type() != 'application/json':
                return self.reply(415, {'error': 'Use application/json.'})
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 10000:
                return self.reply(413, {'error': 'Request too large.'})
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError('Send a JSON object.')
            if len(parts) == 1:
                uid, token = accounts.create(body)
                return self.reply(200, {'id': uid, 'token': token})
            if len(parts) == 2:
                accounts.update(parts[1], body)
                return self.reply(200, {'ok': True})
            if parts[2] == 'rotate':
                return self.reply(200, {'token': accounts.rotate(parts[1])})
            if parts[2] == 'delete':
                accounts.delete(parts[1])
                return self.reply(200, {'ok': True})
            self.reply(404, {'error': 'Route not found.'})
        except KeyError:
            self.reply(404, {'error': 'No such account.'})
        except (ValueError, TypeError) as error:
            self.reply(400, {'error': {'message': str(error)}})

    def do_POST(self):
        if self.path.split('?')[0].startswith('/admin'):
            return self.admin('POST')
        if not self.permitted():
            return self.reply(403, {'error': 'Origin or host not allowed.'})
        who = self.principal()
        if who is None:
            return self.reply(401, {'error': {'message': 'Missing or wrong bridge token.'}})
        if self.path != '/v1/chat/completions':
            return self.reply(404, {'error': 'Route not found.'})
        if self.headers.get_content_type() != 'application/json':
            return self.reply(415, {'error': 'Use application/json.'})
        started = False
        accounts, counted, alias, usage, ok = self.server.accounts, False, None, {}, False
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= MAX_BODY:
                return self.reply(413, {'error': 'Request must be between 1 byte and 20 MiB.'})
            body = json.loads(self.rfile.read(length))
            if body.get('stream') is not True:
                raise ValueError('This bridge requires stream:true.')
            model, payload = build_request(body)
            alias = body.get('model', 'gemini-3.6-flash-minimal')
            if accounts:
                # 403, not 429: the extension retries 429s, and a cap or a disallowed model will not clear by waiting.
                refused = accounts.begin(who, alias)
                if refused:
                    return self.reply(403, {'error': {'message': refused}})
                counted = True
            url = f'https://aiplatform.googleapis.com/v1/projects/{self.server.project}/locations/{self.server.location}/publishers/google/models/{model}:streamGenerateContent?alt=sse'
            with open_vertex(url, payload, self.server.credentials) as upstream:
                self.headers_for(200, 'text/event-stream')
                self.end_headers()
                started = True
                def send(value):
                    self.wfile.write(('data: ' + json.dumps(value) + '\n\n').encode())
                    self.wfile.flush()
                finish, blocked = None, None
                for raw in upstream:
                    if not raw.startswith(b'data:'):
                        continue
                    event = json.loads(raw[5:])
                    if event.get('error'):
                        raise RuntimeError('Vertex stream returned an error.')
                    usage = event.get('usageMetadata', usage)
                    blocked = event.get('promptFeedback', {}).get('blockReason', blocked)
                    for candidate in event.get('candidates', []):
                        finish = candidate.get('finishReason', finish)
                        for part in candidate.get('content', {}).get('parts', []):
                            if part.get('text') and not part.get('thought'):
                                send({'model': model, 'choices': [{'index': 0, 'delta': {'content': part['text']}, 'finish_reason': None}]})
                if finish not in ('STOP', 'MAX_TOKENS'):
                    raise RuntimeError(incomplete_message(blocked, finish))
                send({'model': model, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'length' if finish == 'MAX_TOKENS' else 'stop'}], 'usage': usage_openai(usage)})
                self.wfile.write(b'data: [DONE]\n\n')
                ok = True
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            if isinstance(error, urllib.error.HTTPError):
                # Provider errors contain diagnostics, never include our auth headers.
                detail = error.read().decode(errors='replace')[:1000]
                message = f'Vertex HTTP {error.code}: {detail}'
            else:
                message = str(error)
            try:
                if started:
                    self.wfile.write(('data: ' + json.dumps({'error': {'message': message}}) + '\n\n').encode())
                else:
                    self.reply(400 if isinstance(error, (ValueError, KeyError, TypeError)) else 502, {'error': {'message': message}})
            except (BrokenPipeError, ConnectionResetError):
                pass
        finally:
            if counted:
                accounts.finish(who, alias, usage_openai(usage) if usage else None, ok)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--project', default='buoyant-program-477612-e3')
    parser.add_argument('--location', default='us')
    parser.add_argument('--port', type=int, default=8001)
    parser.add_argument('--allow-host', action='append', default=[], metavar='HOST[:PORT]',
                        help='extra Host header to accept, e.g. the tailscale serve name (repeatable)')
    parser.add_argument('--token-file', help='require Authorization: Bearer <token>, read from this file')
    parser.add_argument('--data-dir', help='turn on friend accounts and the /admin page; accounts and usage counts '
                        'are kept in this folder (needs --token-file, whose token becomes the owner token)')
    parser.add_argument('--auth', choices=('adc', 'gcloud-user'), default='adc',
                        help='Google credentials: application-default login (default) or the gcloud CLI account')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-z0-9-]+', args.project) or args.location not in ('us', 'eu', 'global'):
        parser.error('Use a valid project ID and us/eu/global location.')
    ThreadingHTTPServer.request_queue_size = 64  # the default backlog of 5 refuses parallel page requests
    server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    server.project, server.location = args.project, args.location
    server.credentials = Credentials(args.auth)
    server.extra_hosts = set(args.allow_host)
    server.token = None
    if args.token_file:
        with open(args.token_file, encoding='utf-8') as f:
            server.token = f.read().strip()
        if len(server.token) < 16:
            parser.error('The bridge token must be at least 16 characters.')
    server.accounts = None
    if args.data_dir:
        if not server.token:
            parser.error('--data-dir needs --token-file: the owner token protects the admin page.')
        server.accounts = Accounts(args.data_dir, MODELS)
    print(f'Vertex bridge on 127.0.0.1:{args.port}; project={args.project}; location={args.location}'
          + ('; friend accounts on, admin page at /admin' if server.accounts else ''), flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
