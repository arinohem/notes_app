import re, sys, time
from playwright.sync_api import sync_playwright

URL = 'http://localhost:4173/notes_app/'
OUT = '/home/claude/shots/'
problems = []

def check(cond, msg):
    print(('OK   ' if cond else 'FAIL ') + msg)
    if not cond:
        problems.append(msg)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = b.new_context(viewport={'width': 1280, 'height': 800})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: m.type == 'error' and errors.append(m.text))
    page.goto(URL); page.wait_for_selector('#noteList')

    def new_note(text):
        page.click('#newButton')
        page.wait_for_function("document.activeElement && document.activeElement.classList.contains('cm-content')")
        page.keyboard.type(text) if len(text) < 300 else page.evaluate(
            "t => { const v = window.__notesEditorView; v.dispatch({changes:{from:0,insert:t}}); }", text)
        time.sleep(0.6)

    new_note('Shopping\nmilk, eggs')
    new_note('Links\nSee https://www.mechon-mamre.org/i/t/t0.htm and www.alhatorah.org.\nשלום עולם — Hebrew line\nBack to Latin')
    long = 'Long note\n' + '\n'.join(f'Line {i}: lorem ipsum dolor sit amet, consectetur adipiscing elit.' for i in range(1, 301))
    new_note(long)
    new_note('Zeta note\nlast')

    titles = page.eval_on_selector_all('.note-title', 'els => els.map(e => e.textContent)')
    check(titles[0] == 'Zeta note', f'newest first: {titles}')

    # Pin "Shopping" -> goes to top
    row = page.locator('.note-row', has_text='Shopping')
    row.locator('.pin-toggle').click()
    titles = page.eval_on_selector_all('.note-title', 'els => els.map(e => e.textContent)')
    check(titles[0] == 'Shopping', f'pinned on top: {titles}')

    # Links and direction
    page.locator('.note-row', has_text='Links').click(); time.sleep(0.3)
    check(page.locator('.cm-link').count() == 2, f'two links detected ({page.locator(".cm-link").count()})')
    check(page.locator('.cm-link').first.get_attribute('data-url') == 'https://www.mechon-mamre.org/i/t/t0.htm', 'link URL correct')
    check(page.locator('.cm-link').nth(1).get_attribute('data-url') == 'https://www.alhatorah.org', 'trailing period dropped, www. gets https')
    dirs = page.eval_on_selector_all('.cm-line', 'els => els.map(e => e.getAttribute("dir"))')
    check(dirs == ['ltr', 'ltr', 'rtl', 'ltr'], f'per-line direction {dirs}')
    page.locator('.cm-link').first.click(); time.sleep(0.3)
    check(page.locator('#linkButton').is_visible(), 'Open link button appears when cursor is in a link')
    page.screenshot(path=OUT + 'desktop-links.png')

    # Resume position
    page.locator('.note-row', has_text='Long note').click(); time.sleep(0.3)
    page.evaluate("""() => { const v = window.__notesEditorView;
        const pos = v.state.doc.line(201).from + 5; v.dispatch({selection:{anchor:pos}, scrollIntoView:true}); v.focus(); }""")
    time.sleep(0.3)
    page.mouse.wheel(0, 0); time.sleep(0.8)
    def top_line():
        return page.evaluate("""() => { const v = window.__notesEditorView;
            const s = v.scrollDOM.getBoundingClientRect(); const c = v.contentDOM.getBoundingClientRect();
            const p = v.posAtCoords({x: c.left + c.width/2, y: s.top + 2}, false); return v.state.doc.lineAt(p).number; }""")
    def cursor_line():
        return page.evaluate("() => { const v = window.__notesEditorView; return v.state.doc.lineAt(v.state.selection.main.head).number; }")
    before_top, before_cur = top_line(), cursor_line()
    print('  before: top line', before_top, 'cursor line', before_cur)
    page.locator('.note-row', has_text='Zeta').click(); time.sleep(0.4)
    page.locator('.note-row', has_text='Long note').click(); time.sleep(0.6)
    t, c = top_line(), cursor_line()
    check(abs(t - before_top) <= 1 and c == before_cur, f'position kept after switching notes (top {t}, cursor {c})')
    page.reload(); page.wait_for_selector('.cm-content'); time.sleep(1)
    t, c = top_line(), cursor_line()
    check(abs(t - before_top) <= 1 and c == before_cur, f'last note reopened at same place after reload (top {t}, cursor {c})')
    page.screenshot(path=OUT + 'desktop-resume.png')

    # Clicking rows: another note opens without the cursor; the open note's
    # own row ends editing (saved, cursor released, undo history kept).
    focused = lambda: page.evaluate("() => document.activeElement && document.activeElement.classList.contains('cm-content')")
    page.locator('.note-row', has_text='Zeta').click(); time.sleep(0.4)
    check(not focused(), 'another note opens without the editing cursor')
    page.click('.cm-content'); page.keyboard.press('End'); page.keyboard.type(' plus'); time.sleep(0.1)
    check(page.text_content('#saveState') == 'Saving…', f'shows Saving… while typing ({page.text_content("#saveState")!r})')
    page.locator('.note-row.selected').click(); time.sleep(0.6)
    check(not focused(), 'clicking the open note row releases the cursor')
    check(page.text_content('#saveState') == 'Saved', f'shows Saved ({page.text_content("#saveState")!r})')
    saved = page.evaluate("() => new Promise(r => { const q = indexedDB.open('notes_app'); q.onsuccess = () => { const t = q.result.transaction('notes').objectStore('notes').getAll(); t.onsuccess = () => r(t.result.find(n => n.content.startsWith('Zeta')).content); }; })")
    check(saved.endswith(' plus'), f'edit stored on the device ({saved!r})')
    page.click('.cm-content'); page.keyboard.press('Control+z'); time.sleep(0.3)
    check(not page.evaluate('() => window.__notesEditorView.state.doc.toString()').endswith(' plus'), 'undo still works after clicking the row')

    # Desktop: + while typing in a note starts a new one at once
    page.locator('.note-row', has_text='Shopping').click(); page.click('.cm-content'); page.keyboard.press('End')
    page.keyboard.type(' bread'); page.click('#newButton'); page.keyboard.type('Quick note')
    time.sleep(0.8)
    check(page.locator('.note-row', has_text='Quick note').count() == 1 and 'bread' in page.locator('.note-row', has_text='Shopping').text_content(), 'desktop: + mid-typing saves the old note and starts a new one')

    # Lists continue on Enter; Enter on an empty item ends the list
    page.click('#newButton'); page.wait_for_function("document.activeElement && document.activeElement.classList.contains('cm-content')")
    page.keyboard.type('Lists\n- milk\neggs\n\nafter\n1. one\ntwo\n\nend')
    got = page.evaluate('() => window.__notesEditorView.state.doc.toString()')
    check(got == 'Lists\n- Milk\n- Eggs\nafter\n1. One\n2. Two\nend', f'lists continue and end ({got!r})')

    # Return arriving as a text change (as from the iPhone keyboard), not a key
    page.click('#newButton'); page.wait_for_function("document.activeElement && document.activeElement.classList.contains('cm-content')")
    page.keyboard.type('Dom list\n- one')
    page.evaluate("() => document.execCommand('insertParagraph')"); time.sleep(0.2)
    page.evaluate("() => document.execCommand('insertText', false, 'two')"); time.sleep(0.2)
    got = page.evaluate('() => window.__notesEditorView.state.doc.toString()')
    check(got == 'Dom list\n- One\n- Two', f'list continues when Return comes as a text change ({got!r})')

    # Search
    page.fill('#search', 'citta'); time.sleep(0.2)
    check(page.locator('.note-row').count() == 0, 'search with no match shows nothing')
    page.fill('#search', 'SHOPPING'); time.sleep(0.2)
    check(page.locator('.note-row').count() == 1, 'search is case-insensitive')
    page.fill('#search', '')

    # Trash and restore
    page.locator('.note-row', has_text='Zeta').click(); time.sleep(0.3)
    page.click('#trashButton'); time.sleep(0.4)
    check(page.locator('.note-row', has_text='Zeta').count() == 0, 'trashed note leaves the list')
    page.click('#menuButton'); page.click('[data-view=trash]'); time.sleep(0.3)
    check(page.locator('.note-row', has_text='Zeta').count() == 1, 'trashed note is in Trash')
    page.locator('.note-row', has_text='Zeta').click(); page.click('#restoreButton'); time.sleep(0.4)
    page.click('#menuButton'); page.click('[data-view=all]'); time.sleep(0.3)
    check(page.locator('.note-row', has_text='Zeta').count() == 1, 'restored note is back')

    # Empty new note is discarded
    n_before = page.locator('.note-row').count()
    page.click('#newButton'); time.sleep(0.3)
    page.locator('.note-row', has_text='Shopping').click(); time.sleep(0.4)
    check(page.locator('.note-row').count() == n_before, 'empty new note discarded')
    page.screenshot(path=OUT + 'desktop-list.png')

    # Restore from backup: newer copy replaces, old copy kept in history
    import json
    sid = page.evaluate("() => new Promise(r => { const q = indexedDB.open('notes_app'); q.onsuccess = () => { const t = q.result.transaction('notes').objectStore('notes').getAll(); t.onsuccess = () => r(t.result.find(n => n.content.startsWith('Shopping')).id); }; })")
    payload = {'format': 'notes_app-backup', 'version': 1, 'notes': [
        {'id': sid, 'content': 'Shopping\nmilk, eggs, bread', 'created': 0, 'modified': 9e12, 'pinned': True},
        {'id': 'imported-1', 'content': 'Imported note', 'created': 1, 'modified': 1}]}
    open('/tmp/backup.json', 'w').write(json.dumps(payload))
    page.on('dialog', lambda d: d.accept())
    page.click('#menuButton'); page.set_input_files('#importFile', '/tmp/backup.json'); time.sleep(1)
    check(page.locator('.note-row', has_text='Imported note').count() == 1, 'backup adds a missing note')
    check('bread' in page.evaluate('() => window.__notesEditorView.state.doc.toString()'), 'open note shows the newer backup text')
    hist = page.evaluate("() => new Promise(r => { const q = indexedDB.open('notes_app'); q.onsuccess = () => { const t = q.result.transaction('history').objectStore('history').getAll(); t.onsuccess = () => r(t.result); }; })")
    check(len(hist) == 1 and hist[0]['note']['content'].startswith('Shopping\nmilk, eggs'), f'replaced version kept in history {[h["note"]["content"] for h in hist]}')

    # Phone layout, same storage
    ph = b.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, device_scale_factor=2)
    pg = ph.new_page(); pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.goto(URL); pg.wait_for_selector('#noteList')
    pg.click('#newButton'); pg.wait_for_function("document.activeElement && document.activeElement.classList.contains('cm-content')"); pg.keyboard.type('Phone note\nwritten on the phone https://example.com'); time.sleep(0.6)
    pg.screenshot(path=OUT + 'phone-editor.png')
    # New note straight from an open note: the first is saved, typing goes on
    pg.click('#editorNewButton'); time.sleep(0.2)
    check(pg.evaluate("() => document.activeElement && document.activeElement.classList.contains('cm-content')"), 'phone: + in the note keeps the keyboard (editor focused)')
    pg.keyboard.type('Second phone note'); time.sleep(0.8)
    check(pg.evaluate('() => window.__notesEditorView.state.doc.toString()') == 'Second phone note', 'phone: typing goes into the new note')
    pg.click('#editorNewButton'); time.sleep(0.2)
    pg.keyboard.type('Phone list\n- a\nb'); time.sleep(0.2)
    check(pg.evaluate('() => window.__notesEditorView.state.doc.toString()') == 'Phone list\n- A\n- B', 'phone: list continues')
    pg.click('#editorNewButton'); time.sleep(0.2); pg.click('#editorNewButton'); time.sleep(0.6)
    pg.click('#backButton'); time.sleep(0.4)
    check(pg.locator('.note-title', has_text=re.compile('^Phone note$')).count() == 1 and pg.locator('.note-title', has_text=re.compile('^Second phone note$')).count() == 1, 'phone: both notes kept')
    check(pg.locator('.note-row', has_text='New note').count() == 0, 'phone: empty notes from repeated + are discarded')
    pg.locator('.note-row', has_text='Phone note').first.click(); time.sleep(0.3)
    pg.click('#backButton'); time.sleep(0.4)
    check(pg.locator('#listPane').is_visible() and not pg.locator('#editorPane').is_visible(), 'phone: back returns to list')
    pg.locator('.note-row', has_text=re.compile('^Phone note')).first.click(); time.sleep(0.3)
    pg.reload(); pg.wait_for_selector('#noteList', state='attached'); time.sleep(1)
    check(pg.locator('#editorPane').is_visible(), 'phone: app reopens on the note that was open')
    pg.click('#backButton'); time.sleep(0.3)
    pg.screenshot(path=OUT + 'phone-list.png')
    pg.click('#menuButton'); time.sleep(0.3)
    pg.screenshot(path=OUT + 'phone-menu.png')

    check(not errors, f'no page errors {errors}')
    b.close()

print('\n%d problem(s)' % len(problems))
sys.exit(1 if problems else 0)
