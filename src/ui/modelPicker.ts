import type * as v from 'vscode';
import { category } from '../api/client';
import { isModelId } from '../api/models';

export type Target = 'default' | 'language' | 'next-edit';
type Choice = { kind: 'select'; id: string } | { kind: 'inherit' } | { kind: 'key' };
type Row = v.QuickPickItem & { choice?: Choice };

export function buildRows(catalog: string[], target: Target, current: string, fallback: string): Row[] {
  const ids = [...new Set(catalog.filter(isModelId))];
  // Keep server order except for the current selection.
  const selected = ids.indexOf(current);
  if (selected > 0) ids.unshift(...ids.splice(selected, 1));
  const rows: Row[] = ids.map((id) => ({
    label: (id === current ? '$(check) ' : '$(circle-outline) ') + id,
    choice: { kind: 'select', id },
  }));
  if (target !== 'default') {
    const row: Row = {
      label: (current ? '$(link) ' : '$(check) ') + (target === 'language' ? '跟随默认模型' : '跟随补全模型'),
      description: isModelId(fallback) ? fallback : undefined,
      choice: { kind: 'inherit' },
    };
    if (current) rows.push(row);
    else rows.unshift(row);
  }
  return rows;
}

export interface Options {
  target: Target;
  title: string;
  current: string;
  fallback: string;
  signal: AbortSignal;
  history?: string[];
  sync?: boolean;
  load: (signal: AbortSignal) => Promise<string[]>;
  report: (s: string) => void;
}

export async function pickModel(api: typeof v, options: Options): Promise<Choice | undefined> {
  if (options.signal.aborted) return;
  const picker = api.window.createQuickPick<Row>();
  const refresh = { iconPath: new api.ThemeIcon('refresh'), tooltip: '同步模型' };
  picker.buttons = [refresh];
  picker.matchOnDescription = true;
  picker.title = options.title;
  return new Promise((resolve) => {
    let finished = false;
    let latest = options.history;
    let request: AbortController | undefined;
    const close = (choice?: Choice) => {
      if (finished) return;
      finished = true;
      request?.abort();
      options.signal.removeEventListener('abort', cancel);
      picker.dispose();
      resolve(choice);
    };
    const cancel = () => close();
    const present = (snapshot: string[], state: 'history' | 'synced' | 'stale', reason?: string) => {
      const rows = buildRows(snapshot, options.target, options.current, options.fallback);
      const source = state === 'stale' ? '同步失败，显示历史' : state === 'history' ? '历史' : '已同步';
      picker.title = options.title + ' · ' + source;
      picker.placeholder = reason ?? '搜索模型';
      picker.items = rows.length ? rows : [{ label: '$(info) 暂无可选模型', description: '请检查权限' }];
      if (!picker.value) picker.activeItems = rows[0]?.choice ? [rows[0]] : [];
      if (state === 'synced' && !rows.some((r) => r.choice?.kind === 'select'))
        options.report('没有可选模型');
    };
    const reload = async () => {
      if (finished || request || picker.busy) return;
      const job = (request = new AbortController());
      const valid = () => !finished && job === request && !job.signal.aborted && !options.signal.aborted;
      picker.busy = true;
      picker.value = '';
      picker.title = options.title + ' · 同步中…';
      picker.placeholder = '搜索模型';
      try {
        const snapshot = await options.load(job.signal);
        if (!valid()) return;
        present(snapshot, 'synced');
        latest = snapshot;
      } catch (err) {
        if (!valid()) return;
        const reason = category(err);
        // New row objects make a late acceptance from before the refresh invalid,
        // even if the failed sync restores the same model IDs.
        const auth = /^(401|403) /.test(reason);
        if (latest) present(latest, 'stale', auth ? undefined : reason);
        else {
          picker.title = options.title + ' · 同步失败';
          picker.placeholder = '点击刷新重试';
          picker.items = [{ label: '$(warning) ' + reason }];
          picker.activeItems = [];
        }
        if (auth) {
          const row: Row = {
            label: '$(key) 设置密钥并重新同步',
            description: reason,
            choice: { kind: 'key' },
          };
          picker.items = latest ? [row, ...picker.items] : [row];
          picker.activeItems = [row];
        }
        options.report(reason);
      } finally {
        if (!finished && job === request) {
          request = undefined;
          picker.busy = false;
        }
      }
    };
    options.signal.addEventListener('abort', cancel, { once: true });
    picker.onDidHide(cancel);
    picker.onDidTriggerButton(() => void reload());
    picker.onDidAccept(() => {
      if (finished || request || picker.busy) return;
      const row = picker.selectedItems[0] ?? picker.activeItems[0];
      if (!row?.choice || !picker.items.includes(row)) return;
      close(row.choice);
    });
    // An empty model list is a successful sync too. Only undefined means no history.
    if (latest) present(latest, 'history');
    if (!latest || options.sync) void reload();
    if (finished) return;
    picker.show();
  });
}
