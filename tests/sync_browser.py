"""Two-device sync test in a real browser against a fake Dropbox.

The fake mimics the Dropbox endpoints the app uses (rev checks, conflict
errors, change cursors). It tests the app's wiring, not Dropbox itself.

Build first:  VITE_DROPBOX_APP_KEY=testkey npx vite build --outDir /tmp/testbuild/notes_app
Serve:        python3 -m http.server 4174 --directory /tmp/testbuild
Run:          python3 tests/sync_browser.py
"""
import json, sys, time
from playwright.sync_api import sync_playwright

URL = 'http://localhost:4174/notes_app/'
problems = []

def check(cond, msg):
    print(('OK   ' if cond else 'FAIL ') + msg)
    if not cond:
        problems.append(msg)

class FakeDropbox:
    def __init__(self):
        self.files = {}   # path -> (text, rev)
        self.log = []     # (seq, path)
        self.seq = 0
        self.n = 0
        self.offline = False
        self.noscope = False

    def change(self, path):
        self.seq += 1
        self.log.append((self.seq, path))

    def entries_all(self):
        return [{'.tag': 'file', 'path_lower': p, 'rev': r} for p, (t, r) in self.files.items() if p.startswith('/notes/')]

    def entries_since(self, cur):
        paths = {p for s, p in self.log if s > cur and p.startswith('/notes/')}
        out = []
        for p in paths:
            if p in self.files:
                out.append({'.tag': 'file', 'path_lower': p, 'rev': self.files[p][1]})
            else:
                out.append({'.tag': 'deleted', 'path_lower': p})
        return out

    def handle(self, route):
        req = route.request
        cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
                'Access-Control-Expose-Headers': 'Dropbox-API-Result', 'Access-Control-Allow-Methods': 'POST'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        if self.offline:
            return route.abort('internetdisconnected')
        url = req.url
        ep = url.split('.com/2/')[-1]
        if self.noscope and 'files/download' in url:
            return route.fulfill(status=400, headers=cors, body='Error in call to API function "files/download": Your app is not permitted to access this endpoint because it does not have the required scope \'files.content.read\'.')
        def ok(obj, extra=None):
            h = dict(cors, **{'Content-Type': 'application/json'}, **(extra or {}))
            route.fulfill(status=200, headers=h, body=json.dumps(obj))
        def err(summary):
            route.fulfill(status=409, headers=dict(cors, **{'Content-Type': 'application/json'}), body=json.dumps({'error_summary': summary}))
        if 'notify.dropboxapi.com' in url:
            return ok({'changes': False, 'backoff': 60})
        if 'content.dropboxapi.com' in url:
            arg = json.loads(req.headers['dropbox-api-arg'])
            path = arg['path'].lower()
            if ep == 'files/download':
                if path not in self.files:
                    return err('path/not_found/..')
                text, rev = self.files[path]
                return route.fulfill(status=200, headers=dict(cors, **{'Dropbox-API-Result': json.dumps({'rev': rev}), 'Content-Type': 'application/octet-stream'}), body=text.encode())
            if ep == 'files/upload':
                body = req.post_data_buffer.decode()
                mode = arg['mode']
                cur = self.files.get(path)
                if mode['.tag'] == 'update' and (not cur or cur[1] != mode['update']):
                    return err('path/conflict/file/..')
                if mode['.tag'] == 'add' and cur:
                    if not arg.get('autorename'):
                        return err('path/conflict/file/..')
                    i = 2
                    while path.replace('.txt', f' ({i}).txt') in self.files:
                        i += 1
                    path = path.replace('.txt', f' ({i}).txt')
                self.n += 1
                rev = f'rev{self.n:04d}'
                self.files[path] = (body, rev)
                self.change(path)
                return ok({'rev': rev, 'path_lower': path})
        body = json.loads(req.post_data or 'null')
        if ep == 'files/list_folder':
            return ok({'entries': self.entries_all(), 'cursor': str(self.seq), 'has_more': False})
        if ep == 'files/list_folder/continue':
            return ok({'entries': self.entries_since(int(body['cursor'])), 'cursor': str(self.seq), 'has_more': False})
        if ep == 'files/create_folder_v2':
            return ok({})
        if ep == 'files/delete_v2':
            p = body['path'].lower()
            if p not in self.files:
                return err('path_lookup/not_found/')
            if body.get('parent_rev') and self.files[p][1] != body['parent_rev']:
                return err('path_lookup/conflict/')
            del self.files[p]
            self.change(p)
            return ok({})
        if ep == 'users/get_current_account':
            return ok({'email': 'test@example.com'})
        return route.fulfill(status=400, headers=cors, body='unknown endpoint ' + ep)

    def note_text(self, title):
        for p, (t, r) in self.files.items():
            if p.startswith('/notes/') and t.split('\n---\n', 1)[1].startswith(title):
                return t.split('\n---\n', 1)[1]
        return None

    def history_texts(self):
        return [t.split('\n---\n', 1)[1] for p, (t, r) in self.files.items() if p.startswith('/history/')]

fake = FakeDropbox()

SET_KV = """([k, v]) => new Promise((res, rej) => { const q = indexedDB.open('notes_app');
  q.onsuccess = () => { const t = q.result.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => { q.result.close(); res(); }; t.onerror = rej; }; })"""

def device(browser, name, **ctx):
    c = browser.new_context(service_workers='block', **ctx)
    c.route('https://api.dropboxapi.com/**', fake.handle)
    c.route('https://content.dropboxapi.com/**', fake.handle)
    c.route('https://notify.dropboxapi.com/**', fake.handle)
    p = c.new_page()
    p.on('pageerror', lambda e: print('PAGE ERROR', name, e))
    p.on('console', lambda m: m.type in ('error', 'warning') and print('CONSOLE', name, m.text))
    p.goto(URL); p.wait_for_selector('#noteList', state='attached')
    p.evaluate(SET_KV, ['dropboxTokens', {'access': 'tok', 'expiresAt': 9e15, 'refresh': 'r'}])
    p.evaluate(SET_KV, ['deviceName', name])
    p.reload(); p.wait_for_selector('#noteList', state='attached')
    return p

def wait_state(p, states=('idle',), timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        if p.get_attribute('#syncButton', 'data-state') in states:
            return True
        time.sleep(0.2)
    return False

def type_new(p, text):
    p.click('#newButton')
    p.wait_for_function("document.activeElement && document.activeElement.classList.contains('cm-content')")
    p.keyboard.type(text)

def open_note(p, title):
    p.locator('.note-row', has_text=title).first.click(); time.sleep(0.3)

def replace_text(p, text):
    p.evaluate("t => { const v = window.__notesEditorView; v.dispatch({changes: {from: 0, to: v.state.doc.length, insert: t}}); }", text)

def editor_text(p):
    return p.evaluate('() => window.__notesEditorView.state.doc.toString()')

def sync_now(p):
    p.click('#syncButton'); p.click('#syncNow'); time.sleep(0.3)
    return wait_state(p)

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    A = device(b, 'Laptop', viewport={'width': 1200, 'height': 800})
    check(wait_state(A), 'A connects and syncs (empty)')
    type_new(A, 'Alpha\nfirst note')
    time.sleep(3.5); wait_state(A)
    check(fake.note_text('Alpha') == 'Alpha\nfirst note', 'A uploads a new note after typing stops')
    A.locator('.note-row.selected').click(); time.sleep(0.5); wait_state(A)
    check(A.text_content('#saveState') == 'Saved · in Dropbox', f'editor bar says the note is in Dropbox ({A.text_content("#saveState")!r})')
    A.screenshot(path='/home/claude/shots/saved-sign.png')

    B = device(b, 'iPhone', viewport={'width': 1200, 'height': 800})
    check(wait_state(B), 'B connects and syncs')
    check(B.locator('.note-row', has_text='Alpha').count() == 1, 'B receives the note from A')
    devs = json.loads(fake.files['/devices.json'][0])['devices']
    check([d['name'] for d in devs] == ['Laptop', 'iPhone'], f'devices registered in order {[d["name"] for d in devs]}')

    # Both edit the same note while offline
    fake.offline = True
    open_note(A, 'Alpha'); replace_text(A, 'Alpha\nedited on laptop')
    open_note(B, 'Alpha'); replace_text(B, 'Alpha\nedited on iPhone')
    time.sleep(3.5)
    check(wait_state(A, ('offline',)) and wait_state(B, ('offline',)), 'both show offline')
    check(A.locator('#noteList.show-dirty .note-row.dirty').count() == 1, 'unsynced note is marked in the list')
    fake.offline = False
    check(sync_now(B), 'B syncs first')
    check(sync_now(A), 'A syncs: conflict resolved')
    check(sync_now(B), 'B syncs again')
    check(fake.note_text('Alpha') == 'Alpha\nedited on laptop', 'Laptop (higher priority) wins')
    check(editor_text(B) == 'Alpha\nedited on laptop', 'iPhone shows the winning text in the open editor')
    check('Alpha\nedited on iPhone' in fake.history_texts(), 'iPhone version kept in Dropbox history')
    toast = A.text_content('#toast')
    print('  toast on A:', toast)

    # Change ranking on B: iPhone first
    B.click('#menuButton'); B.click('#settingsButton'); time.sleep(0.3)
    B.locator('#deviceList li', has_text='iPhone').locator('button', has_text='↑').click()
    for _ in range(25):
        devs = json.loads(fake.files['/devices.json'][0])['devices']
        if devs[0]['name'] == 'iPhone':
            break
        B.wait_for_timeout(200)  # lets Playwright serve the fake Dropbox meanwhile
    print('  devices now:', [d['name'] for d in devs], '| list shown:', B.eval_on_selector_all('#deviceList li span', 'e => e.map(x => x.textContent)'), '| toast:', B.text_content('#toast'))
    check([d['name'] for d in devs] == ['iPhone', 'Laptop'], 'ranking changed from settings')
    B.click('#settingsClose')

    fake.offline = True
    open_note(A, 'Alpha'); replace_text(A, 'Alpha\nlaptop again')
    open_note(B, 'Alpha'); replace_text(B, 'Alpha\niphone again')
    time.sleep(3.5)
    fake.offline = False
    sync_now(A); sync_now(B); sync_now(A)
    check(fake.note_text('Alpha') == 'Alpha\niphone again', 'with the new ranking the iPhone wins')
    check(editor_text(A) == 'Alpha\niphone again', 'laptop editor updated')
    check('Alpha\nlaptop again' in fake.history_texts(), 'laptop version kept in history')

    # Pin on one device shows on the other
    A.locator('.note-row', has_text='Alpha').locator('.pin-toggle').click()
    time.sleep(3.5); wait_state(A); sync_now(B)
    check(B.locator('.note-row.pinned', has_text='Alpha').count() == 1, 'pin travels to the other device')

    # Trash, then delete forever on A; B loses it too
    open_note(A, 'Alpha'); A.click('#trashButton'); time.sleep(0.5)
    A.click('#menuButton'); A.click('[data-view=trash]'); time.sleep(0.3)
    open_note(A, 'Alpha')
    A.on('dialog', lambda d: d.accept())
    A.click('#deleteForeverButton'); time.sleep(3.5); wait_state(A)
    check(fake.note_text('Alpha') is None, 'permanent delete removes the Dropbox file')
    sync_now(B)
    check(B.locator('.note-row', has_text='Alpha').count() == 0, 'and the note disappears on the other device')

    # Missing Dropbox permission: clear message and a Reconnect button
    fake.noscope = True
    B.click('#syncButton'); B.click('#syncNow'); time.sleep(1)
    check(B.get_attribute('#syncButton', 'data-state') == 'signin', 'missing permission shows as sign-in problem')
    B.click('#syncButton'); time.sleep(0.3)
    check(B.locator('#syncReconnect').is_visible() and 'files.content.read' in B.text_content('#syncMenuBody'), 'menu names the permission and offers Reconnect')
    B.screenshot(path='/home/claude/shots/sync-noscope.png')
    B.click('#listPane .sortbar', force=True)
    fake.noscope = False

    A.screenshot(path='/home/claude/shots/sync-a.png')
    B.click('#syncButton'); time.sleep(0.3)
    B.screenshot(path='/home/claude/shots/sync-b-menu.png')
    b.close()

print('\n%d problem(s)' % len(problems))
sys.exit(1 if problems else 0)
