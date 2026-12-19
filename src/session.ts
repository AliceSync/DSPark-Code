import * as v from 'vscode';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { Gateway, normalizeBase, category, isBadRequest } from './api/client';
import { pickModel, Target } from './ui/modelPicker';
import { type Api, generationPaths, isModelId, promptStyle, shortName } from './api/models';
import { buildPrompt } from './inline/prompt';
import { ModelHistory, historyId } from './api/history';
import { userSettings, preferred, writeSettings } from './config';

type Bound = { id: string; scope: string; authLabel: string; api: Gateway; endpoint: Api };
export const host = v.env.remoteName ? '远端 ' + v.env.remoteName : '本机';
export const config = () => userSettings(v);
export const modelFor = (lang = v.window.activeTextEditor?.document.languageId ?? '') =>
  preferred(config(), lang);
export function secretId(base: string): string {
  const target = [host, hostname(), normalizeBase(base)];
  return 'dspark.credential.' + createHash('sha256').update(JSON.stringify(target)).digest('hex');
}
const message = (text: string) => {
  void v.window.showInformationMessage('DSPark · ' + text);
};
export type StatusDisplay = 'bar' | 'detail' | 'busy';

export class Session implements v.Disposable {
  private current?: Bound;
  private abort = new AbortController();
  private history: ModelHistory;
  constructor(
    private ctx: v.ExtensionContext,
    readonly status: (s: string, display?: StatusDisplay) => void
  ) {
    this.history = new ModelHistory(ctx.globalState);
  }
  get signal() {
    return this.abort.signal;
  }
  clear(reset = false) {
    this.abort.abort();
    this.abort = new AbortController();
    this.current?.api.clear();
    if (reset) this.current = undefined;
  }
  dispose() {
    this.clear(true);
  }

  async bind(): Promise<Bound | undefined> {
    const prefs = config();
    if (!prefs.baseUrl) {
      this.status('未配置 API');
      return;
    }
    const base = normalizeBase(prefs.baseUrl);
    const id = secretId(base);
    const endpoint = prefs.api ?? 'chat';
    if (
      !['chat', 'responses', 'completions'].includes(endpoint) ||
      (endpoint === 'completions' &&
        !['auto', 'plain', 'qwen', 'seed', 'mellum'].includes(prefs.fimTemplate ?? 'auto'))
    ) {
      this.status('请检查 API 配置');
      return;
    }
    if (this.current?.id === id && this.current.endpoint === endpoint) return this.current;
    const signal = this.signal;
    let key = prefs.apiKey;
    if (key === undefined) {
      const blob = await this.ctx.secrets.get(id);
      if (signal.aborted) return;
      key = blob ?? '';
    }
    if (typeof key !== 'string' || !/^[\x21-\x7e]{0,4096}$/.test(key)) {
      this.status('密钥格式错误');
      return;
    }
    const authLabel = !key ? '无密钥' : prefs.apiKey !== undefined ? '用户设置密钥' : '安全存储密钥';
    if (prefs.apiKey) {
      // Editing only the URL in JSON must not move a previously bound key.
      const marker = 'dspark.binding.' + createHash('sha256').update(key).digest('hex');
      const existing = this.ctx.globalState.get<string>(marker);
      if (existing && existing !== id) {
        this.status('地址已变更，请重新配置密钥或清空');
        return;
      }
      if (!existing) await this.ctx.globalState.update(marker, id);
    }
    if (signal.aborted) return;
    // A changed URL or API must never reuse a client for the old endpoint.
    // Another call may have finished binding while we read the credential.
    const current = this.current;
    if (current?.id === id && current.endpoint === endpoint) return current;
    current?.api.clear();
    return (this.current = {
      id,
      endpoint,
      authLabel,
      scope: historyId(id, key),
      api: new Gateway(base, key, endpoint),
    });
  }
  async setup(target: Target = 'default', sync = false, withKey = false) {
    const addr = await v.window.showInputBox({
      title: 'API 地址 · ' + host,
      value: config().baseUrl ?? '',
      prompt: '请输入可信的 API 根地址',
      placeHolder: 'http://127.0.0.1:1234/v1',
      validateInput: (s) => {
        try {
          normalizeBase(s);
        } catch (e) {
          return category(e);
        }
      },
    });
    if (!addr) return;
    const base = normalizeBase(addr);
    const old = config().baseUrl;
    let same = false;
    try {
      same = !!old && normalizeBase(old) === base;
    } catch {
      /* Allows repairing an invalid URL. */
    }
    if (!same) {
      // Never transfer an inline key or a model choice to a different server.
      const prefs = config();
      await writeSettings(v, {
        baseUrl: base,
        apiKey: undefined,
        model: undefined,
        languageModels: undefined,
        nextEdit: prefs.nextEdit ? { ...prefs.nextEdit, model: undefined } : undefined,
      });
      this.clear(true);
    }
    if (withKey) await this.setKey(target);
    else if (v.workspace.isTrusted) await this.select(target, sync);
  }

  async selectApi(): Promise<void> {
    const active = config().api ?? 'chat';
    const choices: { api: Api; name: string }[] = [
      { api: 'chat', name: 'Chat Completions' },
      { api: 'completions', name: '文本补全 / FIM' },
      { api: 'responses', name: 'Responses' },
    ];
    const selected = await v.window.showQuickPick(
      choices.map(({ api, name }) => ({
        api,
        label: (api === active ? '$(check) ' : '$(circle-outline) ') + name,
        description: '/' + generationPaths[api],
      })),
      { title: '补全接口', matchOnDescription: true }
    );
    if (!selected || selected.api === config().api) return;
    await writeSettings(v, { api: selected.api });
    this.status('/' + generationPaths[selected.api], 'detail');
  }

  async setKey(target: Target = 'default'): Promise<void> {
    const addr = config().baseUrl;
    if (!addr) return this.setup(target, false, true);
    const base = normalizeBase(addr);
    const key = await v.window.showInputBox({
      title: 'API 密钥 · ' + host,
      password: true,
      prompt: base,
      placeHolder: '存入 VS Code 安全存储，留空则不使用密钥',
      validateInput: (s) => (/^[\x21-\x7e]{0,4096}$/.test(s) ? null : '请去掉 Bearer 和空格'),
    });
    if (key === undefined || config().baseUrl !== addr) return;
    this.clear(true);
    if (key) await this.ctx.secrets.store(secretId(base), key);
    if (config().baseUrl !== addr) return;
    await writeSettings(v, { apiKey: key ? undefined : '' });
    this.clear(true);
    this.status(key ? '密钥已更新' : '无密钥', 'detail');
    if (v.workspace.isTrusted) await this.select(target, true);
  }

  async select(target: Target = 'default', sync = false) {
    if (!v.workspace.isTrusted) {
      this.status('工作区未受信任');
      return;
    }
    const language = v.window.activeTextEditor?.document.languageId;
    if (target === 'language' && !language) {
      message('请先打开目标语言的文件。');
      return;
    }
    const prefs = config();
    if (!prefs.baseUrl) {
      await this.setup(target, sync);
      return;
    }
    const bound = await this.bind();
    if (!bound) return;
    const signal = this.signal;
    const fallback = target === 'next-edit' ? modelFor() : (prefs.model ?? '');
    const overrides = prefs.languageModels ?? {};
    const next = target === 'next-edit';
    const current = next
      ? (prefs.nextEdit?.model ?? '')
      : target === 'language'
        ? (overrides[language!] ?? '')
        : fallback;
    const title = next ? '下一处编辑模型' : target === 'language' ? language + ' 补全模型' : '补全模型';
    const live = () => !signal.aborted && this.current === bound && v.workspace.isTrusted;
    const picked = await pickModel(v, {
      title,
      target,
      current,
      fallback,
      signal,
      sync,
      history: this.history.read(bound.scope),
      load: async (sig) => {
        const snapshot = await bound.api.list(sig);
        if (live() && !sig.aborted) await this.history.save(bound.scope, snapshot);
        return snapshot;
      },
      report: this.status,
    });
    if (!picked || !live()) return;
    if (picked.kind === 'key') {
      await this.setKey(target);
      return;
    }
    const id = picked.kind === 'select' ? picked.id : undefined;
    if (next) {
      const nextEdit = { ...prefs.nextEdit, model: id };
      if (!id) delete nextEdit.model;
      await writeSettings(v, { nextEdit });
      this.status(id ? '已选 ' + shortName(id) : '跟随补全模型', 'detail');
      if (!nextEdit.enabled) message('请开启 nextEdit.enabled 以预览修改');
      return;
    }
    if (target === 'language' && language) {
      const updated = { ...overrides };
      if (id) updated[language] = id;
      else delete updated[language];
      await writeSettings(v, { languageModels: Object.keys(updated).length ? updated : undefined });
      this.status(id ? '已选 ' + shortName(id) : '跟随默认模型', 'detail');
      return;
    }
    if (!id) return;
    await writeSettings(v, { model: id });
    this.status('已选 ' + shortName(id), 'detail');
    if (language && overrides[language]) message(language + ' 仍使用 ' + shortName(overrides[language]));
  }
  async clearHistory() {
    const bound = await this.bind();
    if (!bound) return;
    this.clear(false);
    await this.history.save(bound.scope);
    this.status('模型历史已清除');
  }
  async remove() {
    const addr = await v.window.showInputBox({
      title: '删除此地址的密钥',
      value: config().baseUrl ?? '',
      prompt: '可输入旧 API 地址',
    });
    if (!addr) return;
    const base = normalizeBase(addr);
    const same = !!config().baseUrl && normalizeBase(config().baseUrl!) === base;
    if (
      (await v.window.showWarningMessage(
        '删除 ' + host + ' 上 ' + base + ' 的密钥？',
        {
          modal: true,
          detail: same
            ? '同时移除该地址的用户设置密钥和安全存储密钥。后续使用无密钥模式。'
            : '仅移除该地址的安全存储密钥。',
        },
        '删除'
      )) !== '删除'
    )
      return;
    await this.ctx.secrets.delete(secretId(base));
    if (same && config().baseUrl && normalizeBase(config().baseUrl!) === base)
      await writeSettings(v, { apiKey: undefined });
    this.clear(true);
    this.status('已删除密钥');
  }

  async check() {
    if (!v.workspace.isTrusted) return this.status('工作区未受信任');
    const signal = this.signal;
    const bound = await this.bind();
    if (!bound || signal.aborted) return;
    const models = await bound.api.list(signal);
    if (signal.aborted || bound !== this.current) return;
    this.status('连接成功', 'detail');
    message([host, bound.authLabel, models.length + ' 个模型'].join(' · '));
  }

  // Generation never requires a successful model listing.
  async prepare(model: string, signal: AbortSignal) {
    if (!v.workspace.isTrusted) {
      this.status('工作区未受信任');
      return;
    }
    if (!isModelId(model)) {
      this.status('请选择模型', 'detail');
      return;
    }
    const bound = await this.bind();
    if (!bound || signal.aborted || bound !== this.current || !v.workspace.isTrusted) return;
    return {
      api: bound.api,
      style: promptStyle(model, bound.endpoint, config().fimTemplate),
      path: '/' + generationPaths[bound.endpoint],
    };
  }

  async probe() {
    const model = modelFor();
    const signal = this.signal;
    if (!model) return message('请先选择补全模型');
    this.status('测试生成中', 'busy');
    const prepared = await this.prepare(model, signal);
    if (!prepared || signal.aborted) return;
    const body = buildPrompt(
      prepared.style,
      false,
      'sample.py',
      'def add(a, b):\n    return ',
      '\n\nassert add(1, 2) == 3\n',
      []
    );
    if (!body) return this.status('无法生成测试样例');
    const start = Date.now();
    let first: number | undefined;
    let text: string;
    try {
      text = await prepared.api.generate(model, 'fim', body, signal, (part) => {
        if (part.trim()) first ??= Date.now() - start;
      });
    } catch (error) {
      if (signal.aborted) return;
      if (!isBadRequest(error)) throw error;
      const reason = category(error);
      this.status(reason);
      const change = '选择补全接口';
      const choice = await v.window.showWarningMessage(
        ['DSPark', reason, shortName(model)].join(' · '),
        change
      );
      if (choice === change && !signal.aborted) await this.selectApi();
      return;
    }
    if (signal.aborted) return;
    const matches = /^a\s*\+\s*b$/.test(text.trim());
    const label = !text.trim() ? '无建议' : matches ? '加法匹配' : '收到文本';
    this.status(label, 'detail');
    message(
      [
        label,
        prepared.path,
        first === undefined ? '' : '首段 ' + first + ' ms',
        '总计 ' + (Date.now() - start) + ' ms',
        shortName(model),
      ]
        .filter(Boolean)
        .join(' · ')
    );
  }
}
