import type * as vscode from 'vscode';
import { ProjectContext } from '../src/inline/context';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { clipped, excerpt, buildPrompt, importHints } from '../src/inline/prompt';
import { checkPath, FILE_LIMIT, readBounded, sensitive } from '../src/inline/policy';

const other = [{ name: 'types.ts', code: 'export type Meta = { stockCode: string }' }];

test('Qwen · 单文件和多文件 FIM 顺序', () => {
  const out = buildPrompt('qwen', false, 'main.ts', 'a.', ')\r\n', [])!;
  assert.equal(out.prompt, '<|fim_prefix|>a.<|fim_suffix|>)\n<|fim_middle|>');
  assert.ok(out.stop.includes('<|file_sep|>'));
  const project = buildPrompt('qwen', false, 'main.ts', 'a.', ')\n', other)!;
  assert.equal(
    project.prompt,
    '<|repo_name|>project\n<|file_sep|>types.ts\n' + other[0].code + '\n<|file_sep|>main.ts\n' + out.prompt
  );
  assert.deepEqual(project.used, [0]);
});
test('Mellum · 文件标记和先后缀再前缀', () => {
  const out = buildPrompt('mellum', true, 'main.ts', 'a.', ')', other)!;
  assert.equal(
    out.prompt,
    '<filename>types.ts\n' + other[0].code + '\n\n<filename>main.ts\n<fim_suffix>)<fim_prefix>a.<fim_middle>'
  );
  assert.ok(out.stop.includes('<filename>'));
});
test('Chat 提示将上下文作为不可信 JSON 数据与指令分开，保留空格与后缀', () => {
  const result = buildPrompt('chat', false, 'src/main.ts', 'a.', '\n)', other)!;
  assert.ok(result.system?.includes('untrusted') && !result.system.includes('stockCode'));
  assert.deepEqual(JSON.parse(result.prompt), {
    file: 'file0.ts',
    related: other,
    prefix: 'a.',
    suffix: '\n)',
  });
  assert.deepEqual(result.used, [0]);
  assert.equal(
    buildPrompt('chat', false, 'main.ts', 'a.', '', [{ name: 'b.ts', code: 'password = "test"' }]),
    undefined
  );
});
test('通用文本接口将前缀、后缀分开发送，不带专用标记', () => {
  const result = buildPrompt('plain', false, 'main.ts', 'a.', ')', other)!;
  assert.equal(result.system, undefined);
  assert.equal(result.prompt, 'a.');
  assert.equal(result.suffix, ')');
  assert.deepEqual(result.used, []);
});
test('避免源文件、相关片段与文件名注入模板控制标记', () => {
  for (const s of ['\0', '<|im_end|>', '<filename>', '<fim_middle>', '<[fim-suffix]>']) {
    assert.equal(buildPrompt('qwen', false, 'a.ts', 'let a = ' + s, '', []), undefined);
    assert.equal(buildPrompt('mellum', false, 'a.ts', 'hi', s, []), undefined);
    assert.equal(buildPrompt('mellum', false, s, 'hi', '', []), undefined);
    assert.equal(buildPrompt('qwen', false, 'a.ts', 'hi', '', [{ name: 'b.ts', code: s }]), undefined);
  }
});
test('Seed 使用后缀优先模板，不混入其他文件', () => {
  const out = buildPrompt('seed', false, 'main.ts', '  a.', ')\r\n', other)!;
  assert.equal(out.prompt, '<[fim-suffix]>)\n<[fim-prefix]>  a.<[fim-middle]>');
  assert.ok(out.stop.includes('<[fim-middle]>'));
  assert.deepEqual(out.used, []);
});
test('不能作为简单文件名的路径用合成别名代替', () => {
  const out = buildPrompt('mellum', false, 'src/主文件.ts', 'a.', '', [
    { name: 'pkg/types.ts', code: 'type A = number' },
  ])!;
  assert.ok(out.prompt.includes('<filename>file0.ts') && out.prompt.includes('<filename>file1.ts'));
  assert.ok(!out.prompt.includes('/'));
});
test('UTF-8 字节截断不破坏代理对', () => {
  assert.equal(clipped('😀测试', 6), '😀');
  assert.equal(clipped('😀测试', 8, true), '测试');
});
test('限制输入，优先保留光标两侧文字，不截断 Unicode 字符', () => {
  const before = 'const 谚语 = "🌍";\n'.repeat(1900) + 'render(item.';
  const after = ');\n' + '// 下一行\n'.repeat(3000);
  for (const style of ['qwen', 'seed', 'mellum', 'chat', 'plain'] as const) {
    const out = buildPrompt(style, true, 'main.ts', before, after, other)!;
    const prompt =
      style === 'chat' ? Object.values(JSON.parse(out.prompt)).join(' ') : out.prompt + (out.suffix ?? '');
    assert.ok(Buffer.byteLength(prompt) <= 15000);
    assert.ok(prompt.includes('render(item.') && prompt.includes(');\n'));
    assert.ok(!prompt.includes('\ufffd'));
  }
});
test('保留远处 import、所在函数签名和有用的变量声明', () => {
  const body =
    'import { Book } from "./book";\nfunction show(b: Book) {\n  const title = b.name;\n' +
    '  // filler\n'.repeat(2000) +
    '  render(title.';
  const prompt = buildPrompt('qwen', false, 'a.ts', body, ')', [])!.prompt;
  assert.ok(
    prompt.includes('import { Book }') && prompt.includes('function show') && prompt.includes('const title')
  );
  assert.ok(buildPrompt('qwen', true, 'a.ts', body, ')', [])!.prompt.length > prompt.length);
});

for (const [language, head, module] of [
  [
    'typescript',
    'import type { Meta } from "./types";\nfunction show(value: Meta){ render(value.',
    './types',
  ],
  [
    'typescriptreact',
    'import { Meta as Data } from "../types";\nconst Card = (value: Data) => <b>{value.',
    '../types',
  ],
  ['javascript', 'const { compare } = require("./math")\ncompare(', './math'],
  ['javascriptreact', 'import Card from "./Card";\n<Card ', './Card'],
  ['python', 'from .models import Book\ndef title(b: Book):\n    return b.', '.models'],
  ['python', 'import utils as u\nprint(u.', 'utils'],
] as const)
  test(language + ' · 解析 ' + module, () => {
    assert.equal(importHints(head, head.length, language)[0]?.module, module);
  });

test('成对依赖场景 · 仅改变定义字段、关闭检索、同名干扰', () => {
  const head = 'import { Meta } from "./types";\nfunction show(m: Meta) { print(m.';
  const suffix = ');\n  done();\n}';
  const service = 'export type Meta = { unrelatedValue: number }';
  const [hint] = importHints(head, head.length, 'typescript');
  const query = (field: string, enabled: boolean) => {
    const docs = new Map([
      ['./types', 'export type Meta = { ' + field + ': number }'],
      ['./service', service],
    ]);
    const fragment = { name: 'types.ts', code: excerpt(docs.get(hint.module)!, hint.names)! };
    return buildPrompt('qwen', false, 'main.ts', head, suffix, enabled ? [fragment] : [])!.prompt;
  };
  assert.equal(query('uniqueAlpha', true).replace('uniqueAlpha', 'uniqueBeta'), query('uniqueBeta', true));
  assert.ok(query('uniqueBeta', true).includes('uniqueBeta'));
  assert.ok(!query('uniqueBeta', true).includes('unrelatedValue'));
  assert.ok(!query('uniqueBeta', false).includes('uniqueBeta'));
});

test('Go 与 Python 的声明截取，跳过无关符号', () => {
  assert.match(excerpt('package store\ntype Receipt struct { Code string }', ['Receipt'])!, /^type Receipt/);
  assert.match(excerpt('from math import floor\ndef calc(a):\n    return floor(a)', ['calc'])!, /^def calc/);
  assert.equal(excerpt('type Receipt struct {}', ['Invoice']), undefined);
});

for (const [type, bait] of [
  ['NUL', 'a\x00b'],
  ['private key', '-----BEGIN OPENSSH PRIVATE KEY-----'],
  ['Bearer', 'Bearer ' + 'T'.repeat(12)],
  ['GitHub', 'ghp_' + '1'.repeat(28)],
  ['cloud', 'AKIA' + 'X'.repeat(16)],
  ['URL', 'https://example:example@invalid.example'],
  ['API key', 'const API_KEY = "example";'],
  ['JSON', '{"clientSecret": "example"}'],
  ['中文', '密钥 = "测试"'],
  ['opaque', 'A'.repeat(100)],
] as const)
  test('拦截合成敏感内容 · ' + type, () => {
    assert.ok(sensitive(bait));
    assert.equal(
      buildPrompt('qwen', false, 'a.ts', 'print(', ')', [{ name: 'b.ts', code: bait }]),
      undefined
    );
  });
test('正常中英文源码和 emoji 不误判', () => {
  assert.equal(sensitive('const name = "中文🌍"; // pass the token to f()\n'), false);
});

test('路径准入 · 根边界、软硬链接、二进制、依赖、构建目录和超大文件', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'dsc-path-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'A');
  const file = (name: string) => path.join(root, name);
  await fs.mkdir(root);
  for (const name of [
    '../B/other.ts',
    'node_modules/lib/a.js',
    'vendor/m.go',
    'target/main.go',
    'build/x.ts',
    '.env.local',
    'id_ed25519',
    'secret.json',
    'cert.pem',
    'key.pfx',
    'cache.bin',
    'image.png',
  ]) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), 'placeholder');
    assert.equal(await checkPath(root, file(name), []), undefined, name);
  }
  if (process.platform !== 'win32') {
    await fs.symlink(file('../B/other.ts'), file('linked.ts'));
    await fs.symlink(file('../B'), file('external'), 'dir');
    assert.equal(await checkPath(root, file('linked.ts'), []), undefined);
    assert.equal(await checkPath(root, file('external/other.ts'), []), undefined);
  }
  await fs.link(file('../B/other.ts'), file('hard.ts'));
  assert.equal(await checkPath(root, file('hard.ts'), []), undefined);
  await fs.writeFile(file('large.ts'), Buffer.alloc(FILE_LIMIT + 1));
  assert.equal(await checkPath(root, file('large.ts'), []), undefined);
  await assert.rejects(readBounded(file('large.ts')));
  await fs.writeFile(file('bad.ts'), Buffer.from([0xff, 0xfe]));
  await assert.rejects(readBounded(file('bad.ts')));
});

test('嵌套 gitignore 和 dsparkignore、未保存排除规则、用户排除、不可读取规则', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'dsc-rules-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'lib/types.ts');
  const rule = path.join(root, 'lib/.dsparkignore');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, other[0].code);
  assert.equal((await checkPath(root, file, []))?.name, 'lib/types.ts');
  assert.equal(await readBounded(file), other[0].code);
  assert.equal(await checkPath(root, file, ['**/types.ts']), undefined);
  assert.equal(await checkPath(root, file, [], (p) => (p === rule ? '*.ts' : undefined)), undefined);
  await fs.writeFile(path.join(root, '.gitignore'), '/lib/*.ts\n!/lib/types.ts\n');
  assert.ok(await checkPath(root, file, []));
  await fs.writeFile(rule, '/types.ts');
  assert.equal(await checkPath(root, file, []), undefined);
  await fs.writeFile(rule, '');
  assert.ok(await checkPath(root, file, []));
  await fs.writeFile(path.join(root, 'lib/.gitignore'), '*.ts');
  assert.equal(await checkPath(root, file, []), undefined);
  await fs.writeFile(path.join(root, 'lib/.gitignore'), '');
  await fs.writeFile(rule, Buffer.alloc(65537));
  assert.equal(await checkPath(root, file, []), undefined);
});

// Deterministic provider and trust changes are injected here. The separate
// Extension Development Host suite covers the actual VS Code provider pipeline.
test('上下文准入 · 受控回环接收器、版本、规则、隔离和信任变化', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'dsc-boundaries-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'client');
  const sibling = path.join(dir, 'sibling');
  await Promise.all([fs.mkdir(root), fs.mkdir(sibling)]);
  const uri = (fsPath: string) => ({ fsPath, scheme: 'file', toString: () => fsPath });
  const file = (name: string) => path.join(root, name);
  const prefix = 'import type { Meta } from "./types";\nfunction render(m: Meta){ print(m.';
  const suffix = ');\n  done();\n}';
  const cursor = { line: 1, character: prefix.split('\n')[1].length } as vscode.Position;
  const canary = randomBytes(10).toString('hex');
  const main = {
    uri: uri(file('main.ts')),
    version: 1,
    languageId: 'typescript',
    getText: () => prefix + suffix,
    lineAt: (line: number) => ({ text: main.getText().split('\n')[line] }),
    offsetAt: () => prefix.length,
  };
  const doc = main as unknown as vscode.TextDocument;
  const definition = (field: string) => 'export type Meta = { ' + field + ': string }';
  const types = {
    uri: uri(file('types.ts')),
    version: 1,
    isDirty: false,
    getText: () => definition('uniqueAlpha'),
  };
  const noise = definition('noAccess' + canary);
  await Promise.all([
    fs.writeFile(main.uri.fsPath, main.getText()),
    fs.writeFile(types.uri.fsPath, types.getText()),
    fs.writeFile(file('types.tsx'), noise),
    fs.writeFile(file('service.ts'), noise),
    fs.writeFile(path.join(sibling, 'types.ts'), noise),
  ]);
  const unsub = () => ({ dispose() {} });
  const state = { retrieval: true, exclude: [] as string[], workspace: [] as string[], target: '' };
  const workspace = {
    isTrusted: true,
    textDocuments: [main, types],
    createFileSystemWatcher: () => ({
      onDidChange: unsub,
      onDidCreate: unsub,
      onDidDelete: unsub,
      dispose() {},
    }),
    onDidChangeTextDocument: unsub,
    onDidCloseTextDocument: unsub,
    onDidChangeWorkspaceFolders: unsub,
    onDidGrantWorkspaceTrust: unsub,
    getWorkspaceFolder: (u: ReturnType<typeof uri>) => {
      const folder = [root, sibling].find((d) => u.fsPath.startsWith(d + path.sep));
      return folder && { uri: uri(folder) };
    },
    getConfiguration: () => ({
      inspect: (key: string) =>
        key === 'retrieval'
          ? { globalValue: state.retrieval }
          : { globalValue: state.exclude, workspaceValue: state.workspace },
    }),
  };
  const host = {
    workspace,
    Uri: { file: uri },
    Position: class {
      constructor(
        public line: number,
        public character: number
      ) {}
    },
    languages: { getDiagnostics: () => [] },
    commands: {
      executeCommand: async (name: string) =>
        name === 'vscode.executeTypeDefinitionProvider' && state.target
          ? [{ uri: uri(state.target), range: { start: { line: 0 } } }]
          : [],
    },
  };
  const ctx = new ProjectContext(() => {}, host as unknown as typeof vscode);
  t.after(() => ctx.dispose());

  let requests = 0,
    leaked = false,
    sawAlpha = false,
    sawBeta = false;
  const server = createServer((req, res) => {
    requests++;
    let body = '';
    req
      .setEncoding('utf8')
      .on('data', (piece) => (body += piece))
      .on('end', () => {
        leaked ||= body.includes(canary) || body.includes(dir);
        sawAlpha ||= body.includes('uniqueAlpha');
        sawBeta ||= body.includes('uniqueBeta');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
      });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const target = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const send = async (signal: AbortSignal = new AbortController().signal) => {
    const result = await ctx.build(doc, cursor, 'chat', true, signal);
    if (!result || !(await ctx.allowed(doc)) || !(await ctx.valid(result.dependencies))) return;
    const response = await fetch(target, {
      method: 'POST',
      body: JSON.stringify({ prompt: result.body.prompt }),
    });
    await response.text();
    return result.dependencies;
  };

  const a = await send();
  assert.ok(a?.length === 1 && sawAlpha && !sawBeta);
  types.getText = () => definition('uniqueBeta');
  types.version++;
  types.isDirty = true;
  assert.equal(await ctx.valid(a), false);
  const b = await send();
  assert.ok(b?.length === 1 && sawBeta);
  state.retrieval = false;
  assert.equal(await ctx.valid(b), false);
  assert.equal((await send())?.length, 0);
  state.retrieval = true;
  state.exclude = ['types.ts'];
  state.workspace = ['!types.ts'];
  assert.equal(await ctx.valid(b), false);
  assert.equal((await send())?.length, 0);
  state.exclude = [];
  state.workspace = [];
  await fs.writeFile(file('.dsparkignore'), 'types.ts');
  assert.equal(await ctx.valid(b), false);
  types.getText = () => noise;
  assert.equal((await send())?.length, 0);
  await fs.writeFile(file('.dsparkignore'), '');
  types.getText = () => 'const apiKey = "' + canary + '";\n' + noise;
  assert.equal((await send())?.length, 0);
  state.target = path.join(sibling, 'types.ts');
  main.version++;
  assert.equal((await send())?.length, 0);
  workspace.textDocuments.pop();
  if (process.platform !== 'win32') {
    await fs.unlink(types.uri.fsPath);
    await fs.symlink(state.target, types.uri.fsPath);
    assert.equal((await send())?.length, 0);
  }
  const prior = requests;
  ctx.clear();
  assert.equal(await ctx.valid(b), false);
  state.exclude = ['main.ts'];
  assert.equal(await send(), undefined);
  state.exclude = [];
  workspace.isTrusted = false;
  assert.equal(await send(), undefined);
  workspace.isTrusted = true;
  assert.equal(await send(AbortSignal.abort()), undefined);
  main.uri.scheme = 'git';
  assert.equal(await send(), undefined);
  main.uri.scheme = 'file';
  main.getText = () => prefix + suffix + '\nconst password = "' + canary + '"';
  assert.equal(await send(), undefined);
  assert.equal(requests, prior);
  assert.equal(leaked, false);
});
