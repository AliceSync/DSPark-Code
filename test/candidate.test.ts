import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { clean, fragment, replacement, variants } from '../src/inline/candidate';

const edits: [string, string, string, string, string?][] = [
  ['reasoning tags', 'return ', '', '<think>hidden</think>\nx'],
  ['tool call', '', '', '<tool_call>{}</tool_call>'],
  ['Go return', 'func sum(x, y int) int {\n\treturn ', '\n}', 'x + y', 'x + y'],
  ['TSX prop', '<Card title={user.', '} />', 'fullName} />', 'fullName'],
  ['JS echo receiver', 'console.lo', '', 'console.log(42);', 'g(42);'],
  ['Go partial', 'value := con', '', 'context.Background()', 'text.Background()'],
  ['same line echo', '  return ', '', 'return total + tax', 'total + tax'],
  ['Python block', 'if ok:\n    ', '', '    save()\n    notify()', 'save()\n    notify()'],
  ['TS right paren', 'show(item.', ');\nnext();', 'uniqueReturn);\nnext();', 'uniqueReturn'],
  ['cross-file rename', 'show(item.', ');\nnext();', 'uniqueRenamed);', 'uniqueRenamed'],
  ['identifier tail', 'fetch', 'me', 'Name', 'Na'],
  ['nested close', 'show(', ')', 'format(x)', 'format(x)'],
  ['remove double close', 'show(', ')', 'format(x))', 'format(x)'],
  ['in string', 'message = "你好', '"', '，世界🌍"', '，世界🌍'],
  ['quoted prose', 'message = "', '";', 'Here is the code";', 'Here is the code'],
  ['Chinese comment', '// ', '', '统计已保存的文档', '统计已保存的文档'],
  ['English comment', '', '', '// Keep all labels', '// Keep all labels'],
  ['emoji before cursor', 'print("🐱", ', ')', 'user.name)', 'user.name'],
  [
    'CRLF branch',
    'try:\r\n    ',
    '',
    'save()\r\nexcept Error:\r\n    stop()',
    'save()\nexcept Error:\n    stop()',
  ],
  ['already present return', 'if ok:\n    ', '\n    return a', 'save()\n    return a', 'save()'],
  ['existing bracket', 'list[', ']', 'counter]', 'counter'],
  ['Go braces', 'if err != nil {\n\t', '\n}', 'return nil, err\n}', 'return nil, err'],
  ['JS missing semi', 'return value', '', ';', ';'],
  ['literal backticks', 'const text = ', '', '"a***"', '"a***"'],
  ['short continuation', 'const item = fo', '', 'o', 'o'],
  ['Rust path', 'let stream = io::', '', 'stdout();', 'stdout();'],
  ['empty model', 'x=', '', ''],
  ['only space', 'return ', '', '   \n'],
  ['overlap only', 'a[', ']', ']'],
  ['unnecessary word', 'user.na', 'me', 'me'],
  ['already has identifier', 'user.', 'count', 'size'],
  ['template leak', 'return ', '', 'ok<|fim_middle|>'],
  ['Mellum template', 'val x = ', '', '<fim_suffix>'],
  ['Markdown', 'let x = ', '', '~~~js\n12\n~~~'],
  ['preface', 'print(', ')', 'Here is the code: 10'],
  ['Chinese preface', 'return ', '', '以下是正确答案'],
  ['private material', 'x = ', '', 'api' + 'Key = "test-value"'],
  ['binary', 'x = ', '', 'a\u0000b'],
  ['truncated UTF16', 'name = ', '', '\ud83e'],
  ['oversize', '// ', '', 'w '.repeat(2200)],
  ['echo only', 'return a', '', 'return a'],
  ['same prefix with indent', '    total = ', '', '    total = a + b', 'a + b'],
  ['multiple statements', 'const a = ', '', '1;\nconst b = 2;', '1;\nconst b = 2;'],
];
for (const [title, left, right, out, expect] of edits)
  test('edit / ' + title, () => {
    assert.equal(clean(out, left, right), expect || undefined);
  });
test('selected IntelliSense item exact range, UTF-16 offset, safe extension only', () => {
  const line = '🧠 console.lo',
    pos = line.length;
  const item = { start: pos - 2, end: pos, text: 'log' };
  assert.deepEqual(replacement(line, pos, 'g(42)', item), { ...item, text: 'log(42)' });
  assert.equal(replacement(line, pos, 'ad()', item), undefined);
  assert.equal(replacement(line, pos, 'g', item), undefined);
  assert.equal(replacement(line, pos, 'g()', { ...item, end: pos + 1 }), undefined);
  assert.deepEqual(replacement(line, pos, 'g(42)'), { ...item, text: 'log(42)' });
});
test('stream publishes whole first line or closed expression; cycling includes first line', () => {
  assert.equal(fragment('a'), undefined);
  assert.equal(fragment('doMore()'), 'doMore()');
  assert.equal(fragment('return a\n    fo'), 'return a');
  assert.deepEqual(variants('return a\n    foo()'), ['return a\n    foo()', 'return a']);
});
