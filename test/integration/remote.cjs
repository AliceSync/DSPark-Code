// Linux integration test. Use an isolated remote extension host and headless web UI.
// OPENVSCODE_SERVER and CHROMIUM are absolute executable paths. Requires npm run build.
'use strict';
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { tmpdir } = require('node:os');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const project = resolve(__dirname, '../..');
const children = [];
let profile;

async function main() {
  const { OPENVSCODE_SERVER: server, CHROMIUM: chrome } = process.env;
  for (const exe of [server, chrome]) {
    if (!exe || !exe.startsWith('/') || !fs.existsSync(exe)) throw new Error('executables');
  }
  process.umask(0o077);
  profile = fs.mkdtempSync(join(tmpdir(), 'r-'));
  const extensions = join(profile, 'extensions');
  const manifest = require(join(project, 'package.json'));
  const extension = join(extensions, manifest.publisher + '.' + manifest.name + '-' + manifest.version);
  const folder = join(profile, 'workspace');
  const serverData = join(profile, 'server');
  for (const dir of [extension, folder, serverData]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(folder, 'sample.py'), 'def add(a, b):\n    return \n');
  fs.writeFileSync(
    join(extension, 'package.json'),
    JSON.stringify({
      ...manifest,
      main: './remote-suite.cjs',
      activationEvents: ['*'],
    })
  );
  fs.copyFileSync(join(__dirname, 'remote-suite.cjs'), join(extension, 'remote-suite.cjs'));
  for (const path of ['build/src', 'node_modules/ignore']) {
    fs.cpSync(join(project, path), join(extension, path), { recursive: true });
  }
  const tokenFile = join(profile, 'connection');
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  // Leave room for Chromium's POSIX socket names under long build paths.
  const env = {
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: profile,
    TMPDIR: tmpdir(),
    XDG_CONFIG_HOME: join(profile, 'config'),
    XDG_CACHE_HOME: join(profile, 'cache'),
    XDG_DATA_HOME: join(profile, 'data'),
    XDG_RUNTIME_DIR: profile,
  };
  function launch(exe, args) {
    const child = spawn(exe, args, { detached: true, cwd: profile, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    child.on('error', () => {
      child.failed = true;
    });
    const hints = new Set();
    child.hints = hints;
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        const s = data.toString();
        const port = s.match(/Extension host agent listening on (\d+)/i) || s.match(/127\.0\.0\.1:(\d+)/);
        if (port && !child.port) child.port = Number(port[1]);
        // Do not emit stdout, URLs, token, filenames or raw errors.
        for (const hint of [
          'sandbox',
          'not permitted',
          'license terms',
          'Extension host',
          'Web UI available',
          'ManagementConnection',
          'ExtensionHostConnection',
          'ERR_',
          'Error:',
          'FATAL:',
        ]) {
          if (s.toLowerCase().includes(hint.toLowerCase())) hints.add(hint);
        }
      });
    return child;
  }
  const host = launch(server, [
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--connection-token-file',
    tokenFile,
    '--server-data-dir',
    serverData,
    '--extensions-dir',
    extensions,
    '--telemetry-level',
    'off',
    '--disable-workspace-trust',
  ]);
  const done = (child) => child.failed || child.exitCode !== null || child.signalCode !== null;
  for (let n = 0; !(host.port && host.hints.has('Web UI available')) && n < 300 && !done(host); n++)
    await wait(100);
  if (!host.port) {
    console.log('host', [...host.hints]);
    throw new Error('start');
  }
  const url = new URL('http://127.0.0.1:' + host.port + '/');
  url.searchParams.set('tkn', token);
  url.searchParams.set('folder', folder);
  // An ephemeral redirect page keeps the token out of the browser command line.
  const page = join(profile, 'start.html');
  fs.writeFileSync(
    page,
    '<meta name="referrer" content="no-referrer"><script>location.replace(' +
      JSON.stringify(url.href) +
      ')</script>',
    { mode: 0o600 }
  );
  const browser = launch(chrome, [
    '--headless=new',
    '--user-data-dir=' + join(profile, 'web'),
    '--no-first-run',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-breakpad',
    '--password-store=basic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    pathToFileURL(page).href,
  ]);
  const target = join(extension, 'result.json');
  for (let n = 0; !fs.existsSync(target) && n < 650 && !done(host) && !done(browser); n++) await wait(100);
  if (fs.existsSync(target)) {
    const result = JSON.parse(fs.readFileSync(target, 'utf8'));
    console.log(JSON.stringify(result));
    if (!result.accepted) process.exitCode = 1;
  } else {
    console.log('host', [...host.hints], 'browser', [...browser.hints], browser.exitCode, browser.signalCode);
    const latest = join(extension, 'stage.json');
    if (fs.existsSync(latest)) console.log(JSON.stringify(JSON.parse(fs.readFileSync(latest, 'utf8'))));
    throw new Error('timeout');
  }
}

async function close() {
  for (const child of children.reverse())
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
    }
  await wait(900);
  for (const child of children)
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }
  if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
main()
  .catch(() => {
    console.error('Remote test failed. Check paths, build and sandbox support.');
    process.exitCode = 1;
  })
  .finally(close);
