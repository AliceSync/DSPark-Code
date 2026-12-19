import type { PromptStyle } from '../api/models';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { lstat } from 'node:fs/promises';
import { checkPath, FILE_LIMIT, readBounded, ruleNames, sensitive } from './policy';
import { excerpt, buildPrompt, Fragment, importHints } from './prompt';
export { sensitive } from './policy';

type Doc = vscode.TextDocument;
type Uri = vscode.Uri;
type Pointer = { uri: Uri; line?: number; names: string[] };
type Related = Fragment & { uri: Uri; digest: string };
type Snapshot = { epoch: number; folder: string; files: { uri: Uri; digest: string }[] };
type Semantic = { external: Pointer[]; anchors: string[] };
type Definition = vscode.Location | vscode.DefinitionLink;

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const usable = (uri: Uri) => uri.scheme === 'file' && !uri.authority && !uri.query && !uri.fragment;
const empty = (): Semantic => ({ external: [], anchors: [] });

function remember<T>(map: Map<string, T>, key: string, value: T, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

function deadline<T>(task: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    task.then(resolve, () => resolve(fallback)).finally(() => clearTimeout(timer));
  });
}

function importTargets(api: typeof vscode, uri: Uri, hint: ReturnType<typeof importHints>[number]): Uri[] {
  const directory = path.dirname(uri.fsPath);
  if (hint.python) {
    const dots = hint.module.match(/^\.+/)?.[0].length ?? 0;
    const branch = hint.module.slice(dots).replaceAll('.', '/');
    if (!branch) return [];
    const base = path.resolve(directory, '../'.repeat(Math.max(0, dots - 1)), branch);
    return [base + '.py', path.join(base, '__init__.py')].map((file) => api.Uri.file(file));
  }
  if (/[\\:\0?#]/.test(hint.module)) return [];
  const base = path.resolve(directory, hint.module);
  const names = /\.jsx?$/.test(base)
    ? [base.replace(/\.jsx?$/, '.ts'), base.replace(/\.jsx?$/, '.tsx'), base]
    : /\.[mc]?tsx?$/.test(base)
      ? [base]
      : ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js'].map(
          (ext) => base + ext
        );
  return names.map((file) => api.Uri.file(file));
}

export class ProjectContext implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly recent = new Map<string, { uri: Uri; when: number }>();
  private readonly snippets = new Map<string, { key: string; related: Related }>();
  private readonly symbols = new Map<string, { key: string; value: Promise<Semantic> }>();
  private snapshots = new WeakMap<Uri[], Snapshot>();
  private epoch = 0;
  private searching = 0;
  private fetching = 0;

  constructor(
    invalidate: () => void,
    private readonly api: typeof vscode = require('vscode')
  ) {
    const rules = this.api.workspace.createFileSystemWatcher('**/{.gitignore,.dsparkignore}');
    const policy = () => {
      this.clear();
      invalidate();
    };
    const forget = (uri: Uri) => {
      if (ruleNames.includes(path.basename(uri.fsPath).toLowerCase())) {
        policy();
        return;
      }
      this.snippets.delete(uri.toString());
      this.symbols.delete(uri.toString());
    };
    this.subscriptions.push(
      rules,
      rules.onDidChange(policy),
      rules.onDidCreate(policy),
      rules.onDidDelete(policy),
      this.api.workspace.onDidChangeTextDocument((e) => {
        if (!e.contentChanges.length) return;
        forget(e.document.uri);
        if (this.api.workspace.isTrusted && this.folderOf(e.document.uri)) {
          remember(this.recent, e.document.uri.toString(), { uri: e.document.uri, when: Date.now() }, 32);
        }
      }),
      this.api.workspace.onDidCloseTextDocument((doc) => forget(doc.uri)),
      this.api.workspace.onDidChangeWorkspaceFolders(policy),
      this.api.workspace.onDidGrantWorkspaceTrust(policy)
    );
  }

  clear(): void {
    this.epoch++;
    this.recent.clear();
    this.snippets.clear();
    this.symbols.clear();
    this.snapshots = new WeakMap();
  }

  dispose(): void {
    this.clear();
    for (const d of this.subscriptions) d.dispose();
  }

  private folderOf(uri: Uri) {
    const folder = usable(uri) ? this.api.workspace.getWorkspaceFolder(uri)?.uri : undefined;
    return folder && usable(folder) ? folder.fsPath : undefined;
  }

  private open(uri: Uri) {
    return this.api.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
  }

  private async inspect(uri: Uri, folder: string, doc = this.open(uri)) {
    if (!this.api.workspace.isTrusted || this.folderOf(uri) !== folder || doc?.isClosed) return;
    const config = this.api.workspace
      .getConfiguration('dspark.config', doc ?? uri)
      .inspect<string[]>('exclude');
    const exclude = [
      config?.globalValue,
      config?.globalLanguageValue,
      config?.workspaceValue,
      config?.workspaceFolderValue,
      config?.workspaceLanguageValue,
      config?.workspaceFolderLanguageValue,
    ].filter((a): a is string[] => a !== undefined);
    if (
      exclude.some(
        (a) => !Array.isArray(a) || a.some((rule) => typeof rule !== 'string' || /[\r\n]/.test(rule))
      )
    )
      return;
    const drafts = new Map<string, string>();
    for (const d of this.api.workspace.textDocuments) {
      if (d.isDirty && usable(d.uri) && ruleNames.includes(path.basename(d.uri.fsPath).toLowerCase())) {
        drafts.set(d.uri.fsPath, d.getText());
      }
    }
    // A workspace setting cannot negate a user exclusion.
    const rules = exclude.flat().filter((rule) => !rule.trimStart().startsWith('!'));
    const file = await checkPath(folder, uri.fsPath, rules, (name) => drafts.get(name));
    if (!file || !this.api.workspace.isTrusted || doc?.isClosed) return;
    try {
      const text = doc ? doc.getText() : await readBounded(uri.fsPath);
      if (text.length > FILE_LIMIT || Buffer.byteLength(text) > FILE_LIMIT || sensitive(text)) return;
      return { text, name: file.name, digest: digest(text) };
    } catch {
      return;
    }
  }

  async allowed(doc: Doc): Promise<boolean> {
    const folder = this.folderOf(doc.uri);
    return !!folder && !!(await this.inspect(doc.uri, folder, doc));
  }

  async valid(dependencies: Uri[]): Promise<boolean> {
    const snapshot = this.snapshots.get(dependencies);
    if (!snapshot || !this.api.workspace.isTrusted || snapshot.epoch !== this.epoch) return false;
    if (
      snapshot.files.length &&
      this.api.workspace.getConfiguration('dspark.config').inspect<boolean>('retrieval')?.globalValue ===
        false
    )
      return false;
    const matches = await Promise.all(
      snapshot.files.map(async (f) => (await this.inspect(f.uri, snapshot.folder))?.digest === f.digest)
    );
    return this.api.workspace.isTrusted && snapshot.epoch === this.epoch && matches.every(Boolean);
  }

  private semantic(doc: Doc, pos: vscode.Position): Promise<Semantic> {
    const id = doc.uri.toString();
    const key = [doc.version, pos.line, pos.character].join('/');
    const cached = this.symbols.get(id);
    if (cached?.key === key) return cached.value;
    // Provider commands do not have cancellation tokens. Bound even abandoned calls.
    if (this.searching >= 2) return Promise.resolve(empty());
    this.searching++;
    const task = this.resolveSymbols(doc, pos)
      .catch(empty)
      .finally(() => this.searching--);
    remember(this.symbols, id, { key, value: task }, 12);
    return task;
  }

  private async resolveSymbols(doc: Doc, pos: vscode.Position): Promise<Semantic> {
    const start = Math.max(0, pos.character - 256);
    const line = doc.lineAt(pos.line).text.slice(start, pos.character);
    const token = line.match(/([\w$\p{L}]+)(?:\(\))?\s*(?:\??\.[\w$]*)?$/u);
    const near = this.api.languages
      .getDiagnostics(doc.uri)
      .slice(0, 64)
      .find((d) => d.range.start.line === pos.line);
    const at = token
      ? new this.api.Position(pos.line, start + token.index! + token[1].length - 1)
      : near?.range.start;
    const locate = async (kind: string) => {
      if (!at) return [];
      try {
        const result = await this.api.commands.executeCommand<Definition[]>(
          'vscode.execute' + kind + 'Provider',
          doc.uri,
          at
        );
        return result && result.length <= 24 ? result : [];
      } catch {
        return [];
      }
    };
    const scopes = async () => {
      try {
        const symbols = await this.api.commands.executeCommand<vscode.DocumentSymbol[]>(
          'vscode.executeDocumentSymbolProvider',
          doc.uri
        );
        if (!symbols || symbols.length > 512) return [];
        const lines: number[] = [];
        let level = symbols;
        for (let i = 0; level && i < 5; i++) {
          const container = level.slice(0, 128).find((s) => s.range?.contains(pos));
          if (!container) break;
          lines.push(container.range.start.line);
          level = container.children;
        }
        return lines.reverse();
      } catch {
        return [];
      }
    };
    const [types, definitions, lines] = await Promise.all([
      locate('TypeDefinition'),
      locate('Definition'),
      scopes(),
    ]);
    const external: Pointer[] = [];
    for (const d of types.concat(definitions)) {
      const [uri, target] = 'targetUri' in d ? [d.targetUri, d.targetRange] : [d.uri, d.range];
      if (uri.toString() === doc.uri.toString()) lines.push(target.start.line);
      else if (usable(uri)) external.push({ uri, line: target.start.line, names: [] });
    }
    const anchors = lines
      .slice(0, 8)
      .filter((n) => n >= 0 && n < pos.line)
      .map((n) => doc.lineAt(n).text.slice(0, 256));
    return { external: external.slice(0, 3), anchors };
  }

  private async related(pointer: Pointer, folder: string, epoch: number): Promise<Related | undefined> {
    const { uri, names, line } = pointer;
    const file = await this.inspect(uri, folder);
    if (!file || epoch !== this.epoch) return;
    const key = [file.digest, line, ...names].join('/');
    const id = uri.toString();
    const entry = this.snippets.get(id);
    if (entry?.key === key) return entry.related;
    const code = excerpt(file.text, names, line);
    if (!code) return;
    const related = { uri, name: file.name, code, digest: file.digest };
    remember(this.snippets, id, { key, related }, 32);
    return related;
  }

  private async gather(
    doc: Doc,
    text: string,
    offset: number,
    folder: string,
    epoch: number,
    signal: AbortSignal
  ) {
    const hints = importHints(text, offset, doc.languageId);
    const pending = hints.map(async (hint) => {
      for (const uri of importTargets(this.api, doc.uri, hint)) {
        if (signal.aborted || epoch !== this.epoch) return;
        if (this.folderOf(uri) !== folder || uri.toString() === doc.uri.toString()) continue;
        // A denied module must not redirect retrieval to a same-named sibling.
        try {
          if (!(await lstat(uri.fsPath)).isFile()) return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return;
        }
        return this.related({ uri, names: hint.names }, folder, epoch);
      }
    });
    // Go packages share declarations across files. Restrict fallback to recent local siblings.
    if (doc.languageId === 'go') {
      const pkg = text.match(/^package\s+(\w+)/m)?.[1];
      const names = text
        .slice(Math.max(0, offset - 400), offset)
        .match(/\b[A-Z]\w*/g)
        ?.slice(-6);
      if (pkg && names)
        for (const item of [...this.recent.values()].reverse()) {
          if (pending.length >= 3) break;
          const uri = item.uri;
          if (
            uri.toString() === doc.uri.toString() ||
            Date.now() - item.when > 120000 ||
            path.dirname(uri.fsPath) !== path.dirname(doc.uri.fsPath) ||
            !uri.fsPath.endsWith('.go')
          )
            continue;
          if (
            this.open(uri)
              ?.getText()
              .match(/^package\s+(\w+)/m)?.[1] !== pkg
          )
            continue;
          pending.push(this.related({ uri, names }, folder, epoch));
        }
    }
    return (await Promise.all(pending)).filter((f): f is Related => !!f);
  }

  async build(doc: Doc, pos: vscode.Position, style: PromptStyle, manual: boolean, signal: AbortSignal) {
    const folder = this.folderOf(doc.uri);
    const epoch = this.epoch,
      version = doc.version;
    if (!folder || signal.aborted) return;
    const current = await this.inspect(doc.uri, folder, doc);
    if (!current || signal.aborted || doc.version !== version || epoch !== this.epoch) return;
    const text = current.text;
    const offset = doc.offsetAt(pos);
    let anchored: string[] = [];
    let related: Related[] = [];
    const setting = this.api.workspace.getConfiguration('dspark.config', doc).inspect<boolean>('retrieval');
    if (style !== 'plain' && style !== 'seed' && (setting?.globalValue ?? true) && this.fetching < 2) {
      const ms = manual ? 90 : 24;
      const semantic = deadline(this.semantic(doc, pos), ms, empty());
      this.fetching++;
      const task = this.gather(doc, text, offset, folder, epoch, signal).finally(() => this.fetching--);
      const [lexical, resolved] = await Promise.all([deadline(task, ms, []), semantic]);
      anchored = resolved.anchors;
      related = lexical;
      const external = resolved.external.filter((p) => this.folderOf(p.uri) === folder);
      if (external.length && !signal.aborted && epoch === this.epoch) {
        const actual = await deadline(
          Promise.all(external.map((p) => this.related(p, folder, epoch))),
          manual ? 35 : 10,
          []
        );
        const typed = actual.filter((f): f is Related => !!f);
        related = typed.length
          ? typed
          : lexical.filter((f) => external.some((p) => p.uri.toString() === f.uri.toString()));
      }
    }
    if (signal.aborted || epoch !== this.epoch || doc.version !== version || !this.api.workspace.isTrusted)
      return;
    const files = related.filter((f, i) => related.findIndex((b) => b.name === f.name) === i);
    const result = buildPrompt(
      style,
      manual,
      current.name,
      text.slice(0, offset),
      text.slice(offset),
      files,
      anchored
    );
    if (!result) return;
    const chosen = result.used.map((index) => files[index]);
    const dependencies = chosen.map((f) => f.uri);
    this.snapshots.set(dependencies, {
      epoch,
      folder,
      files: chosen.map(({ uri, digest }) => ({ uri, digest })),
    });
    if (!(await this.valid(dependencies)) || doc.version !== version || signal.aborted) return;
    const { used, ...body } = result;
    return { body, dependencies };
  }
}
