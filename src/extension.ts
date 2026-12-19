import * as v from 'vscode';
import { ProjectContext, sensitive } from './inline/context';
import { category } from './api/client';
import { Inline } from './inline/provider';
import { Session, host, modelFor, config, type StatusDisplay } from './session';
import { languageEnabled, writeSettings } from './config';
import { generationPaths, shortName } from './api/models';
import { NextEdit } from './edits/preview';
export { secretId } from './session';

export function activate(ctx: v.ExtensionContext) {
  const bar = v.window.createStatusBarItem('dspark', v.StatusBarAlignment.Right, 99);
  bar.name = 'DSPark Code';
  bar.command = 'dspark.menu';
  const modelBar = v.window.createStatusBarItem('dspark.model', v.StatusBarAlignment.Right, 98);
  modelBar.name = 'DSPark Code · 选择补全模型';
  function updateModel() {
    const lang = v.window.activeTextEditor?.document.languageId;
    const prefs = config();
    const scoped = lang && prefs.languageModels?.[lang];
    const selected = prefs.baseUrl && (scoped || prefs.model);
    modelBar.text = (selected ? shortName(selected) : '选择模型') + ' $(chevron-down)';
    modelBar.tooltip = scoped ? lang + ' 补全模型' : '选择补全模型';
    modelBar.command = scoped ? 'dspark.selectLanguageModel' : 'dspark.selectModel';
    modelBar.show();
  }
  let last = '';
  const status = (s: string, display: StatusDisplay = 'bar'): void => {
    last = s;
    // Keep the two click targets stationary during normal typing.
    const icon =
      display === 'busy'
        ? 'loading~spin'
        : provider.paused || provider.workspaceOff
          ? 'debug-pause'
          : 'sparkle';
    bar.text = '$(' + icon + ') DSPark' + (display === 'bar' ? ' · ' + s : '');
    bar.tooltip = host + ' · ' + s;
    bar.show();
  };
  const session = new Session(ctx, status);
  const project = new ProjectContext(() => reset(false));
  const provider = new Inline(project, session);
  const next = new NextEdit({
    status,
    sensitive,
    allowed: (doc) =>
      provider.paused || provider.workspaceOff ? Promise.resolve(false) : project.allowed(doc),
    generate: async (model, body, signal, recheck) => {
      const prepared = await session.prepare(model, signal);
      if (!prepared || signal.aborted || sensitive(body.prompt) || !(await recheck()) || signal.aborted)
        return '';
      return prepared.api.generate(model, 'next-edit', body, signal, () => {});
    },
  });
  function reset(connection: boolean) {
    updateModel();
    provider.clear();
    next.clear();
    project.clear();
    session.clear(connection);
    if (provider.paused) status('已暂停');
    else if (provider.workspaceOff) status('本工作区已关闭');
    else if (!v.workspace.isTrusted) status('工作区未受信任');
    else status(config().baseUrl ? '待命' : '未配置 API', 'detail');
  }
  const { workspace: w, window: win, commands } = v;
  const register = (key: string, fn: () => unknown) => {
    ctx.subscriptions.push(
      commands.registerCommand('dspark.' + key, async () => {
        try {
          await fn();
        } catch (e) {
          status(category(e));
          void win.showWarningMessage('DSPark · ' + category(e));
        }
      })
    );
  };
  register('selectApi', () => session.selectApi());
  register('selectModel', () => session.select());
  register('syncModels', () => session.select('default', true));
  register('clearHistory', () => session.clearHistory());
  register('settings', () => commands.executeCommand('workbench.action.openSettings', '@id:dspark.config'));
  register('selectLanguageModel', () => session.select('language'));
  register('selectNextModel', () => session.select('next-edit'));
  register('configure', () => session.setup());
  register('setKey', () => session.setKey());
  register('deleteKey', () => session.remove());
  register('check', () => session.check());
  register('probe', () => session.probe());
  register('trigger', () => commands.executeCommand('editor.action.inlineSuggest.trigger'));
  register('nextEdit', () => next.preview());
  register('clear', () => {
    reset(false);
    status('内存缓存已清空');
  });
  register('pause', () => {
    provider.paused = !provider.paused;
    reset(false);
  });
  register('workspace', () => {
    provider.workspaceOff = !provider.workspaceOff;
    reset(false);
  });
  register('language', async () => {
    const lang = win.activeTextEditor?.document.languageId;
    if (!lang) return;
    const prefs = config();
    const next = !languageEnabled(prefs, lang);
    await writeSettings(v, { enable: { ...prefs.enable, [lang]: next } });
    status(next ? '当前语言已启用' : '当前语言已禁用');
  });
  register('why', async () => {
    const doc = win.activeTextEditor?.document;
    let reason = provider.reason(doc);
    if (!reason && (!doc || !(await project.allowed(doc))))
      reason = '忽略规则、文件类型、路径、大小或敏感内容限制';
    if (!reason) {
      const bound = await session.bind();
      reason = [bound?.authLabel, last].filter(Boolean).join(' · ');
    }
    const route = generationPaths[config().api ?? 'chat'];
    const detail =
      [host, route ? '/' + route : '接口无效', modelFor(), reason].filter(Boolean).join(' · ') +
      '\n' +
      provider.summary;
    const choice = await win.showInformationMessage(
      'DSPark Code ' + ctx.extension.packageJSON.version + ' · 补全诊断',
      { modal: true, detail },
      '打开行内建议设置',
      '检查快捷键'
    );
    if (choice === '打开行内建议设置')
      await commands.executeCommand('workbench.action.openSettings', 'editor.inlineSuggest');
    if (choice === '检查快捷键')
      await commands.executeCommand('workbench.action.openGlobalKeybindings', 'inlineSuggest');
  });
  register('menu', async () => {
    const cmds: { command: string; title: string }[] = ctx.extension.packageJSON.contributes.commands;
    const pick = await win.showQuickPick(
      cmds.slice(1).map((c) => ({ label: c.title, id: c.command })),
      {
        title: 'DSPark',
        placeHolder: '搜索命令',
      }
    );
    if (pick) await commands.executeCommand(pick.id);
  });
  ctx.subscriptions.push(
    bar,
    modelBar,
    session,
    project,
    provider,
    next,
    v.languages.registerInlineCompletionItemProvider({ scheme: 'file' }, provider),
    w.onDidChangeTextDocument((e) => provider.change(e)),
    win.onDidChangeActiveTextEditor((e) => {
      provider.move(e);
      updateModel();
    }),
    win.onDidChangeTextEditorSelection((e) => {
      if (e.textEditor === win.activeTextEditor) provider.move(e.textEditor);
    }),
    w.onDidCloseTextDocument(() => provider.move(win.activeTextEditor)),
    ctx.secrets.onDidChange(() => reset(true)),
    w.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('dspark.config') || e.affectsConfiguration('editor.inlineSuggest'))
        reset(e.affectsConfiguration('dspark.config'));
    })
  );
  reset(true);
  // Only isolated tests see this read-only diagnostic accessor.
  if (ctx.extensionMode === v.ExtensionMode.Test)
    return {
      state: () => last,
      summary: () => provider.summary,
      bar: () => bar.text,
      model: () => modelBar.text,
    };
}
