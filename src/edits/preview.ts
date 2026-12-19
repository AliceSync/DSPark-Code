import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { category, type CompletionBody } from '../api/client';
import { preferred, userSettings } from '../config';
import { isModelId } from '../api/models';
import {
  Delta,
  Region,
  contextualDelta,
  encodeEdit,
  matches,
  parseEdit,
  predictLine,
  relatedDefinition,
} from './protocol';

interface Services {
  allowed(doc: vscode.TextDocument): Promise<boolean>;
  sensitive(text: string): boolean;
  generate(
    model: string,
    body: CompletionBody,
    signal: AbortSignal,
    recheck: () => Promise<boolean>
  ): Promise<string>;
  status(text: string): void;
}

interface DocumentRef {
  doc: vscode.TextDocument;
  version: number;
}

interface Proposal {
  model: string;
  source: DocumentRef;
  doc: vscode.TextDocument;
  region: Region;
  replacement: string;
  left: vscode.Uri;
  right: vscode.Uri;
  ready: boolean;
}

const lifetime = 120_000;
const rootOf = (doc: vscode.TextDocument) => vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString();
const enabled = () => vscode.workspace.isTrusted && userSettings(vscode).nextEdit?.enabled === true;

function selected(doc: vscode.TextDocument) {
  const settings = userSettings(vscode);
  const model = settings.nextEdit?.model ?? preferred(settings, doc.languageId);
  return isModelId(model) ? model : undefined;
}

function alias(doc: vscode.TextDocument, name: 'target' | 'source') {
  const ext = extname(doc.uri.path);
  return name + (/^\.[a-z0-9]{1,12}$/i.test(ext) ? ext : '.txt');
}

function bounds(doc: vscode.TextDocument, first: number, last: number) {
  return new vscode.Range(doc.lineAt(first).range.start, doc.lineAt(last).range.end);
}

function snapshot(doc: vscode.TextDocument, first: number, last: number): Region {
  return {
    uri: doc.uri.toString(),
    root: rootOf(doc) ?? '',
    version: doc.version,
    first,
    last,
    count: doc.lineCount,
    original: doc.getText(bounds(doc, first, last)),
  };
}

function unchanged(doc: vscode.TextDocument, region: Region) {
  return (
    !doc.isClosed &&
    doc.version === region.version &&
    doc.lineCount === region.count &&
    region.first >= 0 &&
    region.last < doc.lineCount &&
    matches(region, snapshot(doc, region.first, region.last))
  );
}

// Retain the previous active line and at most one coalesced line change.
// The document object is never used to read another root's edit history.
class RecentEdit implements vscode.Disposable {
  private frame?: { doc: vscode.TextDocument; line: number; text: string; version: number };
  private delta?: Delta;
  private changedAt = 0;
  private deadline?: NodeJS.Timeout;
  private generation = 0;

  constructor(private readonly deps: Services) {}

  clear() {
    this.generation++;
    clearTimeout(this.deadline);
    this.delta = undefined;
    this.frame = undefined;
  }

  dispose() {
    this.clear();
  }

  private renew() {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.clear(), lifetime);
  }

  async follow(editor?: vscode.TextEditor) {
    this.clear();
    if (!editor || !enabled() || !selected(editor.document)) return;
    const ticket = this.generation;
    const doc = editor.document;
    if (
      !(await this.deps.allowed(doc)) ||
      ticket !== this.generation ||
      doc.isClosed ||
      vscode.window.activeTextEditor !== editor ||
      !enabled() ||
      !selected(doc)
    )
      return;
    this.capture(doc, editor.selection.active.line);
  }

  private capture(doc: vscode.TextDocument, line: number) {
    if (line < 0 || line >= doc.lineCount) return this.clear();
    const text = doc.lineAt(line).text;
    if (text.length > 600 || this.deps.sensitive(text)) return this.clear();
    this.frame = { doc, line, text, version: doc.version };
    this.renew();
  }

  move(editor: vscode.TextEditor) {
    if (!enabled() || !selected(editor.document) || editor !== vscode.window.activeTextEditor) return;
    if (!this.frame) {
      void this.follow(editor).catch(() => this.clear());
    } else if (this.frame.doc === editor.document && this.frame.line !== editor.selection.active.line) {
      this.capture(editor.document, editor.selection.active.line);
    }
  }

  change(event: vscode.TextDocumentChangeEvent) {
    const prev = this.frame;
    const doc = event.document;
    if (doc !== prev?.doc || !event.contentChanges.length) return;
    const edit = event.contentChanges[0]!;
    if (
      !enabled() ||
      !selected(doc) ||
      !edit.range.isSingleLine ||
      edit.range.start.line !== prev.line ||
      event.contentChanges.length !== 1 ||
      doc.version !== prev.version + 1 ||
      /[\r\n]/.test(edit.text)
    ) {
      return this.clear();
    }
    this.capture(doc, prev.line);
    if (!this.frame) return;
    const before =
      this.delta?.line === prev.line && this.delta.after === prev.text ? this.delta.before : prev.text;
    this.delta = before === this.frame.text ? undefined : { line: prev.line, before, after: this.frame.text };
    this.changedAt = Date.now();
  }

  get(doc: vscode.TextDocument) {
    const delta = this.delta;
    if (
      this.frame?.doc !== doc ||
      !delta ||
      Date.now() - this.changedAt > lifetime ||
      delta.line >= doc.lineCount ||
      doc.lineAt(delta.line).text !== delta.after
    )
      return undefined;
    return delta;
  }
}

export class NextEdit implements vscode.Disposable {
  private readonly recent: RecentEdit;
  private readonly listeners: vscode.Disposable[];
  private readonly refresh = new vscode.EventEmitter<vscode.Uri>();
  private running?: AbortController;
  private pending?: Proposal;
  private undo?: { doc: vscode.TextDocument; region: Region; previous: string };
  private expiry?: NodeJS.Timeout;
  private undoExpiry?: NodeJS.Timeout;
  private generation = 0;

  constructor(private readonly deps: Services) {
    this.recent = new RecentEdit(deps);
    const follow = (editor?: vscode.TextEditor) => {
      this.running?.abort();
      void this.recent.follow(editor).catch(() => this.recent.clear());
    };
    const invalidate = (doc: vscode.TextDocument) => {
      if (this.pending?.source.doc === doc || this.pending?.doc === doc) this.drop();
      if (this.undo?.doc === doc) this.undo = undefined;
    };
    const register = (name: string, action: () => Promise<void> | void) =>
      vscode.commands.registerCommand('dspark.' + name, async () => {
        try {
          await action();
        } catch {
          this.deps.status('下一处编辑操作失败');
        }
      });
    this.listeners = [
      this.refresh,
      this.recent,
      vscode.workspace.registerTextDocumentContentProvider('dspark-preview', {
        onDidChange: this.refresh.event,
        provideTextDocumentContent: (uri) => {
          const p = this.pending;
          if (!p) return '';
          if (uri.toString() === p.left.toString()) return p.region.original;
          if (uri.toString() === p.right.toString()) return p.replacement;
          return '';
        },
      }),
      vscode.window.onDidChangeActiveTextEditor(follow),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor !== vscode.window.activeTextEditor) return;
        this.running?.abort();
        this.recent.move(e.textEditor);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (!e.contentChanges.length || e.document.uri.scheme === 'dspark-preview') return;
        this.running?.abort();
        invalidate(e.document);
        this.recent.change(e);
      }),
      vscode.workspace.onDidCloseTextDocument(invalidate),
      register('nextJump', () => this.jump()),
      register('nextApply', () => this.apply()),
      register('nextReject', () => {
        this.running?.abort();
        this.drop();
        this.deps.status('已拒绝下一处修改');
      }),
      register('nextUndo', () => this.revert()),
    ];
    follow(vscode.window.activeTextEditor);
  }

  private drop() {
    clearTimeout(this.expiry);
    const p = this.pending;
    if (!p) return;
    this.pending = undefined;
    this.refresh.fire(p.left);
    this.refresh.fire(p.right);
    const tabs = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter(
        (tab) =>
          tab.input instanceof vscode.TabInputTextDiff && tab.input.original.toString() === p.left.toString()
      );
    if (tabs.length) void vscode.window.tabGroups.close(tabs, true).then(undefined, () => {});
  }

  clear() {
    this.generation++;
    this.running?.abort();
    this.recent.clear();
    this.drop();
    this.undo = undefined;
    clearTimeout(this.undoExpiry);
  }

  dispose() {
    this.clear();
    this.listeners.forEach((item) => item.dispose());
  }

  // This command is the only generation trigger. Typing never starts a second model.
  async preview(): Promise<void> {
    this.running?.abort();
    this.drop();
    const controller = (this.running = new AbortController());
    try {
      await this.request(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) this.deps.status(category(error));
    } finally {
      if (this.running === controller) this.running = undefined;
    }
  }

  private async target(origin: vscode.TextDocument, crossFile: boolean, signal: AbortSignal) {
    if (!crossFile) return origin;
    const others = vscode.workspace.textDocuments
      .filter((d) => d !== origin && !d.isClosed && rootOf(d) === rootOf(origin))
      .slice(0, 16);
    const candidates = [origin];
    for (const doc of others) {
      if (signal.aborted) return;
      if (await this.deps.allowed(doc)) candidates.push(doc);
    }
    if (candidates.length === 1) return origin;
    const choice = await vscode.window.showQuickPick(
      candidates.map((doc) => ({
        label: vscode.workspace.asRelativePath(doc.uri, false),
        description: doc === origin ? '当前文件' : undefined,
        doc,
      })),
      { title: 'DSPark Code · 选择要预览的文件' }
    );
    return choice?.doc;
  }

  private async request(signal: AbortSignal) {
    const status = this.deps.status;
    if (!enabled()) return status(vscode.workspace.isTrusted ? '下一处编辑未启用' : '工作区未受信任');
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selections.length !== 1) return status('请在单个编辑位置触发');
    const source = { doc: editor.document, version: editor.document.version };
    const selection = editor.selection;
    const caret = selection.active;
    const settings = userSettings(vscode).nextEdit;
    const model = selected(source.doc);
    if (!model) return status('请选择编辑模型');
    if (!rootOf(source.doc) || !(await this.deps.allowed(source.doc))) return status('已过滤当前文件');
    if (signal.aborted) return;
    const doc = await this.target(source.doc, settings?.crossFile === true, signal);
    if (signal.aborted || !doc || doc.isClosed) return;
    const same = doc === source.doc;
    const allowed = async () =>
      enabled() &&
      selected(source.doc) === model &&
      rootOf(doc) === rootOf(source.doc) &&
      (await this.deps.allowed(source.doc)) &&
      (same || (await this.deps.allowed(doc)));
    if (!(await allowed()) || signal.aborted) return;
    const sourceLines = source.doc.getText().split(/\r?\n/);
    const change = this.recent.get(source.doc);
    const history = change && contextualDelta(sourceLines, change);
    // Diagnostic locations guide the local target choice. Never send raw messages.
    const diagnostics = vscode.languages
      .getDiagnostics(doc.uri)
      .slice(0, 128)
      .filter((d) => d.severity === vscode.DiagnosticSeverity.Error)
      .map((d) => d.range.start.line)
      .slice(0, 16);
    let first: number | undefined;
    let last: number;
    if (same && !selection.isEmpty) {
      first = selection.start.line;
      last = selection.end.line - (selection.end.character ? 0 : 1);
    } else {
      first = predictLine(
        same ? sourceLines : doc.getText().split(/\r?\n/),
        same ? caret.line : 0,
        history,
        diagnostics,
        same
      );
      if (first === undefined) return status('未找到相关调用点或诊断');
      last = first;
    }
    if (first < 0 || last < first || last >= doc.lineCount || last - first >= 8)
      return status('请选择 1 至 8 行');
    const region = snapshot(doc, first, last);
    if (!matches(region, region) || region.original.length > 900) return status('编辑区域过长');
    const related = relatedDefinition(sourceLines, region, history, same);
    if (!same && !related) return status('未找到直接相关的定义或测试');
    const begin = Math.max(0, first - 12);
    const end = Math.min(doc.lineCount - 1, last + 12);
    const prefix = begin === first ? '' : doc.getText(bounds(doc, begin, first - 1)).slice(-1100) + '\n';
    const suffix = end === last ? '' : doc.getText(bounds(doc, last + 1, end)).slice(0, 1100);
    const anchor =
      same && caret.line >= first && caret.line <= last
        ? doc.offsetAt(caret) - doc.offsetAt(doc.lineAt(first).range.start)
        : doc.lineAt(first).firstNonWhitespaceCharacterIndex;
    const input = {
      source: alias(source.doc, 'source'),
      target: alias(doc, same ? 'source' : 'target'),
      related,
      history,
      prefix,
      suffix,
      anchor,
      original: region.original,
    };
    const body = encodeEdit(input);
    if (!body || this.deps.sensitive(body.prompt)) return status('已过滤编辑上下文');
    const valid = () =>
      !signal.aborted &&
      selected(source.doc) === model &&
      !source.doc.isClosed &&
      source.version === source.doc.version &&
      editor === vscode.window.activeTextEditor &&
      editor.selection.isEqual(selection) &&
      unchanged(doc, region);
    if (!valid()) return;
    status('生成预览中');
    const raw = await this.deps.generate(
      model,
      body,
      signal,
      async () => valid() && (await allowed()) && valid()
    );
    if (!valid() || !(await allowed()) || !valid()) return;
    const output = parseEdit(raw, region.original);
    if (!output || this.deps.sensitive(output)) return status('无有效编辑建议');
    const replacement = doc.eol === vscode.EndOfLine.CRLF ? output.replace(/\n/g, '\r\n') : output;
    const key = randomUUID();
    const left = vscode.Uri.parse(`dspark-preview:/${key}/original`);
    const right = vscode.Uri.parse(`dspark-preview:/${key}/proposed`);
    const proposal: Proposal = { model, source, doc, region, left, right, replacement, ready: false };
    this.pending = proposal;
    this.expiry = setTimeout(() => this.drop(), lifetime);
    this.running = undefined;
    const lines = first === last ? String(first + 1) : `${first + 1}–${last + 1}`;
    await vscode.commands.executeCommand('vscode.diff', left, right, `DSPark · 第 ${lines} 行`, {
      preview: true,
      viewColumn: vscode.ViewColumn.Beside,
    });
    if (this.pending !== proposal) return;
    proposal.ready = true;
    status('已预览，等待确认');
    void vscode.window
      .showInformationMessage('DSPark · 修改预览', '跳转', '应用…', '拒绝')
      .then((action) => {
        if (this.pending !== proposal) return;
        if (action === '跳转') return this.jump();
        if (action === '应用…') return this.apply();
        if (action === '拒绝') this.drop();
      })
      .then(undefined, () => status('下一处编辑操作失败'));
  }

  private async validProposal(p: Proposal) {
    return (
      p.ready &&
      enabled() &&
      selected(p.source.doc) === p.model &&
      (await this.deps.allowed(p.source.doc)) &&
      (await this.deps.allowed(p.doc)) &&
      p === this.pending &&
      !p.source.doc.isClosed &&
      p.source.doc.version === p.source.version &&
      rootOf(p.source.doc) === p.region.root &&
      unchanged(p.doc, p.region)
    );
  }

  private async jump() {
    const p = this.pending;
    if (!p || !(await this.validProposal(p))) return this.deps.status('没有有效预览');
    await vscode.window.showTextDocument(p.doc, {
      viewColumn:
        vscode.window.visibleTextEditors.find((e) => e.document === p.doc)?.viewColumn ??
        vscode.ViewColumn.Active,
      preview: false,
      selection: bounds(p.doc, p.region.first, p.region.last),
    });
    this.deps.status('已跳转');
  }

  private async apply() {
    const p = this.pending;
    if (!p || !(await this.validProposal(p))) return this.deps.status('没有有效预览');
    const { first, last } = p.region;
    const action = await vscode.window.showQuickPick(['取消', '应用'], {
      title: '确认写入预览中的修改？',
      placeHolder:
        vscode.workspace.asRelativePath(p.doc.uri, false) + ' · 第 ' + (first + 1) + '–' + (last + 1) + ' 行',
    });
    if (action !== '应用') return;
    if (!(await this.validProposal(p))) return this.deps.status('内容或权限已变化，请重新预览');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(p.doc.uri, bounds(p.doc, first, last), p.replacement);
    const generation = this.generation;
    this.drop();
    if (!(await vscode.workspace.applyEdit(edit))) return this.deps.status('未能应用编辑');
    const end = first + p.replacement.split('\n').length - 1;
    if (generation === this.generation && !p.doc.isClosed && end < p.doc.lineCount) {
      const region = snapshot(p.doc, first, end);
      if (region.original === p.replacement && region.version === p.region.version + 1) {
        this.undo = { doc: p.doc, region, previous: p.region.original };
        clearTimeout(this.undoExpiry);
        this.undoExpiry = setTimeout(() => {
          this.undo = undefined;
        }, lifetime);
      }
    }
    this.deps.status('已应用修改');
  }

  private async revert() {
    const u = this.undo;
    if (
      !u ||
      !enabled() ||
      !(await this.deps.allowed(u.doc)) ||
      this.undo !== u ||
      !unchanged(u.doc, u.region)
    ) {
      return this.deps.status('没有可安全撤销的建议');
    }
    const edit = new vscode.WorkspaceEdit();
    edit.replace(u.doc.uri, bounds(u.doc, u.region.first, u.region.last), u.previous);
    this.undo = undefined;
    this.deps.status((await vscode.workspace.applyEdit(edit)) ? '已撤销上次建议' : '撤销失败');
  }
}
