import * as v from 'vscode';
import { setTimeout as delay } from 'node:timers/promises';
import { ProjectContext } from './context';
import { clean, fragment, replacement, variants } from './candidate';
import { category } from '../api/client';
import { modelFor, Session, config } from '../session';
import { languageEnabled } from '../config';

type Cache = {
  doc: v.TextDocument;
  model: string;
  before: string;
  after: string;
  insert: string;
  deps: v.Uri[];
  expires: number;
  version: number;
};
type Request = {
  doc: v.TextDocument;
  version: number;
  pos: v.Position;
  controller: AbortController;
  seq: number;
};
export class Inline implements v.InlineCompletionItemProvider, v.Disposable {
  private cache?: Cache;
  private issued?: v.TextDocument;
  private active?: Request;
  private seq = 0;
  private lastKey = 0;
  private lastEdited?: { doc: v.TextDocument; version: number };
  private speed = 150;
  private latency = 100;
  private pressure = 0;
  private stats = { calls: 0, hit: 0, cancel: 0, filtered: 0, returned: 0, errors: 0 };
  private last = '';
  paused = false;
  workspaceOff = false;
  constructor(
    private project: ProjectContext,
    private session: Session
  ) {}
  private status(s: string) {
    this.session.status(s, 'detail');
  }
  get summary() {
    const s = this.stats;
    return (
      '调用 ' +
      s.calls +
      ' · 复用 ' +
      s.hit +
      ' · 取消 ' +
      s.cancel +
      ' · 过滤 ' +
      s.filtered +
      ' · 错误 ' +
      s.errors +
      ' · 返回 ' +
      s.returned +
      '\n' +
      this.last
    );
  }
  // Native suggestions can survive an undo or setting change even after a provider
  // returns no result. Dismiss a candidate we issued when its policy is revoked.
  private dismiss() {
    if (this.issued && this.issued === v.window.activeTextEditor?.document)
      void v.commands.executeCommand('editor.action.inlineSuggest.hide').then(undefined, () => {});
  }
  clear() {
    this.dismiss();
    this.issued = undefined;
    this.lastEdited = undefined;
    this.cancel();
    this.cache = undefined;
    this.last = '';
    this.stats = { calls: 0, hit: 0, cancel: 0, filtered: 0, returned: 0, errors: 0 };
  }
  dispose() {
    this.clear();
  }
  cancel() {
    this.seq++;
    if (this.active) {
      this.active.controller.abort();
      this.active = undefined;
      this.stats.cancel++;
      this.pressure = Math.min(1, this.pressure * 0.8 + 0.2);
    }
  }
  move(editor?: v.TextEditor) {
    const a = this.active;
    if (this.lastEdited?.doc !== editor?.document) this.lastEdited = undefined;
    if (this.issued?.isClosed) this.issued = undefined;
    if (!editor || this.cache?.doc !== editor.document) this.cache = undefined;
    if (a && (!editor || !this.matches(a))) {
      this.cancel();
      this.status('已取消');
    }
  }
  change(e: v.TextDocumentChangeEvent) {
    if (!e.contentChanges.length) return;
    if (e.document === v.window.activeTextEditor?.document) {
      const now = Date.now();
      this.speed = 0.7 * this.speed + 0.3 * Math.min(300, now - this.lastKey);
      this.lastKey = now;
      this.lastEdited = { doc: e.document, version: e.document.version };
    }
    if (this.active) {
      this.cancel();
      this.status('已取消');
    }
    const c = this.cache;
    if (!c) return;
    if (e.document !== c.doc && c.deps.some((u) => u.toString() === e.document.uri.toString()))
      this.dismiss();
    const edit = e.contentChanges[0];
    if (
      c.doc !== e.document ||
      e.contentChanges.length !== 1 ||
      edit.rangeLength !== 0 ||
      edit.rangeOffset !== c.before.length ||
      c.version + 1 !== c.doc.version ||
      !c.insert.startsWith(edit.text)
    ) {
      this.cache = undefined;
    } else {
      c.before += edit.text;
      c.insert = c.insert.slice(edit.text.length);
      c.version++;
      if (!c.insert.trim()) this.cache = undefined;
    }
  }
  reason(doc?: v.TextDocument) {
    if (!v.workspace.isTrusted) return '工作区未受信任';
    if (this.paused || this.workspaceOff) return this.paused ? '已暂停' : '本工作区已关闭';
    if (
      !doc ||
      doc.uri.scheme !== 'file' ||
      !v.workspace.getWorkspaceFolder(doc.uri) ||
      doc.isClosed ||
      doc.isUntitled
    )
      return '不支持当前编辑器';
    if (!v.workspace.getConfiguration('editor', doc).get('inlineSuggest.enabled', true))
      return '编辑器已禁用行内建议';
    if (!languageEnabled(config(), doc.languageId)) return '当前语言已禁用';
    const e = v.window.activeTextEditor;
    if (e?.document !== doc || e.selections.length !== 1 || !e.selection.isEmpty) return '多光标或选区';
    return '';
  }
  private matches(a: Request) {
    const editor = v.window.activeTextEditor;
    return (
      !a.controller.signal.aborted &&
      this.seq === a.seq &&
      v.workspace.isTrusted &&
      !a.doc.isClosed &&
      a.doc.version === a.version &&
      editor?.document === a.doc &&
      editor.selections.length === 1 &&
      editor.selection.isEmpty &&
      editor.selection.active.isEqual(a.pos)
    );
  }
  async provideInlineCompletionItems(
    doc: v.TextDocument,
    pos: v.Position,
    ctx: v.InlineCompletionContext,
    token: v.CancellationToken
  ) {
    const started = Date.now();
    this.cancel();
    const reason = this.reason(doc);
    if (reason) {
      this.session.status(
        reason,
        this.paused || this.workspaceOff || !v.workspace.isTrusted ? 'bar' : 'detail'
      );
      return;
    }
    const selected = ctx.selectedCompletionInfo;
    if (selected && (!selected.range.isSingleLine || !selected.range.contains(pos))) return;
    const explicit = ctx.triggerKind === v.InlineCompletionTriggerKind.Invoke;
    if (!explicit && !config().baseUrl) {
      this.status('未配置 API');
      return;
    }
    const model = modelFor(doc.languageId);
    if (!model) {
      this.status('请选择模型');
      return;
    }
    const a = (this.active = {
      doc,
      pos,
      version: doc.version,
      controller: new AbortController(),
      seq: this.seq,
    });
    const signal = a.controller.signal;
    const valid = () =>
      !token.isCancellationRequested &&
      this.matches(a) &&
      !this.reason(doc) &&
      modelFor(doc.languageId) === model;
    const sub = token.onCancellationRequested(() => {
      if (this.active === a) {
        this.cancel();
        this.status('已取消');
      }
    });
    const finish = () => {
      sub.dispose();
      if (this.active === a) this.active = undefined;
    };

    try {
      if (!valid()) return;
      this.stats.calls++;
      const line = doc.lineAt(pos.line).text;
      const render = (insert: string) => {
        const items: v.InlineCompletionItem[] = [];
        for (const s of variants(insert)) {
          const r = replacement(
            line,
            pos.character,
            s,
            selected && {
              start: selected.range.start.character,
              end: selected.range.end.character,
              text: selected.text,
            }
          );
          if (r)
            items.push(new v.InlineCompletionItem(r.text, new v.Range(pos.line, r.start, pos.line, r.end)));
        }
        if (items.length) {
          this.issued = doc;
          this.stats.returned++;
          this.status('建议已返回');
          return items;
        }
        this.status('与选中项不兼容');
      };
      const c = this.cache;
      if (
        c &&
        c.doc === doc &&
        c.version === doc.version &&
        c.model === model &&
        c.expires > Date.now() &&
        c.before.length === doc.offsetAt(pos) &&
        c.before + c.after === doc.getText() &&
        (await this.project.allowed(doc)) &&
        (await this.project.valid(c.deps)) &&
        valid()
      ) {
        this.stats.hit++;
        this.last = '精确复用 ' + (Date.now() - started) + ' ms';
        return render(c.insert);
      }
      if (!valid()) return;
      this.cache = undefined;
      // VS Code may already wait after typing. Apply the remaining budget once.
      const elapsed =
        this.lastEdited?.doc === doc && this.lastEdited.version === doc.version
          ? Math.max(0, started - this.lastKey)
          : 0;
      const budget = explicit
        ? 0
        : Math.round(
            Math.min(
              150,
              80 +
                Math.max(0, 140 - this.speed) * 0.25 +
                this.pressure * 30 +
                Math.min(22, this.latency * 0.04)
            )
          );
      const debounce = Math.max(0, budget - elapsed);
      if (debounce) await delay(debounce, undefined, { signal });
      if (!valid()) return;
      this.status('等待补全');
      if (!(await this.project.allowed(doc))) {
        if (valid()) this.status('已过滤文件或敏感内容');
        return;
      }
      if (!valid()) return;
      const prepared = await this.session.prepare(model, signal);
      if (!prepared || !valid()) return;
      const { style, api } = prepared;
      const t0 = Date.now();
      const context = await this.project.build(doc, pos, style, explicit, signal);
      if (
        !context ||
        !valid() ||
        !(await this.project.allowed(doc)) ||
        !(await this.project.valid(context.dependencies))
      ) {
        if (valid()) this.status('已过滤上下文');
        return;
      }
      if (!valid()) return;
      const text = doc.getText(),
        offset = doc.offsetAt(pos),
        before = text.slice(0, offset),
        after = text.slice(offset);
      const sent = Date.now();
      let first = 0,
        usable = 0;
      const initial = await api.generate(model, 'fim', context.body, signal, (s) => {
        if (!first && s.trim()) first = Date.now();
        const candidate = fragment(s);
        if (candidate && clean(candidate, before, after)) usable ||= Date.now();
      });
      const network = Date.now() - sent;
      if (!valid()) return;
      const insert = clean(initial, before, after);
      if (!insert) {
        this.stats.filtered++;
        this.status(initial ? '已过滤候选' : '无建议');
        return;
      }
      usable ||= Date.now();
      if (!(await this.project.allowed(doc)) || !(await this.project.valid(context.dependencies)) || !valid())
        return;
      const saved: Cache = {
        doc,
        model,
        before,
        after,
        insert,
        deps: context.dependencies,
        expires: Date.now() + 30000,
        version: doc.version,
      };
      this.cache = saved;
      this.pressure *= 0.7;
      this.latency = 0.75 * this.latency + 0.25 * (Date.now() - sent);
      this.last = [
        model,
        '去抖 ' + debounce,
        '编辑至调用 ' + elapsed,
        '上下文 ' + (sent - t0),
        '发出至首文本 ' + (first ? first - sent : '—'),
        '发出至可用 ' + (usable - sent),
        '请求 ' + network,
        'provider ' + (Date.now() - started) + ' ms（不含绘制）',
      ]
        .filter(Boolean)
        .join(' · ');
      return render(insert);
    } catch (err) {
      if (valid()) {
        this.stats.errors++;
        if (category(err).startsWith('429')) this.pressure = 1;
        this.session.status(category(err));
      }
    } finally {
      a.controller.abort();
      finish();
    }
  }
}
