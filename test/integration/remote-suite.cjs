// Copied into the disposable test extension. This file is not shipped in the VSIX.
'use strict';
const v = require('vscode');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const fs = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');
const model = 'sandbox/remote-coder:latest';

exports.activate = (ctx) => {
  setImmediate(() => void run(ctx));
};
async function run(ctx) {
  const result = {
    version: v.version,
    web: v.env.uiKind === v.UIKind.Web,
    remote: !!v.env.remoteName,
    workspaceHost: ctx.extension.extensionKind === v.ExtensionKind.Workspace,
    trusted: v.workspace.isTrusted,
    requests: 0,
    stream: 0,
    continuations: 0,
    accepted: false,
    phase: 'host',
  };
  const stage = (name) => {
    result.phase = name;
    fs.writeFileSync(join(__dirname, 'stage.json'), JSON.stringify(result));
  };
  const key = randomUUID();
  const mock = createServer(async (req, res) => {
    result.requests++;
    if (req.headers.authorization !== 'Bearer ' + key || req.socket.remoteAddress !== '127.0.0.1') {
      return res.writeHead(403).end();
    }
    if (req.url !== '/remote/v1/responses' || req.method !== 'POST') return res.writeHead(404).end();
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      if (
        payload.stream !== true ||
        payload.store !== false ||
        payload.model !== model ||
        typeof payload.instructions !== 'string' ||
        !payload.instructions.trim() ||
        typeof payload.input !== 'string'
      )
        return res.writeHead(400).end();

      const prefix = JSON.parse(payload.input).prefix;
      const start = 'def add(a, b):\n    return ';
      const continuation = result.stream > 0 && prefix === start + 'a + b';
      if (!continuation && prefix !== start) return res.writeHead(400).end();
      if (continuation) result.continuations++;
      else result.stream++;
      const event = (type, data) =>
        'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n';
      const output = [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'a + b', annotations: [] }],
        },
      ];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (continuation)
        return res.end(event('response.completed', { response: { status: 'completed', output: [] } }));
      res.write(event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'a + ' }));
      res.write(event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'b' }));
      res.end(event('response.completed', { response: { status: 'completed', output } }));
    } catch {
      res.destroy();
    }
  });
  let secret;
  try {
    stage('host');
    if (!result.web || !result.remote || !result.workspaceHost || !result.trusted) return;
    const root = v.workspace.workspaceFolders?.[0]?.uri;
    if (!root || root.scheme !== 'file') return;
    stage('loopback');
    await new Promise((resolve, reject) => mock.once('error', reject).listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + mock.address().port + '/remote/v1';
    stage('settings');
    const s = require('./build/src/extension.js');
    const prefs = { baseUrl: base, model, api: 'responses' };
    await v.workspace.getConfiguration().update('dspark.config', prefs, v.ConfigurationTarget.Global);
    const stored = v.workspace.getConfiguration().inspect('dspark.config')?.globalValue;
    if (Object.entries(prefs).some(([k, value]) => stored?.[k] !== value)) return;
    stage('secrets');
    secret = s.secretId(base);
    await ctx.secrets.store(secret, key);
    stage('activate');
    await s.activate(ctx);
    stage('open');
    const doc = await v.workspace.openTextDocument(v.Uri.joinPath(root, 'sample.py'));
    const editor = await v.window.showTextDocument(doc);
    const end = doc.lineAt(1).range.end;
    editor.selection = new v.Selection(end, end);
    await wait(900);
    stage('trigger');
    await v.commands.executeCommand('dspark.trigger');
    for (let i = 0; i < 60 && !result.stream; ++i) await wait(100);
    stage('commit');
    await wait(850);
    await v.commands.executeCommand('editor.action.inlineSuggest.commit');
    await wait(300);
    result.accepted =
      result.requests === result.stream + result.continuations &&
      result.stream > 0 &&
      doc.getText() === 'def add(a, b):\n    return a + b\n';
    stage(result.accepted ? 'passed' : 'no-insertion');
  } catch {
    /* Report the stage only. */
  } finally {
    mock.close();
    mock.closeAllConnections();
    if (secret) await ctx.secrets.delete(secret).then(undefined, () => {});
    fs.writeFileSync(join(__dirname, 'result.json'), JSON.stringify(result));
  }
}
