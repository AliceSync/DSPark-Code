import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import type * as v from 'vscode';
import { ModelHistory, historyId } from '../src/api/history';
import { writeSettings, languageEnabled, preferred, userSettings } from '../src/config';
import { isModelId, shortName, promptStyle } from '../src/api/models';
import { randomUUID } from 'node:crypto';

function memory() {
  const kv = new Map<string, unknown>();
  const state = {
    get: (k: string) => kv.get(k),
    update: async (k: string, x: unknown) => kv.set(k, x),
  } as unknown as v.Memento;
  return { state, inspect: () => JSON.stringify([...kv]) };
}
const sample = ['org/model-a:latest', 'ft:model:account::id'];
test('模型 ID 支持前缀、版本、组织路径和微调模型，拒绝控制符和界面标记', () => {
  for (const id of [...sample, 'gpt-example', '本地/代码', 'vendor/model@v1+gpu']) assert.ok(isModelId(id));
  for (const id of [true, 5, undefined, '', 'foo\n', '$(warning)', '[x](command:evil)', 'a'.repeat(257)])
    assert.equal(isModelId(id), false);
  assert.equal(shortName('chat-1'), 'chat-1');
  assert.ok(shortName('x'.repeat(60)).length <= 32);
});
test('全部模型默认为 Chat，仅文本补全使用本地 FIM 模板', () => {
  assert.equal(promptStyle('anything'), 'chat');
  assert.equal(promptStyle('mellum-4b'), 'chat');
  assert.equal(promptStyle('seed-coder', 'responses'), 'chat');
  assert.equal(promptStyle('company/Qwen-coder:latest', 'completions'), 'qwen');
  assert.equal(promptStyle('my-llm', 'completions'), 'plain');
  assert.equal(promptStyle('another', 'completions', 'mellum'), 'mellum');
});
test('模型历史只保留有效 ID，并按地址与凭据隔离', async () => {
  const { state, inspect } = memory(),
    key = randomUUID(),
    base = 'http://127.0.0.1:1234/v1';
  const scope = historyId(base, key);
  await new ModelHistory(state).save(scope, [...sample, sample[0], 'bad\nid']);
  const after = new ModelHistory(state);
  assert.deepEqual(after.read(scope), sample);
  assert.equal(after.read(historyId(base + '/other', key)), undefined);
  assert.equal(after.read(historyId(base, '')), undefined);
  assert.ok(!inspect().includes(key) && !inspect().includes(base));
});
test('空列表覆盖上次记录，清除只影响本连接，数量上限为 12 组', async () => {
  const { state } = memory(),
    h = new ModelHistory(state);
  const ids = Array.from({ length: 13 }, (_, i) => historyId(String(i), ''));
  for (const k of ids) await h.save(k, sample);
  assert.equal(h.read(ids[0]), undefined);
  await h.save(ids[1], []);
  assert.deepEqual(h.read(ids[1]), []);
  await h.save(ids[1]);
  assert.equal(h.read(ids[1]), undefined);
  assert.equal(h.read(ids[12])?.length, 2);
});
test('配置读取只使用用户值，语言覆盖和通配开关互不影响', () => {
  const globalValue = {
    baseUrl: 'safe',
    enable: { '*': false, python: true },
    languageModels: { go: 'team/model-b' },
  };
  const api = {
    workspace: {
      getConfiguration: () => ({
        inspect: () => ({ globalValue, workspaceValue: { baseUrl: 'other', apiKey: 'ignored' } }),
      }),
    },
  } as unknown as typeof v;
  const prefs = userSettings(api);
  assert.equal(prefs.baseUrl, 'safe');
  assert.equal(prefs.apiKey, undefined);
  assert.equal(languageEnabled(prefs, 'go'), false);
  assert.equal(languageEnabled(prefs, 'python'), true);
  assert.equal(preferred(prefs, 'go'), 'team/model-b');
  assert.equal(preferred(prefs, 'python'), '');
});
test('设置只包含一个 dspark.config 对象，不引入旧的设置项或命令', () => {
  const c = require('../../package.json').contributes;
  const keys = c.configuration.properties;
  assert.deepEqual(Object.keys(keys), ['dspark.config']);
  const config = keys['dspark.config'];
  assert.equal(config.scope, 'machine');
  assert.deepEqual(config.properties.api.enum, ['chat', 'responses', 'completions']);
  assert.equal(config.properties.api.default, 'chat');
  assert.ok(c.commands.some((cmd: { command: string }) => cmd.command === 'dspark.selectApi'));
  assert.equal(config.properties.mode, undefined);
  for (const field of [
    config.properties.model,
    config.properties.nextEdit.properties.model,
    config.properties.languageModels.additionalProperties,
  ]) {
    assert.equal(field.enum, undefined);
    assert.equal(field.default, undefined);
  }
  assert.equal(config.properties.apiKey.default, undefined);
  assert.doesNotMatch(config.markdownDescription, /\n|首次选择/);
  for (const cmd of ['configure', 'selectApi', 'syncModels', 'selectModel', 'probe', 'setKey'])
    assert.ok(config.markdownDescription.includes('(command:dspark.' + cmd + ')'));
  assert.ok(
    !c.commands.some((k: { command: string }) => ['dspark.enableAuto', 'dspark.recheck'].includes(k.command))
  );
});
test('合并设置只改 dspark，自定义密钥可以更新、置空或移除，写入失败保留原值', async () => {
  const calls: string[] = [];
  let blocked = true;
  let current = { baseUrl: 'a', retrieval: false, apiKey: 'synthetic' } as Record<string, unknown>;
  const api = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      getConfiguration: () => ({
        inspect: () => ({ globalValue: current }),
        update: async (key: string, value: Record<string, unknown>, target: number) => {
          assert.equal(target, 1);
          calls.push(key);
          if (blocked) throw Error('readonly');
          if (key === 'dspark.config') current = value;
        },
      }),
    },
  } as unknown as typeof v;
  await assert.rejects(writeSettings(api, { model: sample[0] }));
  assert.deepEqual(calls, ['dspark.config']);
  blocked = false;
  await writeSettings(api, { model: sample[0] });
  assert.deepEqual(current, { baseUrl: 'a', retrieval: false, apiKey: 'synthetic', model: sample[0] });
  await writeSettings(api, { apiKey: '' });
  assert.equal(current.apiKey, '');
  await writeSettings(api, { apiKey: undefined });
  assert.ok(!Object.hasOwn(current, 'apiKey'));
  assert.ok(calls.every((k) => k === 'dspark.config'));
});
