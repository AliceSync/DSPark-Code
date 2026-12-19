import * as http from 'node:http';
import * as https from 'node:https';
import { TextDecoder } from 'node:util';
import { generationPaths, isModelId, type Api } from './models';

export type Task = 'fim' | 'next-edit';
export interface CompletionBody {
  prompt: string;
  maxTokens: number;
  stop: string[];
  system?: string;
  suffix?: string;
}
type RecordValue = Record<string, unknown>;

class GatewayError extends Error {
  readonly status: number | undefined;
  readonly retryAt: number;
  constructor(message: string, status?: number, retryAt = 0) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
  }
}

const invalid = () => new GatewayError('响应格式错误');
const cancelled = () => new GatewayError('已取消');
const timedOut = () => new GatewayError('请求超时');
const oversized = () => new GatewayError('响应过大');
const badEndpoint = () => new GatewayError('API 地址无效或需要 HTTPS');

// Never surface an arbitrary error message, URL, response body, key or stack.
export function category(error: unknown): string {
  if (error instanceof GatewayError) return error.message;
  const e = error as { code?: string; name?: string } | null;
  if (e?.name === 'AbortError' || e?.code === 'ABORT_ERR') return '已取消';
  if (e?.name === 'TimeoutError' || e?.code === 'ETIMEDOUT') return '请求超时';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ERR_TLS|ERR_SSL/.test(e?.code ?? '')) {
    return '证书或 TLS 错误';
  }
  return '网络异常';
}

export function isBadRequest(error: unknown): boolean {
  return error instanceof GatewayError && error.status === 400;
}

export function normalizeBase(raw: string): string {
  if (
    typeof raw !== 'string' ||
    !/^https?:\/\/[^/]/i.test(raw) ||
    raw.length > 2048 ||
    /[\x00-\x20\x7f\\?#@]|%(?:2f|5c|25|2e|0[0-9a-f]|1[0-9a-f]|7f)|\/\.{1,2}(?:\/|$)/i.test(raw)
  ) {
    throw badEndpoint();
  }
  let u: URL;
  try {
    u = new URL(raw);
    decodeURIComponent(u.pathname);
  } catch {
    throw badEndpoint();
  }
  const loopback =
    u.hostname === 'localhost' ||
    u.hostname === '[::1]' ||
    (/^127\./.test(u.hostname) && /^127(?:\.\d{1,3}){3}$/.test(u.hostname));
  if (
    !u.hostname ||
    u.username ||
    u.password ||
    u.port === '0' ||
    (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback))
  )
    throw badEndpoint();
  return u.origin + u.pathname.replace(/\/+$/, '');
}

function record(v: unknown): RecordValue {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid();
  return v as RecordValue;
}

function parse(s: string): RecordValue {
  try {
    return record(JSON.parse(s));
  } catch {
    throw invalid();
  }
}

async function* utf8(stream: AsyncIterable<Uint8Array>, maxBytes: number) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      if ((bytes += chunk.byteLength) > maxBytes) throw oversized();
      yield decoder.decode(chunk, { stream: true });
    }
    yield decoder.decode();
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    if (e instanceof TypeError) throw invalid();
    throw new GatewayError('响应中断');
  }
}

async function json(res: http.IncomingMessage, max = 512 * 1024): Promise<RecordValue> {
  let s = '';
  for await (const part of utf8(res, max)) s += part;
  return parse(s);
}

// Keep potential stop prefixes private until the next event disambiguates them.
function safeEnd(text: string, stops: string[], final: boolean): number {
  let hidden = 0;
  for (const stop of stops) {
    for (let i = stop.length - 1; i > hidden; --i) {
      if (text.endsWith(stop.slice(0, i))) {
        hidden = i;
        break;
      }
    }
  }
  if (final && hidden < 3) hidden = 0;
  if (/[\uD800-\uDBFF]$/.test(text)) hidden = Math.max(1, hidden);
  return text.length - hidden;
}

// Ignore usage, reasoning and role-only chunks. Never pass tool calls,
// refusals or server-supplied error text to the editor.
function choice(obj: RecordValue, task: Task, stream: boolean, endpoint?: Api) {
  if (obj.error) throw new GatewayError('生成失败');
  if (!Array.isArray(obj.choices)) throw invalid();
  if (stream && !obj.choices.length) return;
  const item = record(obj.choices[0]);
  const reason = item.finish_reason;
  if (reason != null && reason !== 'stop' && reason !== 'length' && reason !== 'eos') throw invalid();
  if (task === 'next-edit' && reason === 'length') throw new GatewayError('编辑结果被截断');
  const chat = stream ? item.delta : item.message;
  let text = item.text;
  if (chat != null) {
    if (endpoint === 'completions') throw invalid();
    const part = record(chat);
    if (
      part.refusal ||
      part.function_call ||
      (part.tool_calls != null && (!Array.isArray(part.tool_calls) || part.tool_calls.length > 0))
    )
      throw invalid();
    text = part.content;
    if (stream && text == null) text = '';
  } else if (stream && reason != null && text == null) {
    text = '';
  } else if (endpoint === 'chat') throw invalid();
  if (typeof text !== 'string' || (item.index != null && item.index !== 0)) throw invalid();
  return { text, finished: reason != null };
}

function responseText(obj: RecordValue) {
  if (obj.error || (obj.status != null && obj.status !== 'completed')) throw new GatewayError('生成未完成');
  if (!Array.isArray(obj.output)) throw invalid();
  let text = '';
  for (const row of obj.output) {
    const item = record(row);
    if (item.type === 'reasoning') continue;
    if (item.type !== 'message' || !Array.isArray(item.content)) throw invalid();
    if (item.role != null && item.role !== 'assistant') throw invalid();
    for (const value of item.content) {
      const part = record(value);
      if (part.type !== 'output_text' || typeof part.text !== 'string') throw invalid();
      text += part.text;
    }
  }
  return text;
}

function firstStop(text: string, stops: string[]) {
  let end = text.length;
  for (const stop of stops) {
    const index = text.indexOf(stop);
    if (index >= 0 && index < end) end = index;
  }
  return end;
}

// SSE can split both Unicode scalars and event delimiters between packets.
export async function readCompletion(
  stream: AsyncIterable<Uint8Array>,
  stops: string[],
  onText: (accumulated: string) => void,
  signal: AbortSignal,
  task: Task = 'fim',
  endpoint?: Api
): Promise<string> {
  let text = '',
    shown = '',
    line = '',
    afterCR = false;
  let data: string[] = [];
  let stopped = false;
  let finished = false;
  function dispatch(): string | undefined {
    if (signal.aborted) throw cancelled();
    const event = data.join('\n').trim();
    data = [];
    if (!event) return;
    let done = event === '[DONE]';
    if (endpoint === 'responses' && done) throw new GatewayError('响应中断');
    if (!done) {
      const obj = parse(event);
      if (endpoint === 'responses') {
        if (typeof obj.type !== 'string') throw invalid();
        if (
          obj.error ||
          ['error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(obj.type)
        )
          throw new GatewayError('生成未完成');
        if (obj.type.startsWith('response.refusal.')) throw new GatewayError('生成被拒绝');
        if (obj.type === 'response.output_text.delta') {
          if (typeof obj.delta !== 'string') throw invalid();
          if (!stopped) text += obj.delta;
        } else if (obj.type === 'response.completed') {
          done = true;
          if (obj.response != null) {
            const response = record(obj.response);
            if (response.error || (response.status != null && response.status !== 'completed'))
              throw new GatewayError('生成未完成');
            if (response.output != null) {
              const final = responseText(response);
              if (!final.startsWith(text)) throw invalid();
              text = final;
            }
          }
        } else return; // An individual output_text.done is not a terminal event.
      } else {
        const item = choice(obj, task, true, endpoint);
        if (!item) return;
        if (finished && item.text) throw invalid();
        finished ||= item.finished;
        if (!stopped) text += item.text;
      }
      if (text.length > 16_384) throw oversized();
      // Even after a stop string, require a complete, valid stream.
      const end = firstStop(text, stops);
      stopped ||= end < text.length;
      text = text.slice(0, end);
    }
    const visible = text.slice(0, safeEnd(text, stops, done));
    if (visible && visible !== shown) {
      shown = visible;
      onText(visible);
    }
    if (signal.aborted) throw cancelled();
    if (done) return visible.trim() ? visible : '';
  }
  for await (const piece of utf8(stream, 512 * 1024)) {
    if (signal.aborted) throw cancelled();
    for (const ch of piece) {
      if (afterCR && ch === '\n') {
        afterCR = false;
        continue;
      }
      afterCR = ch === '\r';
      if (!afterCR && ch !== '\n') {
        if (line.length >= 64 * 1024) throw oversized();
        line += ch;
        continue;
      }
      if (line === '') {
        const answer = dispatch();
        if (answer !== undefined) return answer;
      } else if (line === 'data' || line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      } else if (/^event:\s*error\s*$/.test(line)) {
        throw invalid();
      }
      line = '';
    }
  }
  throw new GatewayError('响应中断');
}

function retryAt(header: string | undefined): number {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Math.min(Number.MAX_SAFE_INTEGER, Date.now() + Number(header) * 1000);
  return Date.parse(header) || 0;
}

type Endpoint = 'models' | (typeof generationPaths)[Api];

function httpError(res: http.IncomingMessage, path: Endpoint): GatewayError {
  const code = res.statusCode ?? 0;
  const labels: Record<number, string> = {
    400: '400 请求无效 · /' + path,
    401: '401 密钥无效',
    403: '403 授权不足',
    404: '404 接口或模型不存在',
    405: '405 接口不支持',
    408: '408 请求超时',
    413: '413 请求体过大',
    415: '415 请求媒体类型不支持',
    422: '422 请求参数无效',
    429: '429 请求限流',
    500: '500 服务异常',
    502: '502 网关异常',
    503: '503 服务不可用',
    504: '504 网关超时',
  };
  return new GatewayError(
    code >= 300 && code < 400 ? '已拒绝重定向' : (labels[code] ?? '请求失败'),
    code,
    retryAt(res.headers['retry-after'])
  );
}

export class Gateway {
  readonly #base: string;
  readonly #key: string;
  readonly #api: Api;
  readonly #agent: http.Agent;
  #active = new Set<AbortController>();
  readonly #blocked = new Map<string, { until: number; error: GatewayError }>();

  constructor(base: string, key: string, api: Api = 'chat') {
    this.#base = normalizeBase(base);
    if (typeof key !== 'string' || !/^[\x21-\x7e]{0,4096}$/.test(key)) throw new GatewayError('密钥格式错误');
    if (!['chat', 'responses', 'completions'].includes(api)) throw new GatewayError('接口类型无效');
    this.#key = key;
    this.#api = api;
    const options = { keepAlive: true, maxSockets: 2, maxFreeSockets: 2, timeout: 35_000 };
    this.#agent = this.#base.startsWith('https:')
      ? new https.Agent({ ...options, rejectUnauthorized: true })
      : new http.Agent(options);
  }

  clear(): void {
    for (const task of this.#active) task.abort();
    this.#agent.destroy();
    // Clearing local state must not bypass Retry-After.
  }

  #check(path: string, signal: AbortSignal) {
    if (signal.aborted) throw cancelled();
    for (const key of ['*', path]) {
      const entry = this.#blocked.get(key);
      if (entry && entry.until > Date.now()) throw entry.error;
    }
  }

  async #request<T>(
    path: Endpoint,
    signal: AbortSignal,
    read: (res: http.IncomingMessage) => Promise<T>,
    payload?: string,
    timeoutMs = 5000
  ): Promise<T> {
    this.#check(path, signal);
    if (this.#active.size >= 2) throw new GatewayError('请求队列已满');
    const controller = new AbortController();
    this.#active.add(controller);
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(timedOut()), Math.min(60_000, timeoutMs));
    let res: http.IncomingMessage | undefined;
    try {
      // No redirect handler, environment proxy, remote path or model-provided URL.
      const u = new URL(this.#base + '/' + path);
      const tls = u.protocol === 'https:';
      const headers: http.OutgoingHttpHeaders = {
        Host: u.host,
        Accept: payload ? 'text/event-stream, application/json' : 'application/json',
      };
      if (this.#key) headers.Authorization = 'Bearer ' + this.#key;
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      if (!tls && u.hostname === 'localhost') u.hostname = '127.0.0.1';
      res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = (tls ? https : http).request(
          u,
          {
            method: payload ? 'POST' : 'GET',
            headers,
            signal: controller.signal,
            agent: this.#agent,
            rejectUnauthorized: true,
          },
          resolve
        );
        req.on('error', reject);
        req.end(payload);
      });
      if (res.statusCode !== 200) throw httpError(res, path);
      const value = await read(res);
      if (controller.signal.aborted) throw cancelled();
      return value;
    } catch (error) {
      if (controller.signal.aborted && !(controller.signal.reason instanceof GatewayError)) throw cancelled();
      const err = controller.signal.aborted
        ? timedOut()
        : error instanceof GatewayError
          ? error
          : new GatewayError(category(error));
      // A missing model-list endpoint must not block a configured deployment.
      if (err.message !== '已取消') {
        const penalty =
          err.status === 429
            ? 10_000
            : err.status === 401 || err.status === 403
              ? 30_000
              : payload
                ? 3000
                : 0;
        const until = Math.max(Date.now() + penalty, err.retryAt);
        const key = err.status === 429 || err.retryAt > Date.now() ? '*' : path;
        if ((this.#blocked.get(key)?.until ?? 0) < until) this.#blocked.set(key, { error: err, until });
      }
      throw err;
    } finally {
      if (res && !res.readableEnded) res.destroy();
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      this.#active.delete(controller);
    }
  }

  async list(signal: AbortSignal): Promise<string[]> {
    return this.#request('models', signal, async (res) => {
      const { data } = await json(res, 2 * 1024 * 1024);
      if (!Array.isArray(data)) throw invalid();
      const ids = new Set<string>();
      for (const row of data) {
        const id = (row as RecordValue | null)?.id;
        if (isModelId(id)) ids.add(id);
      }
      if (data.length && !ids.size) throw invalid();
      return [...ids];
    });
  }

  async generate(
    model: string,
    task: Task,
    body: CompletionBody,
    signal: AbortSignal,
    onText: (accumulated: string) => void,
    timeoutMs = 60_000
  ): Promise<string> {
    if (!isModelId(model)) throw new GatewayError('模型 ID 无效');
    const { system = '', prompt, suffix = '', maxTokens, stop } = body;
    if (
      !Number.isSafeInteger(maxTokens) ||
      maxTokens <= 0 ||
      maxTokens > 8192 ||
      [prompt, system, suffix].some((s) => typeof s !== 'string' || s.includes('\0')) ||
      (!prompt.trim() && !suffix.trim()) ||
      (system && suffix) ||
      Buffer.byteLength(prompt) + Buffer.byteLength(system) + Buffer.byteLength(suffix) > 131_072 ||
      !Array.isArray(stop) ||
      stop.length > 4 ||
      stop.some((s) => typeof s !== 'string' || !s || Buffer.byteLength(s) > 512 || s.includes('\0'))
    )
      throw new GatewayError('补全参数无效');

    const endpoint = !system ? 'completions' : this.#api === 'responses' ? 'responses' : 'chat';
    const input =
      endpoint === 'responses'
        ? { instructions: system, input: prompt, max_output_tokens: maxTokens, store: false }
        : endpoint === 'chat'
          ? {
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: prompt },
              ],
              max_completion_tokens: maxTokens,
            }
          : {
              prompt,
              max_tokens: maxTokens,
              ...(suffix ? { suffix } : {}),
              ...(stop.length ? { stop } : {}),
            };
    const payload = JSON.stringify({ model, stream: true, ...input });
    return this.#request(
      generationPaths[endpoint],
      signal,
      async (res) => {
        const type = res.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
        if (type === 'text/event-stream') return readCompletion(res, stop, onText, signal, task, endpoint);
        // Some compatible servers always send a single JSON completion.
        if (type && type !== 'application/json') throw invalid();
        const obj = await json(res);
        const raw = endpoint === 'responses' ? responseText(obj) : choice(obj, task, false, endpoint)?.text;
        if (raw === undefined) throw invalid();
        if (raw.length > 16_384) throw oversized();
        const text = raw.slice(0, firstStop(raw, stop));
        if (signal.aborted) throw cancelled();
        if (text) onText(text);
        return text.trim() ? text : '';
      },
      payload,
      timeoutMs
    );
  }
}
