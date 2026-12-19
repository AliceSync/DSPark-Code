const v = require('vscode'),
  fs = require('node:fs'),
  assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const dir = process.env.DSPARK_HOST_RUN;
const log = (s) => fs.appendFileSync(dir + '/report.txt', s + '\n');
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const cmd = (key, ...args) => v.commands.executeCommand(key, ...args);
async function poll(fn, label, max = 7000) {
  const t = Date.now();
  while (Date.now() - t < max) {
    if (fn()) return;
    await wait(40);
  }
  throw Error('timeout ' + label);
}
async function file(name, text) {
  const uri = v.Uri.joinPath(v.workspace.workspaceFolders[0].uri, name);
  await v.workspace.fs.writeFile(uri, Buffer.from(text));
  const doc = await v.workspace.openTextDocument(uri);
  const editor = await v.window.showTextDocument(doc, { preview: false });
  await wait(180);
  return editor;
}
function caret(e, n) {
  const p = e.document.positionAt(n);
  e.selection = new v.Selection(p, p);
}
const physical = process.env.DSPARK_XTEST === '1';
async function key(name, fallback) {
  if (physical) execFileSync('xdotool', ['key', '--clearmodifiers', name]);
  else await cmd(fallback);
  await wait(250);
}
function shot(name) {
  if (physical)
    execFileSync('python3', [
      '-c',
      'from PIL import ImageGrab;import sys,os;ImageGrab.grab(xdisplay=os.environ["DISPLAY"]).save(sys.argv[1])',
      dir + '/' + name + '.png',
    ]);
}
exports.run = async () => {
  const { publisher, name } = require('./package.json');
  const { api, state } = await v.extensions.getExtension(publisher + '.' + name).activate();
  try {
    log(
      'VS Code ' +
        v.version +
        ' trusted=' +
        v.workspace.isTrusted +
        ' host=' +
        (v.env.remoteName || 'desktop') +
        ' physical=' +
        physical
    );
    await cmd('workbench.action.closeSidebar');
    if (physical) {
      const ids = execFileSync('xdotool', ['search', '--onlyvisible', '--class', 'code'], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n');
      execFileSync('xdotool', ['windowfocus', ids.at(-1)]);
    }
    const prefix = '# 计算两数之和，保留小数精度\ndef add(a: float, b: float) -> float:\n    ';
    const suffix = '\n\n\nassert add(1.5, 2.5) == 4.0\n';
    if (physical && process.env.DSPARK_MEASURE === '1') {
      const times = [];
      for (let i = 0; i <= 20; i++) {
        const start = prefix.replace('add(', 'add' + i + '(') + 'return';
        const editor = await file('paint' + i + '.py', start + suffix);
        caret(editor, start.length);
        await wait(200);
        await cmd('editor.action.inlineSuggest.hide');
        await wait(170);
        const base = state.count;
        const ms = Number(
          (await require('node:util').promisify(execFile)('python3', [__dirname + '/paint.py'])).stdout
        );
        assert.ok(state.count > base && api.state() === '建议已返回' && Number.isFinite(ms), 'no candidate');
        const metrics = api.summary().split('\\n').at(-1);
        await key('Tab', 'editor.action.inlineSuggest.commit');
        assert.ok(editor.document.getText() === start + ' a + b' + suffix, 'pixel match did not commit');
        if (i) times.push(ms);
        log((i ? 'sample ' + i : 'warmup') + ' visible_ms=' + ms + ' ' + metrics);
      }
      times.sort((a, b) => a - b);
      log('PASS pixels n=20 p50=' + times[9] + ' p95=' + times[18]);
      fs.writeFileSync(dir + '/ok', '1');
      return;
    }
    const e = await file('calculator.py', prefix + suffix);
    caret(e, prefix.length);
    await wait(400);
    await cmd('type', { text: 'return ' });
    log(
      'type ' +
        v.window.state.focused +
        ' inserted=' +
        e.document.getText().includes('return ') +
        ' enabled=' +
        v.workspace.getConfiguration('editor', e.document).get('inlineSuggest.enabled')
    );
    await poll(() => api.state() === '建议已返回', 'auto');
    assert.equal(api.bar(), '$(sparkle) DSPark');
    assert.equal(api.model(), 'demo-1 $(chevron-down)');
    assert.equal(state.lists, 0, 'chat must not need a model listing');
    assert.equal(state.invalid, 0, 'unexpected request');
    log('PASS compact status bar during inline suggestions');
    await wait(500);
    log('auto ' + api.summary());
    shot('ghost');
    await key('Tab', 'editor.action.inlineSuggest.commit');
    assert.ok(e.document.getText() === prefix + 'return a + b' + suffix, 'auto + Tab inserts correct text');
    log('PASS automatic Tab');
    shot('accepted');
    const hide = () => cmd('editor.action.inlineSuggest.hide');
    const clear = async () => {
      await hide();
      await cmd('dspark.clear');
      await wait(100);
    };
    const commit = async () => {
      await cmd('editor.action.inlineSuggest.commit');
      await wait(220);
    };
    const request = async (label, expect = '建议已返回', flush = true) => {
      if (flush) await clear();
      const before = state.count;
      await cmd('dspark.trigger');
      await poll(() => state.count > before && api.state() === expect, label);
      await wait(240);
    };
    state.reply = 'account.balance + fee';
    const x = await file('fees.py', 'def total(account, fee):\n    return ');
    const head = x.document.getText();
    caret(x, head.length);
    await request('explicit');
    await key('Escape', 'editor.action.inlineSuggest.hide');
    await commit();
    assert.ok(x.document.getText() === head, 'Esc preserves document');
    log('PASS manual + Escape');
    await request('word');
    await key('ctrl+Right', 'editor.action.inlineSuggest.acceptNextWord');
    assert.ok(x.document.getText() === head + 'account', 'partial accept');
    log('PASS accept word');
    await hide();
    const multi = 'if ok:\n    ';
    const m = await file('save.py', multi);
    caret(m, multi.length);
    state.reply = 'save()\n    notify()';
    await request('block');
    await commit();
    assert.ok(m.document.getText() === multi + state.reply, 'multiline indent');
    log('PASS multiline indentation');
    state.reply = 'a + b';
    const t = await file('labels.ts', 'const label = "中文🙂"; const result = sum();\n');
    const idx = t.document.getText().indexOf(');');
    caret(t, idx);
    state.reply = 'label.length);';
    await request('utf16');
    await commit();
    assert.ok(
      t.document.getText() === 'const label = "中文🙂"; const result = sum(label.length);\n',
      'UTF16 mid-line'
    );
    log('PASS UTF16 CJK emoji mid-line suffix');
    const imports =
      "import type { Receipt } from './types';\ndeclare function format(n: number): string;\n\n";
    const source =
      imports +
      '// 读取发票上的项目字段\nexport function show(value: Receipt) {\n    return format(value.);\n}\n';
    const types = await file('types.ts', 'export interface Receipt { uniqueReturn: number }\n');
    await file('service.ts', 'export interface Receipt { unrelatedTrap: string }\n');
    const caller = await file('client.ts', source);
    const index = source.indexOf(');');
    const at = async () => {
      await v.window.showTextDocument(caller.document, { preview: false });
      caret(v.window.activeTextEditor, index);
      await wait(300);
    };
    state.banned = ['unrelatedTrap'];
    state.cross = true;
    await at();
    await request('cross-file');
    shot('cross');
    await commit();
    assert.ok(
      caller.document.getText() === source.replace('value.);', 'value.uniqueReturn);'),
      'resolved correct field'
    );
    await cmd('undo');
    await wait(260);
    assert.ok(caller.document.getText() === source, 'undo');
    log('PASS import resolution against same-name + suffix + undo');
    const typeEditor = await v.window.showTextDocument(types.document);
    const n = types.document.getText().indexOf('uniqueReturn');
    await typeEditor.edit((b) =>
      b.replace(new v.Range(types.document.positionAt(n), types.document.positionAt(n + 12)), 'uniqueRenamed')
    );
    assert.ok(types.document.isDirty, 'unsaved type change');
    state.banned.push('uniqueReturn');
    await at();
    await request('rename', '建议已返回', false);
    await commit();
    assert.ok(
      caller.document.getText() === source.replace('value.);', 'value.uniqueRenamed);'),
      'dynamic field'
    );
    await cmd('undo');
    await wait(350);
    assert.ok(caller.document.getText() === source, 'rename undo');
    log('PASS unsaved imported type rename');
    const update = async (k, val) => {
      const config = v.workspace.getConfiguration();
      await config.update(
        'dspark.config',
        { ...config.inspect('dspark.config').globalValue, [k]: val },
        v.ConfigurationTarget.Global
      );
      await wait(350);
    };
    await update('retrieval', false);
    state.banned.push('uniqueRenamed');
    await at();
    await request('disabled', '无建议', false);
    shot('disabled');
    assert.ok(caller.document.getText() === source, 'before commit disabled');
    await commit();
    assert.ok(caller.document.getText() === source, 'no inference without context');
    log('PASS retrieval off');
    await update('retrieval', true);
    state.banned.pop();
    await at();
    await cmd('deleteLeft');
    await wait(150);
    await cmd('type', { text: '.' });
    await poll(() => api.state() === '建议已返回', 'restored');
    await wait(250);
    await update('exclude', ['types.ts']);
    state.banned.push('uniqueRenamed');
    await at();
    await request('denied', '无建议', false);
    await commit();
    assert.ok(caller.document.getText() === source && state.leaks === 0, 'forbidden value reached mock');
    log('PASS retrieval on + denied imported file, stale cache excluded');
    state.cross = false;
    state.reply = 'cachedResult';
    const y = await file('cache.py', 'return ');
    caret(y, 7);
    await request('cache seed');
    const baseline = state.count;
    await cmd('type', { text: 'cac' });
    await wait(480);
    const extra = state.count - baseline;
    await commit();
    assert.ok(y.document.getText() === 'return cachedResult', 'prefix cache acceptance');
    log('PASS prefix continued, extra POST=' + extra);
    await hide();
    state.reply = 'discarded';
    state.delay = 1400;
    const z = await file('slow.py', 'def slow():\n    ');
    caret(z, z.document.getText().length);
    await clear();
    const prev = state.count;
    await cmd('type', { text: 'return ' });
    await poll(() => state.count > prev, 'pending');
    await cmd('deleteLeft');
    await wait(60);
    const fresh = await file('fresh.py', 'x = 1\n');
    await wait(1600);
    await commit();
    assert.ok(
      fresh.document.getText() === 'x = 1\n' && !z.document.getText().includes('discarded'),
      'stale output after file switch'
    );
    log('PASS backspace + switch while pending');
    state.delay = 5;
    await clear();
    const count = state.count;
    const secret = await file('unsafe.py', 'value = ');
    const token = process.env.DSPARK_TEST_BAIT;
    assert.ok(token && token.length === 36, 'missing synthetic bait');
    state.banned.push(token);
    caret(secret, 8);
    await cmd('type', { text: '1 # api' + 'Key = "' + token + '"' });
    await wait(250);
    await cmd('dspark.trigger');
    await wait(450);
    assert.ok(state.count === count && state.leaks === 0, 'secret sent');
    await cmd('undo');
    assert.ok(!secret.document.getText().includes(token), 'discard synthetic bait');
    log('PASS active unsaved credential skipped');
    await update('nextEdit', { enabled: true });
    const call = 'def calc(x, scale):\n    return x * scale\n\namount = calc(3)\n';
    const edit = await file('invoice.py', call);
    edit.selection = new v.Selection(3, 0, 3, 16);
    await wait(250);
    await cmd('dspark.nextEdit');
    await poll(() => api.state() === '已预览，等待确认', 'next diff');
    await wait(450);
    assert.equal(state.edits, 1);
    assert.equal(state.editModel, 'demo-1');
    shot('next-edit');
    assert.ok(edit.document.getText() === call, 'unexpected auto-apply');
    await cmd('dspark.nextJump');
    await wait(450);
    assert.ok(
      v.window.activeTextEditor?.document === edit.document && edit.document.getText() === call,
      'jump changed file'
    );
    await cmd('dspark.nextReject');
    log('PASS edit preview with the default chat model, jump and reject');
    if (physical) {
      await update('nextEdit', { enabled: true, model: 'vendor/model-2' });
      const editor = v.window.activeTextEditor;
      editor.selection = new v.Selection(3, 0, 3, 16);
      await cmd('dspark.nextEdit');
      await poll(() => api.state() === '已预览，等待确认', 'second diff');
      assert.equal(state.edits, 2);
      assert.equal(state.editModel, 'vendor/model-2');
      const apply = cmd('dspark.nextApply');
      await wait(600);
      await key('Down');
      await key('Return');
      await Promise.race([apply, wait(2500)]);
      await wait(350);
      assert.ok(edit.document.getText() === call.replace('calc(3)', 'calc(3, 2)'), 'WorkspaceEdit apply');
      await cmd('dspark.nextUndo');
      await wait(350);
      assert.ok(edit.document.getText() === call, 'safe edit undo');
      log('PASS confirmed WorkspaceEdit and undo');
    }
    await clear();
    state.reply = 'a + b';
    const beforeCheck = state.count;
    assert.equal(state.lists, 0, 'generation triggered a model listing');
    await cmd('dspark.check');
    assert.equal(state.count, beforeCheck);
    assert.equal(state.lists, 1);
    assert.equal(api.state(), '连接成功');
    await cmd('dspark.probe');
    assert.equal(state.count, beforeCheck + 1);
    assert.equal(state.lists, 1);
    assert.match(api.state(), /加法匹配/);
    log('PASS read-only model listing and one direct chat probe');
    await cmd('notifications.clearAll');
    const widget = await file('widget.txt', 'note 🧠 console.lo');
    caret(widget, widget.document.getText().length);
    const plain = { scheme: 'file', language: 'plaintext' };
    const dropdown = v.languages.registerCompletionItemProvider(plain, {
      provideCompletionItems(doc, pos) {
        const item = new v.CompletionItem('log', v.CompletionItemKind.Method);
        item.range = new v.Range(pos.translate(0, -2), pos);
        item.insertText = 'log';
        item.preselect = true;
        return [item];
      },
    });
    let seen = false;
    const observe = v.languages.registerInlineCompletionItemProvider(plain, {
      provideInlineCompletionItems(doc, pos, ctx) {
        if (ctx.selectedCompletionInfo?.text === 'log') seen = true;
        return [];
      },
    });
    state.reply = 'g(42)';
    await clear();
    await cmd('editor.action.triggerSuggest');
    await poll(() => seen && api.state() === '建议已返回', 'selected IntelliSense');
    await wait(300);
    shot('intellisense');
    await cmd('hideSuggestWidget');
    await hide();
    assert.ok(widget.document.getText() === 'note 🧠 console.lo', 'selected range changed text');
    dropdown.dispose();
    observe.dispose();
    log('PASS actual selected IntelliSense + matching inline suggestion');
    if (physical) {
      const getOverride = () =>
        v.workspace.getConfiguration('dspark.config').inspect('languageModels').globalValue?.plaintext;
      const postBefore = state.count;
      const select = cmd('dspark.selectLanguageModel');
      await wait(650);
      await key('Down');
      await key('Down');
      await key('Return');
      await poll(() => getOverride() === 'vendor/model-2', 'language picker');
      await select;
      const inherit = cmd('dspark.selectLanguageModel');
      await wait(650);
      shot('language');
      await key('Down');
      await key('Down');
      await key('Return');
      await poll(() => !getOverride(), 'language follow default');
      await inherit;
      assert.equal(state.count, postBefore, 'language switch unexpectedly triggered inference');
      log('PASS native language picker and restore default, zero inference requests');
    }
    state.reply = 'a + b';
    const beforeText = state.lists;
    const prefs = () => v.workspace.getConfiguration().inspect('dspark.config').globalValue;
    await update('model', 'mellum-4b-sft-all');
    const prior = prefs();
    // Simulate a config change observed before onDidChangeConfiguration fires.
    const { Session } = require('./build/src/session');
    const independent = new Session({ secrets: { get: async () => '' } }, () => {});
    const previous = await independent.bind();
    assert.equal(previous.endpoint, 'chat');
    const countBeforePicker = state.count;
    if (physical) {
      const cancel = cmd('dspark.selectApi');
      await wait(500);
      await key('Escape');
      await cancel;
      assert.deepEqual(prefs(), prior);
      const select = cmd('dspark.selectApi');
      await wait(600);
      shot('select-api');
      await key('Down');
      await key('Return');
      await select;
    } else {
      await update('api', 'completions');
    }
    assert.deepEqual(prefs(), { ...prior, api: 'completions' });
    const current = await independent.bind();
    assert.equal(current.endpoint, 'completions');
    assert.notEqual(current.api, previous.api);
    independent.dispose();
    log('PASS stale chat client replaced before configuration event');
    assert.equal(state.count, countBeforePicker);
    assert.equal(state.lists, beforeText);
    await cmd('dspark.probe');
    assert.equal(state.completions, 1);
    assert.match(api.state(), /加法匹配/);
    log('PASS saved API selection, Mellum auto template and direct /completions probe');
    await update('fimTemplate', 'mellum');
    await update('model', 'team/insertion:latest');
    await cmd('dspark.probe');
    assert.equal(state.completions, 2);
    assert.equal(state.lists, beforeText);
    assert.match(api.state(), /加法匹配/);
    log('PASS text completions with local Mellum template and unlisted model ID');
    await update('model', 'demo-1');
    await update('api', 'chat');
    const starting = state.count;
    await cmd('dspark.check');
    assert.equal(state.count, starting);
    assert.equal(api.state(), '连接成功');
    assert.equal(api.bar(), '$(sparkle) DSPark');
    await cmd('dspark.probe');
    assert.match(api.state(), /加法匹配/);
    assert.equal(state.count, starting + 1);
    state.auth = 'settings';
    await update('apiKey', state.key);
    await cmd('dspark.probe');
    assert.match(api.state(), /加法匹配/);
    const orig = v.workspace.getConfiguration().inspect('dspark.config').globalValue.baseUrl;
    await update('baseUrl', orig + '/new');
    await cmd('dspark.probe');
    assert.match(api.state(), /地址已变更/);
    assert.equal(state.count, starting + 2);
    await update('baseUrl', orig);
    log('PASS changing the API prefix blocks reuse of a plaintext key');
    state.auth = 'none';
    await update('apiKey', '');
    await cmd('dspark.probe');
    assert.match(api.state(), /加法匹配/);
    assert.equal(state.count, starting + 3);
    assert.equal(state.leaks, 0);
    log('PASS one grouped setting, chat generation with stored, plaintext and empty key; no auth leakage');
    await update('enable', { '*': false, python: true });
    const guard = await file('guard.go', 'package sample\nfunc f() int {\n    \n}\n');
    caret(guard, guard.document.getText().indexOf('\n}'));
    await wait(250);
    await cmd('type', { text: 'return ' });
    await wait(450);
    assert.equal(state.count, starting + 3);
    const active = await file('include.py', 'def add(a,b):\n    ');
    caret(active, active.document.getText().length);
    await wait(250);
    await cmd('type', { text: 'return ' });
    await poll(() => api.state() === '建议已返回', 'automatic chat generation');
    assert.equal(state.count, starting + 4);
    assert.equal(state.leaks, 0);
    assert.equal(state.invalid, 0, 'unexpected request');
    assert.equal(state.lists, beforeText + 1, 'automatic model listing');
    log('PASS wildcard disable with Python override, anonymous automatic suggestion');
    fs.writeFileSync(dir + '/ok', '1');
  } catch (err) {
    shot('failure');
    log(
      'FAIL ' +
        err.message.split('\n')[0].slice(0, 120) +
        ' ' +
        api.state() +
        ' ' +
        api.summary() +
        ' POST=' +
        state.count
    );
    throw Error('host assertion failed');
  }
};
