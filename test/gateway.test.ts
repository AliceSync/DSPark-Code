import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTLS } from 'node:https';
import { spawnSync } from 'node:child_process';
import { type Api } from '../src/api/models';
import { category, Gateway, isBadRequest, normalizeBase, readCompletion } from '../src/api/client';

const model = 'org/new-model:1.5';
const generation = { prompt: 'def f(): ', maxTokens: 64, stop: ['<|fim_pad|>', '<|endoftext|>'] };
const chat = { ...generation, system: 'Complete the code.' };
const prefix = '/custom/prefix/v1';
const signal = new AbortController().signal;
const ack = () => {};
const errorIs = (part: string) => (error: unknown) => category(error).includes(part);
const event = (text: string, finish_reason?: string) =>
  'data: ' + JSON.stringify({ choices: [{ text, finish_reason }] }) + '\r\n\r\n';
const done = 'data: [DONE]\n\n';
const chunks = async function* (...parts: (Buffer | string)[]) {
  for (const part of parts) yield typeof part === 'string' ? Buffer.from(part) : part;
};

async function listen(t: TestContext, server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return '127.0.0.1:' + address.port;
}

type Route = (req: IncomingMessage, res: ServerResponse, path: string) => void;

async function mock(t: TestContext, route: Route, api: Api = 'chat', key = 'unit-test-only') {
  const calls: string[] = [];
  const port = await listen(
    t,
    createServer((req, res) => {
      assert.ok(req.headers.authorization === (key ? 'Bearer ' + key : undefined), '授权头不符');
      assert.ok(Object.keys(req.headers).every((h) => !h.startsWith('x-')));
      assert.equal(req.headers['proxy-authorization'], undefined);
      assert.ok(req.url && req.url.startsWith(prefix + '/'));
      const path = req.url.slice(prefix.length + 1);
      calls.push(path);
      route(req, res, path);
    })
  );
  const gateway = new Gateway('http://' + port + prefix + '/', key, api);
  t.after(() => gateway.clear());
  const run = (timeoutMs?: number, s = signal) =>
    gateway.generate(model, 'fim', generation, s, ack, timeoutMs);
  return { gateway, run, calls };
}

const data = (obj: object) => 'data: ' + JSON.stringify(obj) + '\n\n';
const chatChunk = (delta: object, finish_reason?: string) =>
  data({ choices: [{ index: 0, delta, finish_reason }] });
const responseEvent = (type: string, fields: object = {}) =>
  'event: ' + type + '\n' + data({ type, ...fields });
const fullResponse = {
  status: 'completed',
  output: [
    { type: 'reasoning', summary: ['internal'] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a + b' }] },
  ],
};

test('API 根地址保留前缀，拒绝非回环明文、凭据混入和路径歧义', () => {
  assert.equal(normalizeBase('https://Example.org:443/dev/v1/'), 'https://example.org/dev/v1');
  assert.equal(normalizeBase('http://[::1]:8888/'), 'http://[::1]:8888');
  assert.equal(normalizeBase('http://localhost:8080/v1'), 'http://localhost:8080/v1');
  for (const url of [
    'http://127.0.0.1.example/v1',
    'http://192.168.1.10/v1',
    'https://x.test?key=abc',
    'file:///tmp/api',
    'https://ok.test/../v1',
    'http://localhost@evil.test/',
    'https://user:pass@g/v1',
    'https://x/secret%2F..',
    'https://x/%2e%2e/b',
    'https://x/#',
    'https://a\\b',
    'https:////a',
  ]) {
    assert.throws(() => normalizeBase(url), errorIs('地址'));
  }
  assert.equal(category(new Error('sensitive message')), '网络异常');
});

test('SSE 按字节拆分 UTF-8、CRLF、空增量、跨事件停词和安全的增量回调', async () => {
  const input = Buffer.from(
    ': hello\r\n\r\n' + event('') + event('中文🪷') + event('<|fim_') + event('pad|>ignored') + done
  );
  const output: string[] = [];
  const result = await readCompletion(
    chunks(...Array.from(input, (n) => Buffer.from([n]))),
    generation.stop,
    (s) => output.push(s),
    signal
  );
  assert.equal(result, '中文🪷');
  assert.deepEqual(output, ['中文🪷']);
});

test('SSE 同块多事件、finish_reason、[DONE]、跨行 data 和普通小于号', async () => {
  const read = (s: string) => readCompletion(chunks(s), generation.stop, ack, signal);
  assert.equal(await read(event('1 ') + event('<') + event(' 2', 'stop') + done), '1 < 2');
  assert.equal(await read(event('a') + event('b') + done), 'ab');
  assert.equal(await read('data: {"choices":\ndata: [{"text":"ab"}]}\n\n' + done), 'ab');
  assert.equal(await read(event('a<|fim_') + done), 'a');
  assert.equal(await read(event('') + done), '');
});

test('SSE 拒绝无效 JSON、UTF-8、断流、过大响应和未知结构', async () => {
  for (const [s, label] of [
    ['data: {bad}\n\n', '格式'],
    [Buffer.from([0xff]), '格式'],
    [event('incomplete'), '中断'],
    [event('ok', 'stop'), '中断'],
    [event('ok<|fim_pad|>'), '中断'],
    [event('ok', 'stop') + 'event:error\n\n' + done, '格式'],
    [event('ok<|fim_pad|>') + 'data: bad\n\n' + done, '格式'],
    ['data: {}\n\n', '格式'],
    [event('x'.repeat(17_000)), '过大'],
    ['x'.repeat(512 * 1024 + 1), '过大'],
    [event('ok', 'content_filter'), '格式'],
  ] as const)
    await assert.rejects(readCompletion(chunks(s), generation.stop, ack, signal), errorIs(label));
});

test('模型列表只读取 data 中的 ID，保留顺序，去重并忽略不可显示的条目', async (t) => {
  const rows = [
    { id: model },
    { id: 'ft:code-team:new', owned_by: 'any' },
    { id: model },
    {},
    null,
    { id: 'bad\nname' },
    { id: '$(zap)' },
  ];
  const { gateway, calls } = await mock(t, (req, res) => {
    assert.equal(req.method, 'GET');
    res.end(JSON.stringify({ data: rows, object: 'list' }));
  });
  assert.deepEqual(await gateway.list(signal), [model, 'ft:code-team:new']);
  rows.length = 0;
  assert.deepEqual(await gateway.list(signal), []);
  assert.deepEqual(calls, ['models', 'models']);
});

test('拒绝无效的模型列表，避免误清空原有历史', async (t) => {
  for (const value of [{}, { data: {} }, { data: [{ id: 12 }] }]) {
    const { gateway } = await mock(t, (_, res) => res.end(JSON.stringify(value)));
    await assert.rejects(gateway.list(signal), errorIs('格式'));
  }
});

test('无模型列表时，已配置的模型仍可直接生成', async (t) => {
  const { gateway, run, calls } = await mock(t, (_, res, path) => {
    if (path === 'models') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(event('ok') + done);
  });
  await assert.rejects(gateway.list(signal), errorIs('404'));
  assert.equal(await run(), 'ok');
  assert.deepEqual(calls, ['models', 'completions']);
});

test('模型列表无权限不影响已授权的聊天补全', async (t) => {
  const { gateway, calls } = await mock(t, (_, res, path) => {
    if (path === 'models') return res.writeHead(403).end();
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(chatChunk({ content: 'ok' }) + done);
  });
  await assert.rejects(gateway.list(signal), errorIs('403'));
  assert.equal(await gateway.generate(model, 'fim', chat, signal, ack), 'ok');
  assert.deepEqual(calls, ['models', 'chat/completions']);
});

test('普通聊天补全兼容空工具列表', async () => {
  const response = chatChunk({ role: 'assistant', content: 'x', tool_calls: [] }) + done;
  assert.equal(await readCompletion(chunks(response), [], ack, signal, 'fim', 'chat'), 'x');
});

const chatStream =
  chatChunk({ role: 'assistant', content: null }) +
  chatChunk({ reasoning_content: 'internal' }) +
  chatChunk({ content: 'a ' }) +
  chatChunk({ content: '+ b' }) +
  chatChunk({}, 'stop') +
  data({ choices: [], usage: { completion_tokens: 2 } }) +
  done;
const responsesStream =
  responseEvent('response.created') +
  responseEvent('response.reasoning_summary_text.delta', { delta: 'internal' }) +
  responseEvent('response.output_text.delta', { delta: 'a ' }) +
  responseEvent('response.output_text.delta', { delta: '+ b' }) +
  responseEvent('response.output_text.done', { text: 'a + b' }) +
  responseEvent('response.completed', { response: fullResponse });

for (const api of ['chat', 'responses', 'completions'] as const) {
  for (const stream of [true, false]) {
    test(api + (stream ? ' SSE' : ' JSON') + ' 只发送标准参数并解析正文', async (t) => {
      const { gateway, calls } = await mock(
        t,
        (req, res) => {
          assert.equal(req.method, 'POST');
          const chunks: Buffer[] = [];
          req.on('data', (p) => chunks.push(p));
          req.on('end', () => {
            const fields =
              api === 'chat'
                ? {
                    messages: [
                      { role: 'system', content: chat.system },
                      { role: 'user', content: chat.prompt },
                    ],
                    max_completion_tokens: 64,
                  }
                : api === 'responses'
                  ? {
                      instructions: chat.system,
                      input: chat.prompt,
                      max_output_tokens: 64,
                      store: false,
                    }
                  : {
                      prompt: generation.prompt,
                      suffix: ')',
                      max_tokens: 64,
                      stop: generation.stop,
                    };
            assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), {
              model,
              stream: true,
              ...fields,
            });
            if (stream) {
              res
                .writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
                .end(
                  api === 'chat'
                    ? chatStream
                    : api === 'responses'
                      ? responsesStream
                      : event('a ') + event('+ b<|fim_pad|>', 'stop') + done
                );
            } else {
              const reply =
                api === 'chat'
                  ? { choices: [{ message: { role: 'assistant', content: 'a + b' }, finish_reason: 'stop' }] }
                  : api === 'responses'
                    ? fullResponse
                    : { choices: [{ text: 'a + b<|fim_pad|>', finish_reason: 'stop' }] };
              res
                .writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
                .end(JSON.stringify(reply));
            }
          });
        },
        api,
        stream ? 'test-only' : ''
      );
      const updates: string[] = [];
      const answer = await gateway.generate(
        model,
        'fim',
        api === 'completions' ? { ...generation, suffix: ')' } : chat,
        signal,
        (s) => updates.push(s)
      );
      assert.equal(answer, 'a + b');
      assert.deepEqual(updates, stream ? ['a ', 'a + b'] : ['a + b']);
      assert.deepEqual(calls, [api === 'chat' ? 'chat/completions' : api]);
    });
  }
}

test('编辑预览可在文本补全配置下使用聊天接口', async (t) => {
  const { gateway, calls } = await mock(
    t,
    (_, res) => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(chatStream),
    'completions'
  );
  assert.equal(await gateway.generate(model, 'next-edit', chat, signal, ack), 'a + b');
  assert.deepEqual(calls, ['chat/completions']);
});

test('Chat 忽略角色与推理，拒绝工具、拒答、编辑截断及跨接口数据', async () => {
  for (const s of [
    chatChunk({ tool_calls: [{ name: 'foo' }] }),
    chatChunk({ function_call: { name: 'foo' } }),
    chatChunk({ refusal: 'no' }),
    chatChunk({ content: 'incomplete' }, 'length'),
    chatChunk({ content: 'x' }, 'stop') + chatChunk({ content: 'y' }),
    event('wrong endpoint'),
    chatChunk({ content: 7 }),
    data({ error: { message: 'sensitive' } }),
  ])
    await assert.rejects(readCompletion(chunks(s + done), [], ack, signal, 'next-edit', 'chat'));
});

test('Responses 只有 response.completed 才允许返回最终结果', async () => {
  const part = responseEvent('response.output_text.delta', { delta: 'x' });
  for (const end of [
    '',
    done,
    responseEvent('response.incomplete'),
    responseEvent('error'),
    responseEvent('response.output_text.done', { text: 'x' }),
    responseEvent('response.failed'),
    responseEvent('response.refusal.delta', { delta: 'no' }),
    responseEvent('response.completed', { response: { status: 'incomplete' } }),
    responseEvent('response.completed', { response: fullResponse }),
  ])
    await assert.rejects(readCompletion(chunks(part + end), [], ack, signal, 'fim', 'responses'));
  assert.equal(
    await readCompletion(
      chunks(responseEvent('response.completed', { response: fullResponse })),
      [],
      ack,
      signal,
      'fim',
      'responses'
    ),
    'a + b'
  );
});

test('非流式 JSON 同样拒绝错误、工具调用和截断的编辑结果', async (t) => {
  for (const [api, reply] of [
    ['chat', { choices: [{ message: { content: 'x' }, finish_reason: 'length' }] }],
    ['chat', { choices: [{ message: { content: 'x', tool_calls: [{}] } }] }],
    ['responses', { status: 'incomplete', output: [] }],
    ['responses', { status: 'completed', output: [{ type: 'function_call' }] }],
    ['completions', { choices: [{ text: 'x', finish_reason: 'length' }] }],
    ['completions', { error: { message: 'secret' } }],
  ] as const) {
    const { gateway } = await mock(
      t,
      (_, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply)),
      api
    );
    await assert.rejects(
      gateway.generate(model, 'next-edit', api === 'completions' ? generation : chat, signal, ack)
    );
  }
});

test('无效密钥不联网，空密钥不发送授权头', async (t) => {
  for (const key of [' ', ' token', 'a\nb', 'token\r', 'a'.repeat(4097)]) {
    assert.throws(() => new Gateway('http://127.0.0.1/v1', key), errorIs('密钥格式错误'));
  }
  const { gateway } = await mock(t, (_, res) => res.end('{"data":[]}'), 'chat', '');
  assert.deepEqual(await gateway.list(signal), []);
});

test('无效模型、过大或歧义请求在联网前被拒绝', async (t) => {
  const { gateway, calls } = await mock(t, ack);
  for (const extra of [
    { maxTokens: 0 },
    { maxTokens: Infinity },
    { prompt: '\0' },
    { prompt: ' '.repeat(20) },
    { prompt: 'x'.repeat(131073) },
    { suffix: 'x', system: 'y' },
    { stop: ['a', 'b', 'c', 'd', 'e'] },
    { stop: [''] },
  ])
    await assert.rejects(
      gateway.generate(model, 'fim', { ...generation, ...extra }, signal, ack),
      errorIs('参数')
    );
  await assert.rejects(gateway.generate('bad\nlabel', 'fim', generation, signal, ack), errorIs('模型'));
  await assert.rejects(gateway.list(AbortSignal.abort()), errorIs('已取消'));
  assert.deepEqual(calls, []);
});

for (const api of ['chat', 'completions', 'responses'] as const) {
  test(api + ' 的 400 错误只显示实际请求路径，不重试或回显服务器内容', async (t) => {
    const { gateway, calls } = await mock(t, (_, res) => res.writeHead(400).end('private response'), api);
    const path = api === 'chat' ? 'chat/completions' : api;
    await assert.rejects(
      gateway.generate(model, 'fim', api === 'completions' ? generation : chat, signal, ack),
      (err) => isBadRequest(err) && category(err) === '400 请求无效 · /' + path
    );
    assert.deepEqual(calls, [path]);
  });
}

for (const status of [400, 401, 403, 404, 405, 413, 415, 422, 429, 500, 502, 503, 504]) {
  test('HTTP ' + status + ' 错误不回显响应，不重复发送，保留 Retry-After', async (t) => {
    const { gateway, run, calls } = await mock(t, (_, res) =>
      res
        .writeHead(status, { 'retry-after': '60' })
        .end(JSON.stringify({ error: { message: 'private response' } }))
    );
    await assert.rejects(
      run(),
      (e) => errorIs(String(status))(e) && !category(e).includes('private response')
    );
    gateway.clear();
    await assert.rejects(run(), errorIs(String(status)));
    assert.deepEqual(calls, ['completions']);
  });
}

test('拒绝所有重定向并断言第二个服务器没有收到请求', async (t) => {
  let leaked = false;
  const sink = await listen(
    t,
    createServer((_req, res) => {
      leaked = true;
      res.end();
    })
  );
  const { run } = await mock(t, (_req, res) =>
    res.writeHead(307, { location: 'http://' + sink + '/other' }).end()
  );
  await assert.rejects(run(), errorIs('重定向'));
  assert.equal(leaked, false);
});

test('取消、超时均销毁未读完的 SSE 请求', async (t) => {
  for (const manual of [true, false]) {
    const stop = new AbortController();
    const { run } = await mock(t, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(event('a'));
      if (manual) setImmediate(() => stop.abort());
    });
    await assert.rejects(run(manual ? 2000 : 100, stop.signal), errorIs(manual ? '已取消' : '超时'));
  }
});

test('离线时错误消息不暴露目标地址', async (t) => {
  const server = createServer();
  const port = await listen(t, server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const gateway = new Gateway('http://' + port, 'test');
  await assert.rejects(gateway.list(signal), errorIs('网络'));
  gateway.clear();
});

test('拒绝本地临时自签名证书，TLS 握手失败时没有发送 HTTP 数据', async (t) => {
  // No fixture keys on disk and no subprocess output to the terminal.
  const pem = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-keyout',
      '-',
      '-out',
      '-',
    ],
    { windowsHide: true }
  );
  if ((pem.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return t.skip('OpenSSL 未安装');
  assert.equal(pem.status, 0);
  let leaked = false;
  const host = await listen(
    t,
    createTLS({ key: pem.stdout, cert: pem.stdout }, (_req, res) => {
      leaked = true;
      res.end();
    })
  );
  const gateway = new Gateway('https://' + host, 'test');
  await assert.rejects(gateway.list(signal), errorIs('证书'));
  gateway.clear();
  assert.equal(leaked, false);
});
