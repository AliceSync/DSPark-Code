import type { Memento } from 'vscode';
import { createHash } from 'node:crypto';
import { isModelId } from './models';

type Saved = { scope: string; models: string[] };
const store = 'dspark.modelIds';
const limit = 12;

export function historyId(endpointId: string, key: string) {
  return createHash('sha256')
    .update(JSON.stringify([endpointId, key]))
    .digest('hex');
}

function clean(ids: unknown[]) {
  return [...new Set(ids.filter(isModelId))].slice(0, 4096);
}

export class ModelHistory {
  constructor(private state: Pick<Memento, 'get' | 'update'>) {}

  private entries(): Saved[] {
    const entries = this.state.get<Saved[]>(store);
    if (!Array.isArray(entries)) return [];
    return entries
      .filter(
        (e) => e && typeof e.scope === 'string' && /^[a-f0-9]{64}$/.test(e.scope) && Array.isArray(e.models)
      )
      .slice(0, limit)
      .map((e) => ({ scope: e.scope, models: clean(e.models) }));
  }
  read(scope: string) {
    return this.entries().find((e) => e.scope === scope)?.models;
  }
  async save(scope: string, models?: string[]) {
    const entries = this.entries().filter((e) => e.scope !== scope);
    if (models) entries.unshift({ scope, models: clean(models) });
    await this.state.update(store, entries.length ? entries.slice(0, limit) : undefined);
  }
}
