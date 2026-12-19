const v = require('vscode');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const plugin = require('./build/src/extension');

exports.activate = async (ctx) => {
  const state = {
    count: 0,
    lists: 0,
    edits: 0,
    completions: 0,
    invalid: 0,
    leaks: 0,
    delay: 5,
    auth: 'secret',
    key: randomUUID(),
    reply: 'a + b',
  };
  const secret = randomUUID();
  const model = 'demo-1';
  const ids = [model, 'vendor/model-2'];
  const server = http.createServer(async (req, res) => {
    const expect =
      state.auth === 'secret'
        ? 'Bearer ' + secret
        : state.auth === 'settings'
          ? 'Bearer ' + state.key
          : undefined;
    if (req.headers.authorization !== expect) {
      state.leaks++;
      return res.writeHead(401).end();
    }
    if (req.url === '/lab/v1/models' && req.method === 'GET') {
      state.lists++;
      return res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
    }
    const invalid = () => {
      state.invalid++;
      res.writeHead(400).end();
    };
    const chat = req.url === '/lab/v1/chat/completions';
    if (req.method !== 'POST' || (!chat && req.url !== '/lab/v1/completions')) return invalid();

    let out = state.reply;
    try {
      let body = '';
      for await (const c of req) body += c;
      if (state.banned?.some((s) => body.includes(s))) state.leaks++;
      const payload = JSON.parse(body);
      if (payload.stream !== true) return invalid();
      if (chat) {
        const [system, user] = payload.messages;
        if (
          !ids.includes(payload.model) ||
          system.role !== 'system' ||
          !system.content ||
          user.role !== 'user' ||
          payload.messages.length !== 2 ||
          payload.prompt !== undefined
        )
          return invalid();
        const context = JSON.parse(user.content);
        if (typeof context.prefix !== 'string' || typeof context.suffix !== 'string') return invalid();
        if (typeof context.original === 'string') {
          if (!system.content.includes('replacement') || context.original !== 'amount = calc(3)')
            return invalid();
          state.edits++;
          state.editModel = payload.model;
          out = JSON.stringify({ replacement: 'amount = calc(3, 2)' });
        } else {
          if (!Array.isArray(context.related)) return invalid();
          if (state.cross) {
            const definitions = context.related.map((f) => f.code).join('\n');
            const field = ['uniqueRenamed', 'uniqueReturn'].find((id) => definitions.includes(id));
            out = field ? field + ');\n}' : '';
          }
        }
      } else {
        // Explicit deployment names do not need to be listed in /models.
        if (
          !['team/insertion:latest', 'mellum-4b-sft-all'].includes(payload.model) ||
          payload.messages !== undefined ||
          !payload.prompt.includes('<fim_suffix>') ||
          !payload.prompt.endsWith('return <fim_middle>') ||
          !payload.max_tokens
        )
          return invalid();
        state.completions++;
      }
      state.count++;
    } catch {
      if (!res.destroyed) invalid();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const data = (text) => {
      const choice = chat ? { delta: { content: text } } : { text };
      return 'data: ' + JSON.stringify({ choices: [choice] }) + '\r\n\r\n';
    };
    const bytes = Buffer.from(data('') + data(out) + 'data: [DONE]\r\n\r\n');
    setTimeout(() => {
      if (res.destroyed) return;
      res.write(bytes.subarray(0, 55));
      setTimeout(() => res.end(bytes.subarray(55)), 9);
    }, state.delay);
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  ctx.subscriptions.push({ dispose: () => server.close() });
  const base = 'http://127.0.0.1:' + server.address().port + '/lab/v1';
  await v.workspace
    .getConfiguration()
    .update('dspark.config', { baseUrl: base, model }, v.ConfigurationTarget.Global);
  await ctx.secrets.store(plugin.secretId(base), secret);
  return { state, api: plugin.activate(ctx) };
};
