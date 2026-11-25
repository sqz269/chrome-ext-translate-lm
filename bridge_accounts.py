"""Friend accounts for the Vertex bridge: per-person tokens, model allowlists, daily caps and usage counts.

Used only when the bridge runs with --data-dir. Two JSON files live there:
  accounts.json  who may use the bridge. Tokens are stored as SHA-256 hashes; a token is shown once, when made.
  usage.json     per UTC day and per account: request and token counts per model. Never any request content.
No third-party packages.
"""
import hashlib
import hmac
import json
import os
import pathlib
import secrets
import threading
import time

KEEP_DAYS = 60
OWNER = 'owner'   # the bridge's own token: unlimited, and the only one that may open the admin page


def hash_token(token):
    return hashlib.sha256(token.encode()).hexdigest()


def today():
    return time.strftime('%Y-%m-%d', time.gmtime())


class Accounts:
    def __init__(self, data_dir, models):
        self.dir = pathlib.Path(data_dir)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.models = list(models)
        self.lock = threading.Lock()
        self.users = self._load('accounts.json').get('users', {})
        self.usage = self._load('usage.json')

    def _load(self, name):
        path = self.dir / name
        return json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}

    def _save(self, name, value):
        path = self.dir / name
        tmp = path.with_suffix('.tmp')
        tmp.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding='utf-8')
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)

    # ── accounts ──────────────────────────────────────────────────────────────
    def _clean(self, fields, partial=False):
        out = {}
        if 'name' in fields or not partial:
            name = ' '.join(str(fields.get('name', '')).split())
            if not 1 <= len(name) <= 40:
                raise ValueError('Name must be 1 to 40 characters.')
            out['name'] = name
        if 'models' in fields or not partial:
            models = fields.get('models')
            if models is not None:
                if not isinstance(models, list) or not models or any(m not in self.models for m in models):
                    raise ValueError('Models must be a non-empty list of bridge model names, or null for all.')
                models = [m for m in self.models if m in models]
            out['models'] = models
        if 'daily_requests' in fields or not partial:
            cap = fields.get('daily_requests')
            if cap is not None and (isinstance(cap, bool) or not isinstance(cap, int) or not 1 <= cap <= 100000):
                raise ValueError('Daily limit must be a whole number from 1 to 100000, or null for none.')
            out['daily_requests'] = cap
        if 'disabled' in fields:
            if not isinstance(fields['disabled'], bool):
                raise ValueError('disabled must be true or false.')
            out['disabled'] = fields['disabled']
        return out

    def create(self, fields):
        """-> (id, token). The token is returned here and never again."""
        with self.lock:
            user = self._clean(fields)
            if len(self.users) >= 200:
                raise ValueError('Too many accounts.')
            uid, token = secrets.token_hex(4), 'lmt_' + secrets.token_urlsafe(32)
            self.users[uid] = {**user, 'disabled': False, 'token_sha256': hash_token(token), 'created': today()}
            self._save('accounts.json', {'users': self.users})
            return uid, token

    def update(self, uid, fields):
        with self.lock:
            if uid not in self.users:
                raise KeyError(uid)
            self.users[uid].update(self._clean(fields, partial=True))
            self._save('accounts.json', {'users': self.users})

    def rotate(self, uid):
        with self.lock:
            if uid not in self.users:
                raise KeyError(uid)
            token = 'lmt_' + secrets.token_urlsafe(32)
            self.users[uid]['token_sha256'] = hash_token(token)
            self._save('accounts.json', {'users': self.users})
            return token

    def delete(self, uid):
        with self.lock:
            if uid not in self.users:
                raise KeyError(uid)
            del self.users[uid]
            self._save('accounts.json', {'users': self.users})

    def find(self, token):
        """-> account id for a friend's token, or None. Compares against every hash in constant time."""
        digest, found = hash_token(token), None
        with self.lock:
            for uid, user in self.users.items():
                if hmac.compare_digest(digest, user['token_sha256']):
                    found = uid
        return found

    # ── use ───────────────────────────────────────────────────────────────────
    def _row(self, uid):
        day = self.usage.setdefault(today(), {})
        return day.setdefault(uid, {'requests': 0, 'refused': 0, 'failed': 0, 'models': {}})

    def begin(self, uid, model):
        """Count one request against the account. -> None, or the reason it is refused."""
        with self.lock:
            row = self._row(uid)
            reason = None
            if uid != OWNER:
                user = self.users.get(uid)
                if user is None or user.get('disabled'):
                    reason = 'This bridge account is switched off. Ask the owner.'
                elif user['models'] is not None and model not in user['models']:
                    reason = f"This bridge account may not use {model}. Allowed: {', '.join(user['models'])}."
                elif user['daily_requests'] is not None and row['requests'] >= user['daily_requests']:
                    reason = f"Daily limit reached ({user['daily_requests']} requests). It resets at 00:00 UTC."
            if reason:
                row['refused'] += 1
            else:
                row['requests'] += 1
                row['models'].setdefault(model, {'requests': 0, 'prompt_tokens': 0, 'completion_tokens': 0})['requests'] += 1
            for old in sorted(self.usage)[:-KEEP_DAYS]:
                del self.usage[old]
            self._save('usage.json', self.usage)
            return reason

    def finish(self, uid, model, usage, ok):
        with self.lock:
            row = self._row(uid)
            if not ok:
                row['failed'] += 1
            m = row['models'].setdefault(model, {'requests': 0, 'prompt_tokens': 0, 'completion_tokens': 0})
            m['prompt_tokens'] += int((usage or {}).get('prompt_tokens') or 0)
            m['completion_tokens'] += int((usage or {}).get('completion_tokens') or 0)
            self._save('usage.json', self.usage)

    def allowed_models(self, uid):
        with self.lock:
            user = self.users.get(uid)
            return list(self.models) if uid == OWNER or not user or user['models'] is None else list(user['models'])

    def state(self):
        """Everything the admin page shows. No token hashes."""
        with self.lock:
            users = [{'id': uid, **{k: v for k, v in user.items() if k != 'token_sha256'}} for uid, user in self.users.items()]
            return {'today': today(), 'models': list(self.models), 'users': users,
                    'usage': json.loads(json.dumps(self.usage))}
