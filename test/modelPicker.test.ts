import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type * as v from 'vscode';
import { buildRows, pickModel, type Options } from '../src/ui/modelPicker';

const quality = 'org/example-2:latest',
  small = 'chat-1',
  catalog = [small, quality];

test('默认列表仅显示去重后的 ID，选中项排在最前', () => {
  const rows = buildRows([...catalog, small, '$(warning) text'], 'default', quality, quality);
  assert.deepEqual(
    rows.map((r) => r.label),
    ['$(check) ' + quality, '$(circle-outline) ' + small]
  );
  assert.ok(rows.every((r) => !r.description && !r.detail));
});
test('语言和编辑模型使用同一个列表，可恢复默认', () => {
  for (const target of ['language', 'next-edit'] as const) {
    const inherit = buildRows(catalog, target, '', quality);
    assert.equal(inherit[0].choice?.kind, 'inherit');
    assert.equal(inherit[0].description, quality);
    const chosen = buildRows(catalog, target, quality, small);
    assert.deepEqual(chosen[0].choice, { kind: 'select', id: quality });
    assert.equal(chosen.at(-1)?.choice?.kind, 'inherit');
  }
});
function open(load: Options['load'], extra: Pick<Options, 'history' | 'sync'> = {}) {
  const reports: string[] = [];
  const picker = {
    title: '',
    value: '',
    placeholder: '',
    buttons: [] as v.QuickInputButton[],
    items: [] as v.QuickPickItem[],
    activeItems: [] as v.QuickPickItem[],
    selectedItems: [] as v.QuickPickItem[],
    busy: false,
    disposed: false,
    accept() {},
    hide() {},
    refresh() {},
    onDidAccept(fn: () => void) {
      this.accept = fn;
    },
    onDidHide(fn: () => void) {
      this.hide = fn;
    },
    onDidTriggerButton(fn: () => void) {
      this.refresh = fn;
    },
    dispose() {
      this.disposed = true;
    },
    show() {},
  };
  const api = { window: { createQuickPick: () => picker }, ThemeIcon: class {} } as unknown as typeof v;
  const controller = new AbortController();
  const result = pickModel(api, {
    target: 'default',
    title: '选择',
    current: quality,
    fallback: quality,
    signal: controller.signal,
    load,
    report: (text) => reports.push(text),
    ...extra,
  });
  return { picker, result, controller, reports };
}

test('历史列表立即可选，打开和切换均不附带同步', async () => {
  let calls = 0;
  const { picker, result } = open(
    async () => {
      calls++;
      return catalog;
    },
    { history: catalog }
  );
  assert.equal(calls, 0);
  assert.ok(!picker.busy);
  assert.equal(picker.title, '选择 · 历史');
  assert.equal(picker.placeholder, '搜索模型');
  assert.equal(picker.buttons[0].tooltip, '同步模型');
  assert.equal(picker.items[0].description, undefined);
  picker.selectedItems = [picker.items[1]];
  picker.accept();
  assert.deepEqual(await result, { kind: 'select', id: small });
  assert.equal(calls, 0);
});

test('历史空列表不会自动联网，右上角可手动同步，重复点击只触发一次', async () => {
  let calls = 0;
  const { picker, result } = open(
    async () => {
      calls++;
      return catalog;
    },
    { history: [] }
  );
  picker.accept();
  assert.equal(calls, 0);
  assert.equal(picker.disposed, false);
  assert.match(picker.items[0].label, /暂无可选模型/);
  picker.refresh();
  picker.refresh();
  assert.equal(picker.title, '选择 · 同步中…');
  assert.ok(picker.busy);
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(picker.title, '选择 · 已同步');
  assert.equal(picker.items[0].description, undefined);
  picker.hide();
  assert.equal(await result, undefined);
});

test('强制同步等到新结果才可选，空列表覆盖非空历史，失败后仍以最新空结果为准', async () => {
  let calls = 0;
  const { picker, result } = open(
    async () => {
      if (++calls === 1) return [];
      throw Error('private');
    },
    { history: catalog, sync: true }
  );
  assert.equal(calls, 1);
  picker.selectedItems = [picker.items[0]];
  picker.accept();
  assert.equal(picker.disposed, false);
  await setImmediate();
  picker.accept();
  assert.equal(picker.disposed, false);
  assert.match(picker.items[0].label, /暂无可选模型/);
  picker.refresh();
  await setImmediate();
  assert.equal(picker.title, '选择 · 同步失败，显示历史');
  assert.equal(picker.items.length, 1);
  assert.match(picker.items[0].label, /暂无可选模型/);
  picker.hide();
  assert.equal(await result, undefined);
});

test('手动同步失败保留历史并标记过期，拒绝旧行，重选历史行仍可保存偏好', async () => {
  const history = catalog;
  const { picker, result, reports } = open(
    async () => {
      throw Error('private');
    },
    { history }
  );
  const first = picker.items[0];
  picker.selectedItems = [first];
  picker.refresh();
  await setImmediate();
  assert.equal(picker.title, '选择 · 同步失败，显示历史');
  assert.equal(picker.placeholder, '网络异常');
  assert.equal(picker.items.length, 2);
  assert.equal(picker.items[0].description, undefined);
  assert.notEqual(picker.items[0], first);
  assert.deepEqual(reports, ['网络异常']);
  assert.doesNotMatch(JSON.stringify(picker), /private/);
  picker.accept();
  assert.equal(picker.disposed, false);
  picker.selectedItems = [picker.items[1]];
  picker.accept();
  assert.deepEqual(await result, { kind: 'select', id: small });
});

test('Esc 取消强制同步，迟到结果不能替换历史或触发错误提示', async () => {
  let signal: AbortSignal | undefined;
  const { picker, result, reports } = open(
    async (s) => {
      signal = s;
      await setImmediate();
      return [];
    },
    { history: catalog, sync: true }
  );
  const rows = picker.items;
  picker.hide();
  assert.equal(await result, undefined);
  assert.ok(signal?.aborted);
  await setImmediate();
  assert.equal(picker.items, rows);
  assert.deepEqual(reports, []);
});

test('缺少历史才自动首次同步，后续手动同步失败沿用最近一次成功结果', async () => {
  let calls = 0;
  const { picker, result } = open(async () => {
    if (++calls === 1) return catalog;
    if (calls === 2) return [small];
    throw Error('private');
  });
  assert.match(picker.title, /同步中/);
  await setImmediate();
  assert.equal(calls, 1);
  picker.refresh();
  await setImmediate();
  picker.refresh();
  await setImmediate();
  assert.equal(picker.items.length, 1);
  assert.match(picker.title, /同步失败，显示历史/);
  picker.accept();
  assert.deepEqual(await result, { kind: 'select', id: small });
});

test('刷新前后模型变化，拒绝旧选中项，Enter 接受最新行', async () => {
  let n = 0;
  const { picker, result } = open(async () => (++n === 1 ? catalog : [small]));
  await setImmediate();
  picker.selectedItems = [picker.items[0]];
  picker.refresh();
  picker.accept();
  assert.ok(!picker.disposed);
  await setImmediate();
  picker.accept();
  assert.ok(!picker.disposed);
  picker.selectedItems = [picker.items[0]];
  picker.accept();
  assert.deepEqual(await result, { kind: 'select', id: small });
  assert.equal(n, 2);
});
test('授权或网关变化时中止同步，旧响应不能恢复列表', async () => {
  let observed: AbortSignal | undefined;
  const { picker, result, controller } = open(async (signal) => {
    observed = signal;
    await setImmediate();
    return catalog;
  });
  controller.abort();
  assert.equal(await result, undefined);
  assert.ok(observed?.aborted);
  await setImmediate();
  assert.equal(picker.items.length, 0);
  assert.ok(picker.disposed);
});
test('空列表、只读失败与 Esc 都不会默选，错误信息不回显原文', async () => {
  let n = 0;
  const { picker, result } = open(async () => {
    if (++n === 1) return [];
    throw Error('private');
  });
  await setImmediate();
  picker.accept();
  assert.ok(!picker.disposed && !picker.busy);
  picker.refresh();
  await setImmediate();
  assert.ok(!JSON.stringify(picker.items).includes('private'));
  picker.accept();
  assert.ok(!picker.disposed);
  picker.hide();
  assert.equal(await result, undefined);
});
