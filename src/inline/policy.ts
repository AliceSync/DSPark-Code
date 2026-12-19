import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';
import ignore from 'ignore';

export const FILE_LIMIT = 256 * 1024;
const RULE_LIMIT = 64 * 1024;
export const ruleNames = ['.gitignore', '.dsparkignore'];

const privateNames = [
  // No source retrieval from hidden directories, caches, build outputs, or vendored code.
  /(?:^|\/)(?:\.|node_modules\/|vendor\/|bower_components\/|__pycache__\/|venv\/|env\/|build\/|dist\/|target\/|out\/|bin\/|obj\/|coverage\/|generated\/|packages-cache\/)/i,
  /(?:^|[\/_.-])(?:env|dotenv|kubeconfig|authorized_keys|known_hosts|credentials?|secrets?|passwords?|tokens?|api[_-]?keys?|private[_-]?keys?|auth|certs?|certificates?|keystore|id_(?:rsa|dsa|ed25519|ecdsa)|service[-_]?account)(?:[\/_.-]|$)/i,
  /(?:\.min\.(?:js|css)|\.map|\.lock|(?:package-lock|composer\.lock)\.json|\.generated\.\w+|\.pb\.go)$/i,
  /\.(?:pem|der|cert|crt|key|csr|asc|pub|p7b|p8|p12|pfx|jks|kdbx|gpg|ovpn|tfstate|tfvars|mobileprovision|sqlite\d*|db|log|bak|patch|diff)(?:\.|$)/i,
  /\.(?:exe|so|dll|bin|o|a|lib|dylib|wasm|pyc|class|jar|zip|rar|gz|tar|7z|png|webp|gif|ico|bmp|jpg|jpeg|pdf|docx?|xlsx?|ttf|woff2?|mp[34]|avi|wav|mov)$/i,
];

const riskyContent = [
  /[\x00-\x08\x0b\x0e-\x1f\x7f\ufffd]/,
  /-----BEGIN [^\r\n-]{0,50}(?:PRIVATE KEY|CERTIFICATE|PGP MESSAGE)-----/i,
  /(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}|github_pat_[\w-]{12,}|gh[pousr]_[\w-]{12,}|xox[baprs]-[\w-]{10,}|(?:sk|rk)[-_](?:live_|test_)?[\w-]{12,}|hf_[\w-]{16,}/,
  /(?:eyJ[\w-]{8,}\.[\w-]{5,}\.[\w-]{6,}|\b(?:Bearer|Basic)\s+[\w.+/=-]{6,})/i,
  /[a-z][a-z\d+.-]{0,20}:\/\/[^\s/@]{1,100}:[^\s/@]{1,180}@/i,
  /(?:password|passwd|passphrase|pwd|secret|(?:access|api|account|private|client)[_-]?key|token|authorization|cookie|密码|密钥)["']?\s*(?::?=|:|=>)\s*(?:["'`][^\r\n"'`]{1,}|[\w./+=-]{8,})/i,
  /(?:^|[^a-z0-9])(?:[a-f0-9]{40,}|[a-z0-9+/_=-]{64,})(?![a-z0-9])/i,
];
export function sensitive(text: string): boolean {
  return riskyContent.some((re) => re.test(text));
}

function relativeName(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative) || relative.length > 1024) return;
  const parts = relative.split(path.sep);
  if (parts.length > 40 || parts.some((part) => !part || part === '..' || /[\0-\x1f\\:<>]|[. ]$/.test(part)))
    return;
  const name = parts.join('/');
  if (privateNames.some((pattern) => pattern.test(name)) || sensitive(name)) return;
  return name;
}

export async function readBounded(file: string, limit = FILE_LIMIT): Promise<string> {
  // Never open pipes, devices or final symlinks. Recheck the opened handle and cap actual reads.
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > limit || info.nlink !== 1) throw new Error('denied');
  const handle = await fs.open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > limit ||
      stat.dev !== info.dev ||
      stat.ino !== info.ino
    )
      throw new Error('denied');
    const buf = Buffer.allocUnsafe(stat.size + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await handle.read(buf, n, buf.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n !== stat.size) throw new Error('changed');
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n));
  } finally {
    await handle.close();
  }
}

// Limit the cost of workspace-provided globs. A malformed or unsupported rule fails closed.
function blocked(source: string, name: string): boolean {
  if (!source) return false;
  if (source.length > RULE_LIMIT || source.includes('\0')) return true;
  const patterns = source.split(/\r?\n/);
  if (patterns.length > 2048 || patterns.some((line) => line.length > 512 || line.split(/\*+/).length > 9))
    return true;
  return ignore({ ignorecase: true }).add(patterns).ignores(name);
}

async function protectedBy(
  dir: string,
  relative: string,
  dirty: (file: string) => string | undefined
): Promise<boolean> {
  for (const name of ruleNames) {
    const file = path.join(dir, name);
    const draft = dirty(file);
    if (draft !== undefined && blocked(draft, relative)) return true;
    try {
      // Preserve existing exclusions until the new rules are saved.
      if (blocked(await readBounded(file, RULE_LIMIT), relative)) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
  }
  return false;
}

export type CheckedFile = { name: string; stamp: string };
export async function checkPath(
  root: string,
  file: string,
  excludes: string[],
  dirty: (file: string) => string | undefined = () => undefined
): Promise<CheckedFile | undefined> {
  try {
    const name = relativeName(root, file);
    if (!name || excludes.some((rule) => typeof rule !== 'string') || blocked(excludes.join('\n'), name))
      return;
    const [realRoot, realFile, info] = await Promise.all([
      fs.realpath(root),
      fs.realpath(file),
      fs.lstat(file, { bigint: true }),
    ]);
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      info.size > FILE_LIMIT ||
      realFile !== path.resolve(realRoot, name)
    )
      return;
    const parts = name.split('/');
    for (let i = 0; i < parts.length; i++) {
      const dir = path.join(root, ...parts.slice(0, i));
      if (await protectedBy(dir, parts.slice(i).join('/'), dirty)) return;
    }
    if ((await fs.realpath(file)) !== realFile) return;
    return { name, stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('-') };
  } catch {
    return;
  }
}
