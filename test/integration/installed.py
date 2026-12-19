"""Test a packaged VSIX in an isolated Linux Xvfb with xdotool and Pillow.

Usage: python3 test/integration/installed.py CODE VSIX [--setup|--setup-auth]
Set DSPARK_ISOLATED_X11=1 on a dedicated empty display. Set
DSPARK_TEST_DEFAULT_LAYOUT=1 for 1340x840 mouse checks at default zoom.
"""
import argparse
import hashlib
import json
import os
import secrets
import subprocess
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import ImageGrab

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('code', type=Path)
parser.add_argument('vsix', type=Path)
options = parser.add_mutually_exclusive_group()
options.add_argument('--setup', action='store_true')
options.add_argument('--setup-auth', action='store_true')
args = parser.parse_args()
if not os.environ.get('DISPLAY') or os.environ.get('DSPARK_ISOLATED_X11') != '1':
    parser.error('A dedicated Xvfb is required')
if not __debug__:
    parser.error('Run this test without Python optimization')
code, vsix = args.code.resolve(), args.vsix.resolve()
if not code.is_file() or not vsix.is_file():
    parser.error('Both the VS Code executable and the VSIX are required')
challenge = secrets.token_hex(18) if args.setup_auth else None
mouse = os.environ.get('DSPARK_TEST_DEFAULT_LAYOUT') == '1'
first, edit, inline, refreshed = 'dev-foo', 'example-002', 'vendor/code-small:latest', 'team/quick-1'
events = []


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, event, data, status=200, sse=False):
        events.append(event)
        raw = (data if sse else json.dumps(data)).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'text/event-stream' if sse else 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path != '/v1/models':
            return self.reply('unexpected-get', {}, 404)
        auth = self.headers.get('Authorization')
        if challenge and auth is None:
            return self.reply('unauthorized', {}, 401)
        if auth != ('Bearer ' + challenge if challenge else None):
            return self.reply('invalid-auth', {}, 403)
        # Only the second sync can introduce the model selected after restart.
        ids = [first, edit, inline] + ([refreshed] if 'models' in events else [])
        self.reply('models', {'data': [{'id': name} for name in ids]})

    def do_POST(self):
        if self.path != '/v1/chat/completions' or 'Authorization' in self.headers:
            return self.reply('unexpected-post', {}, 400)
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
        messages = body.get('messages', [])
        if (body.get('model') != inline or body.get('stream') is not True
                or [m['role'] for m in messages] != ['system', 'user']):
            return self.reply('invalid-chat', {}, 400)
        prompt = messages[-1]['content']
        if 'assert add(1, 2) == 3' in prompt:
            event = 'probe'
        elif 'return a + b' in prompt:
            # Some VS Code versions request more text after accepting the suggestion.
            return self.reply('continuation', 'data: [DONE]\n\n', sse=True)
        elif 'return ' in prompt:
            event = 'inline'
        else:
            return self.reply('invalid-prompt', {}, 400)
        chunks = [
            {'delta': {'role': 'assistant'}},
            {'delta': {'content': 'a +'}},
            {'delta': {'content': ' b'}},
            {'delta': {}, 'finish_reason': 'stop'},
        ]
        payload = ''.join('data: ' + json.dumps({'choices': [item]}) + '\n\n' for item in chunks)
        self.reply(event, payload + 'data: [DONE]\n\n', sse=True)


server = ThreadingHTTPServer(('127.0.0.1', 0), Mock)
url = f'http://127.0.0.1:{server.server_port}/v1'
base = Path(tempfile.mkdtemp(prefix='trial-', dir=os.environ.get('DSPARK_TEST_DIR')))
profile, extensions, root, home = (base / part for part in ('user', 'extensions', 'repo', 'home'))
for path in (profile / 'User', extensions, root, home):
    path.mkdir(parents=True)
env = dict(os.environ, HOME=str(home), XDG_CONFIG_HOME=str(home / '.config'), XDG_CACHE_HOME=str(home / '.cache'))
env.pop('VSCODE_IPC_HOOK_CLI', None)
dirs = ['--user-data-dir=' + str(profile), '--extensions-dir=' + str(extensions)]
settings = {
    'github.copilot.enable': {'*': True, 'python': False, 'markdown': False},
    'window.dialogStyle': 'custom',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': False,
    'editor.inlineSuggest.enabled': True,
    'editor.quickSuggestions': {'comments': 'off', 'strings': 'off', 'other': 'off'},
    'editor.suggestOnTriggerCharacters': False,
    'editor.minimap.enabled': False,
    'editor.fontSize': 20,
    'telemetry.telemetryLevel': 'off',
    'extensions.autoCheckUpdates': False,
    'extensions.autoUpdate': 'off',
    'extensions.ignoreRecommendations': True,
    'update.mode': 'none',
    'window.restoreWindows': 'none',
    'chat.disableAIFeatures': True,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'security.workspace.trust.enabled': False,
    'git.enabled': False,
    'files.hotExit': 'off',
    'workbench.localHistory.enabled': False,
}
setup = args.setup or args.setup_auth
preferences = profile / 'User/settings.json'
initial = {} if setup else {'dspark.config': {'baseUrl': url, 'model': first}}
preferences.write_text(json.dumps({**settings, **initial}))
keys = ['dspark.settings', 'workbench.action.quit', 'dspark.selectNextModel',
        'dspark.selectModel', 'dspark.syncModels', 'dspark.probe']
(profile / 'User/keybindings.json').write_text(json.dumps([
    {'key': f'ctrl+shift+{i}', 'command': command} for i, command in enumerate(keys, 4)
]))
file = root / 'sample.py'
source = 'def add(a, b):\n    return'
file.write_text(source)
print(base, hashlib.sha256(vsix.read_bytes()).hexdigest(), flush=True)


def run(*cmd, input=None, check=True):
    return subprocess.run(cmd, env=env, check=check, input=input, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=65).stdout


def press(*keys):
    run('xdotool', 'key', '--clearmodifiers', *keys)


def enter(text):
    run('xdotool', 'type', '--clearmodifiers', '--delay', '25', '--file', '-', input=text)
    time.sleep(.4)
    press('Return')


def click(x, y):
    run('xdotool', 'mousemove', str(x), str(y), 'click', '1', 'mousemove', '920', '640')


def waitfor(test, msg, timeout=8):
    start = time.monotonic()
    while not test():
        if time.monotonic() - start > timeout:
            raise RuntimeError(msg)
        time.sleep(.1)
    print(msg, 'ok', flush=True)


def capture(name):
    time.sleep(.8)
    ImageGrab.grab(xdisplay=os.environ['DISPLAY']).save(base / (name + '.png'))


def config():
    try:
        data = json.loads(preferences.read_text())
    except (ValueError, OSError):
        return {}
    assert all(data.get(key) == value for key, value in settings.items())
    assert not challenge or challenge not in preferences.read_text()
    obj = data.get('dspark.config', {})
    assert obj.get('baseUrl') == url and 'apiKey' not in obj
    return obj


def windows():
    return run('xdotool', 'search', '--onlyvisible', '--class', 'code', check=False).split()


def open_picker():
    if mouse:
        click(1260, 822)
    else:
        press('ctrl+shift+7')


def install():
    run(code.parent / 'bin/code', *dirs, '--install-extension', vsix, '--force')
    with zipfile.ZipFile(vsix) as archive:
        assert archive.testzip() is None
        manifest = json.loads(archive.read('extension/package.json'))
        folder = f"{manifest['publisher']}.{manifest['name']}-{manifest['version']}"
        dest = extensions / folder.lower()
        for name in archive.namelist():
            if not name.startswith('extension/') or name.endswith('/'):
                continue
            installed = (dest / name[len('extension/'):]).read_bytes()
            if name == 'extension/package.json':
                actual = json.loads(installed)
                actual.pop('__metadata', None)
                assert actual == manifest
            else:
                assert installed == archive.read(name)
        print('installed-files', dest, 'ok', flush=True)


def launch():
    global process
    flags = ['--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates',
             '--disable-telemetry', '--ozone-platform=x11', '--disable-renderer-backgrounding',
             '--disable-gpu', '--password-store=basic', '--new-window']
    process = subprocess.Popen([code, *dirs, *flags, root, file], env=env, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL)
    waitfor(windows, 'visible', 15)
    time.sleep(8)
    run('xdotool', 'windowfocus', '--sync', windows()[-1])
    press('Escape', 'Escape')
    time.sleep(.5)


def configure():
    open_picker()
    capture('address')
    enter(url)
    if challenge:
        waitfor(lambda: 'unauthorized' in events, 'anonymous-denied')
        capture('require-auth')
        press('Return')
        capture('key-prompt')
        enter(challenge)
    waitfor(lambda: 'models' in events, 'first-sync')
    capture('picker')
    press('Return')
    time.sleep(1)
    assert config() == dict(baseUrl=url, model=first)
    press('ctrl+shift+4')
    time.sleep(.8)
    capture('settings')
    assert events == (['unauthorized', 'models'] if challenge else ['models'])


def exercise():
    assert config() == initial['dspark.config']
    open_picker()
    waitfor(lambda: 'models' in events, 'first-sync')
    capture('picker')
    if mouse:
        click(487, 128)  # Third model in the single-line picker.
    else:
        enter('small')
    waitfor(lambda: config().get('model') == inline, 'selected-custom-id')
    time.sleep(.6)
    open_picker()
    capture('cached')
    assert events == ['models']
    if mouse:
        click(957, 21)
    else:
        press('Escape')
        time.sleep(.4)
        press('ctrl+shift+8')
    waitfor(lambda: events.count('models') == 2, 'manual-sync')
    capture('refreshed')
    press('Down', 'Escape')
    time.sleep(.6)
    assert config().get('model') == inline and events == ['models', 'models']
    press('ctrl+shift+9')
    waitfor(lambda: 'probe' in events, 'chat-probe')
    capture('probe')
    press('Escape', 'ctrl+1')
    time.sleep(.5)
    if mouse:
        click(660, 130)
    press('ctrl+End', 'space')
    waitfor(lambda: 'inline' in events, 'chat-inline')
    capture('installed')
    press('Tab')
    time.sleep(.5)
    press('ctrl+s')
    waitfor(lambda: file.read_text() == source + ' a + b', 'saved-tab')
    time.sleep(.8)
    assert [e for e in events if e != 'continuation'] == ['models', 'models', 'probe', 'inline']
    before = events.copy()
    press('ctrl+shift+6')
    capture('next-model')
    enter(edit)
    waitfor(lambda: config().get('nextEdit', {}).get('model') == edit, 'selected-edit-id')
    time.sleep(.6)
    assert events == before and config().get('model') == inline
    press('ctrl+shift+5')
    process.wait(timeout=20)
    waitfor(lambda: not windows(), 'quit')
    launch()
    assert events == before and config().get('model') == inline
    open_picker()
    capture('history')
    enter('quick')
    waitfor(lambda: config().get('model') == refreshed, 'offline-history-after-restart')
    time.sleep(.8)
    assert events == before
    press('ctrl+shift+8')
    waitfor(lambda: events.count('models') == 3, 'sync-command')
    capture('synced')
    press('Escape')
    time.sleep(.6)
    assert config() == {'baseUrl': url, 'model': refreshed, 'nextEdit': {'model': edit}}
    assert events == before + ['models']


process = None
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    if windows():
        raise RuntimeError('Display already has a running editor')
    install()
    launch()
    assert not events
    if setup:
        configure()
    else:
        exercise()
    print('PASS', events)
except Exception:
    if process and process.poll() is None:
        capture('failure')
    print('FAIL', events, flush=True)
    raise
finally:
    if process and process.poll() is None:
        process.terminate()
    server.shutdown()
    server.server_close()
