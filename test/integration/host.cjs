// One disposable profile per run. The harness is copied exclusively into the test extension.
const fs = require('node:fs'),
  path = require('node:path'),
  { spawnSync } = require('node:child_process');
const dir = fs.mkdtempSync(
  path.join(process.env.DSPARK_TEST_DIR || require('node:os').tmpdir(), 'dspark-host-')
);
const bin = process.env.VSCODE_BIN;
if (!bin) throw Error('Set VSCODE_BIN to the stable VS Code executable.');
const ext = path.join(dir, 'development'),
  root = path.join(dir, 'project'),
  profile = path.join(dir, 'user');
for (const p of [root, ext, profile + '/User', dir + '/extensions', dir + '/home'])
  fs.mkdirSync(p, { recursive: true });
for (const file of ['node_modules/ignore', 'build/src'])
  fs.cpSync(file, path.join(ext, file), { recursive: true });
const pkg = JSON.parse(fs.readFileSync('package.json'));
pkg.main = './fixture.cjs';
fs.writeFileSync(ext + '/package.json', JSON.stringify(pkg));
for (const file of ['fixture.cjs', 'hostCases.cjs', 'paint.py'])
  fs.copyFileSync(path.join(__dirname, file), ext + '/' + file);
const settings = {
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'editor.inlineSuggest.enabled': true,
  'editor.quickSuggestions': false,
  'editor.suggestOnTriggerCharacters': false,
  'editor.suggest.preview': true,
  'editor.minimap.enabled': false,
  'editor.fontSize': 20,
  'editor.fontFamily': 'Noto Sans Mono, monospace',
  'editor.lineHeight': 32,
  'window.zoomLevel': 0,
  'telemetry.telemetryLevel': 'off',
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'update.mode': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'window.restoreWindows': 'none',
  'editor.inlineSuggest.showToolbar': 'onHover',
  'chat.disableAIFeatures': true,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'security.workspace.trust.enabled': false,
  'git.enabled': false,
  'files.hotExit': 'off',
  'workbench.localHistory.enabled': false,
  'typescript.disableAutomaticTypeAcquisition': true,
  'editor.autoClosingBrackets': 'never',
  'editor.autoClosingQuotes': 'never',
};
fs.writeFileSync(profile + '/User/settings.json', JSON.stringify(settings));
const args = [
  '--user-data-dir=' + profile,
  '--extensions-dir=' + dir + '/extensions',
  '--extensionDevelopmentPath=' + ext,
  '--extensionTestsPath=' + ext + '/hostCases.cjs',
  '--disable-workspace-trust',
  '--skip-welcome',
  '--skip-release-notes',
  '--disable-updates',
  '--disable-telemetry',
  '--ozone-platform=x11',
  '--disable-renderer-backgrounding',
  '--disable-gpu',
  '--password-store=basic',
  '--new-window',
  root,
];
console.log('Test profile:', dir);
const bait = require('node:crypto').randomUUID();
const result = spawnSync(bin, args, {
  timeout: 150000,
  env: {
    ...process.env,
    HOME: dir + '/home',
    XDG_CONFIG_HOME: dir + '/home/.config',
    XDG_CACHE_HOME: dir + '/home/.cache',
    DSPARK_HOST_RUN: dir,
    DSPARK_TEST_BAIT: bait,
  },
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
// No raw synthetic bait may be left in logs, global/workspace storage or the report.
// Scan regular files only. Never follow a symlink into a system profile.
function checkArtifacts(dir) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) checkArtifacts(file);
    if (item.isFile()) {
      const data = fs.readFileSync(file);
      for (const encoding of ['utf8', 'utf16le']) {
        if (data.includes(Buffer.from(bait, encoding))) throw Error('Synthetic privacy guard failed');
      }
    }
  }
}
checkArtifacts(dir);
if ((result.stdout + result.stderr).includes(bait)) throw Error('Synthetic output guard failed');
if (fs.existsSync(dir + '/ok'))
  fs.appendFileSync(dir + '/report.txt', 'PASS profile and artifact canary scan (UTF-8 / UTF-16LE)\n');
if (fs.existsSync(dir + '/report.txt')) console.log(fs.readFileSync(dir + '/report.txt', 'utf8'));
if (result.status !== 0 || !fs.existsSync(dir + '/ok')) {
  console.error('Host test failed', result.status, result.error?.code);
  process.exitCode = 1;
}
