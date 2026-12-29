import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { RepositoryMemory, githubRepository, inferRepositoryDescription } from '../lib/repository-memory.js';
import { GitAutoPushEngine } from '../lib/git-engine.js';
import { buildRepositoryMemoryPrompt, createHostPlugin } from '../lib/index.js';
import { buildGitHubToolDefinitions } from '../lib/tools.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repository-memory-'));
const modulesRoot = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);
let seq = 0;
const folder = label => { const p = path.join(root, `${++seq}-${label}`); fs.mkdirSync(p, { recursive: true }); return p; };
const uploaded = (localPath, extra = {}) => ({ id: `upload-${++seq}`, ok: true, status: 'success',
  timestamp: '2026-12-20T01:00:00.000Z', path: localPath,
  remoteUrl: 'https://github.com/test-owner/alpha.git', branch: 'main', commitHash: 'abc1234', ...extra });
const makeEngine = dir => new GitAutoPushEngine({ autoGitignore: false, dailyUploadLimitEnabled: false }, { stateDir: dir, enableScheduler: false });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();

process.on('exit', () => {
  const target = fs.realpathSync(root);
  assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(target).startsWith('dsh-repository-memory-'));
  fs.rmSync(target, { recursive: true, force: true });
});

test('GitHub identities normalize HTTPS/SSH/Markdown and strip credentials and query strings', () => {
  for (const url of ['https://github.com/Test-Owner/alpha.git', 'git@github.com:Test-Owner/alpha.git',
    'ssh://git@ssh.github.com:443/Test-Owner/alpha.git', '[repo](https://github.com/Test-Owner/alpha.git)',
    'https://unused:credential@github.com/Test-Owner/alpha.git?private=value#fragment']) {
    const repo = githubRepository(url);
    assert.equal(repo.id, 'test-owner/alpha');
    assert.equal(repo.remoteUrl, 'https://github.com/Test-Owner/alpha.git');
    assert.equal(JSON.stringify(repo).includes('credential'), false);
  }
  for (const url of ['https://github.com.evil.test/a/b', 'https://github.com/a/b/c', 'https://github.com/a/..',
    'https://github.com/a/b\n', 'C:\\project', 'file:///tmp/repo', 'javascript:alert(1)', 'https://github.com:8000/a/b']) {
    // Leading/trailing whitespace is deliberately accepted, internal newlines are not.
    if (url.endsWith('\n')) assert.equal(githubRepository(url + 'other'), null);
    else assert.equal(githubRepository(url), null, url);
  }
});

test('History import remembers only confirmed successful GitHub uploads with real purpose', () => {
  const repoPath = folder('project');
  fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({ description: 'DSH GitHub 上传与仓库用途记忆插件' }));
  const memory = new RepositoryMemory(folder('state'));
  const success = uploaded(repoPath);
  memory.importHistory([success,
    uploaded(repoPath, { ok: false, status: 'failed', remoteUrl: 'https://github.com/test-owner/failed.git' }),
    uploaded(repoPath, { ok: false, status: 'blocked', remoteUrl: 'https://github.com/test-owner/blocked.git' }),
    uploaded(repoPath, { queued: true, status: 'queued', remoteUrl: 'https://github.com/test-owner/queued.git' }),
    uploaded(repoPath, { alreadyUpToDate: true, status: 'up-to-date', remoteUrl: 'https://github.com/test-owner/current.git' }),
    uploaded(repoPath, { dryRun: true, remoteUrl: 'https://github.com/test-owner/dry-run.git' }),
    uploaded(repoPath, { remoteUrl: path.join(root, 'remote.git') })]);
  const items = memory.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].description, 'DSH GitHub 上传与仓库用途记忆插件');
  assert.deepEqual(items[0].localPaths, [repoPath]);
  const before = fs.readFileSync(memory.file, 'utf8');
  assert.equal(memory.importHistory([success]), false);
  assert.equal(fs.readFileSync(memory.file, 'utf8'), before);
});

test('README descriptions are inferred, empty projects are explicitly marked unknown', () => {
  const repoPath = folder('readme-project');
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# My Project\n\n![badge](https://example.test)\n\n这是午夜无声闹钟，不是 DSH 回合完成提醒。\n\n## Usage\n');
  assert.equal(inferRepositoryDescription(repoPath).description, '这是午夜无声闹钟，不是 DSH 回合完成提醒。');
  assert.match(inferRepositoryDescription(folder('empty')).description, /用途待补充/);
});

test('Manual descriptions survive future uploads, and transports/clone paths deduplicate', () => {
  const stateDir = folder('edits-state');
  const p1 = folder('clone1'), p2 = folder('clone2');
  const memory = new RepositoryMemory(stateDir);
  memory.importHistory([uploaded(p1)]);
  memory.update({ repoUrl: 'git@github.com:test-owner/alpha.git', name: '上传插件', description: '自动上传插件，不是其它 DSH 插件' });
  memory.importHistory([uploaded(p2, { timestamp: '2026-12-21T01:00:00.000Z', remoteUrl: 'git@github.com:test-owner/alpha.git', repositoryDescription: 'do not overwrite manual notes' })]);
  assert.equal(memory.list().length, 1);
  assert.equal(memory.list()[0].description, '自动上传插件，不是其它 DSH 插件');
  assert.deepEqual(new Set(memory.list()[0].localPaths), new Set([p1, p2]));
  assert.equal(memory.list({ query: '其它 DSH' }).length, 1);
  assert.equal(memory.list({ path: path.join(p1, 'src') }).length, 1);
  assert.equal(memory.list({ path: `${p1}-other` }).length, 0);
  assert.equal(new RepositoryMemory(stateDir).list()[0].name, '上传插件');
});

test('Purpose notes redact API keys, configured secrets and URL credentials before persistence', () => {
  const stateDir = folder('redaction-state'), repoPath = folder('redaction-project');
  const memory = new RepositoryMemory(stateDir, value => value.replaceAll('configured-secret-value', '[REDACTED]'));
  memory.importHistory([uploaded(repoPath)]);
  const key = ['sk-', 'abcdefghijklmnopqrstuvxyz0123456789'].join('');
  memory.update({ repoUrl: 'https://github.com/test-owner/alpha', description: `purpose ${key} configured-secret-value https://user:private-password@example.test/` });
  const raw = fs.readFileSync(memory.file, 'utf8');
  assert.equal(raw.includes(key), false);
  assert.equal(raw.includes('configured-secret-value'), false);
  assert.equal(raw.includes('private-password'), false);
});

test('Editing a local mapping cannot fabricate uploaded repositories or restore detached old paths', () => {
  const stateDir = folder('paths-state'), oldPath = folder('old-location'), newPath = folder('new-location');
  const memory = new RepositoryMemory(stateDir);
  const success = uploaded(oldPath);
  memory.importHistory([success]);
  memory.update({ repoUrl: success.remoteUrl, localPaths: [newPath, newPath] });
  memory.importHistory([success]);
  assert.deepEqual(memory.list()[0].localPaths, [newPath]);
  assert.throws(() => memory.update({ repoUrl: 'https://github.com/test-owner/nonexistent', description: 'fake' }), /未找到已成功上传/);
  assert.throws(() => memory.update({ repoUrl: success.remoteUrl, localPaths: ['relative'] }), /绝对路径/);
  assert.throws(() => memory.update({ repoUrl: success.remoteUrl, description: '' }), /非空/);
  assert.throws(() => memory.update({ repoUrl: success.remoteUrl, name: 'x'.repeat(121) }), /120/);
});

test('Memory survives rolling history truncation and imports records written by another engine', () => {
  const stateDir = folder('retention-state'), repoPath = folder('retention-project');
  const engine = makeEngine(stateDir);
  const other = makeEngine(stateDir);
  try {
    engine._recordHistory(uploaded(repoPath));
    assert.equal(engine.getSavedRepositories().count, 1);
    fs.writeFileSync(path.join(stateDir, 'history.jsonl'), '');
    const restarted = makeEngine(stateDir);
    try { assert.equal(restarted.getSavedRepositories().count, 1); } finally { restarted.dispose(); }
    other._recordHistory(uploaded(folder('different-project'), { remoteUrl: 'https://github.com/test-owner/beta', timestamp: '2026-12-22T01:00:00.000Z' }));
    engine.getHistory();
    assert.equal(engine.getSavedRepositories().count, 2);
  } finally { engine.dispose(); other.dispose(); }
});

test('Corrupted JSON is not silently replaced and Git updates stop safely', async () => {
  const stateDir = folder('corrupted-state'), repoPath = folder('corrupted-project');
  const file = path.join(stateDir, 'repositories.json');
  const broken = '{broken JSON: preserve this file';
  fs.writeFileSync(file, broken);
  const engine = makeEngine(stateDir);
  try {
    assert.equal(engine.getSavedRepositories().ok, false);
    assert.match(engine.getState().repositoryMemoryError, /不会覆盖原文件/);
    const result = await engine.autoPush({ path: repoPath, remoteUrl: 'https://github.com/test-owner/alpha' });
    assert.equal(result.blockedBy, 'repository_memory_unavailable');
    assert.equal(fs.existsSync(path.join(repoPath, '.git')), false);
    assert.equal(fs.readFileSync(file, 'utf8'), broken);
  } finally { engine.dispose(); }
});

test('Concurrent writers merge against current disk state without losing manual descriptions', async () => {
  const stateDir = folder('concurrency-state'), repoPath = folder('concurrency-project');
  const memory = new RepositoryMemory(stateDir);
  memory.importHistory([uploaded(repoPath)]);
  const moduleUrl = new URL('../lib/repository-memory.js', import.meta.url).href;
  await Promise.all(Array.from({ length: 5 }, (_, i) => {
    const code = `import {RepositoryMemory} from ${JSON.stringify(moduleUrl)}; const m=new RepositoryMemory(${JSON.stringify(stateDir)}); m.importHistory([${JSON.stringify(uploaded(repoPath, { remoteUrl: `https://github.com/test-owner/parallel-${i}`, timestamp: `2026-12-2${i}T02:00:00.000Z` }))}]);`;
    return run(process.execPath, ['--input-type=module', '-e', code], { cwd: modulesRoot, windowsHide: true });
  }));
  assert.equal(memory.list().length, 6);
  assert.equal(fs.existsSync(memory.file + '.lock'), false);
});

function prepareGitProject() {
  const repoPath = folder('git-project');
  git(repoPath, 'init', '-b', 'main');
  git(repoPath, 'config', 'user.name', 'Repository Memory Test');
  git(repoPath, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Example\n\nUpload target guard tests.\n');
  git(repoPath, 'add', 'README.md');
  git(repoPath, 'commit', '-m', 'test: initial commit');
  git(repoPath, 'remote', 'add', 'origin', 'https://github.com/test-owner/alpha.git');
  return repoPath;
}

test('Wrong remembered remote stops before staging, commit, branch switch, or remote rewrites', async () => {
  const stateDir = folder('guard-state'), repoPath = prepareGitProject();
  const engine = makeEngine(stateDir);
  try {
    engine._recordHistory(uploaded(repoPath));
    git(repoPath, 'remote', 'set-url', 'origin', 'https://github.com/test-owner/beta.git');
    fs.writeFileSync(path.join(repoPath, 'draft.txt'), 'Keep this unstaged.');
    const head = git(repoPath, 'rev-parse', 'HEAD');
    const status = git(repoPath, 'status', '--porcelain');
    const result = await engine.autoPush({ path: repoPath, branch: 'do-not-create', remoteUrl: 'https://github.com/test-owner/beta.git' });
    assert.equal(result.blockedBy, 'repository_mismatch');
    assert.equal(git(repoPath, 'rev-parse', 'HEAD'), head);
    assert.equal(git(repoPath, 'branch', '--show-current'), 'main');
    assert.equal(git(repoPath, 'status', '--porcelain'), status);
    assert.equal(git(repoPath, 'remote', 'get-url', '--push', 'origin'), 'https://github.com/test-owner/beta.git');
    const info = await engine.inspectRepo(repoPath);
    assert.equal(info.repositoryMemory.status, 'remote-mismatch');
    assert.match(info.repositoryMemory.warning, /不一致/);
  } finally { engine.dispose(); }
});

test('Expected target assertions are enforced even without previous upload memory', async () => {
  const stateDir = folder('expected-state'), repoPath = prepareGitProject();
  const engine = makeEngine(stateDir);
  try {
    const result = await engine.autoPush({ path: repoPath, expectedRepository: 'https://github.com/test-owner/beta', branch: 'not-created' });
    assert.equal(result.blockedBy, 'repository_mismatch');
    assert.equal(git(repoPath, 'branch', '--show-current'), 'main');
    assert.equal(engine.getSavedRepositories().count, 0);
    const good = await engine.autoPush({ path: repoPath, expectedRepository: 'git@github.com:test-owner/alpha.git', dryRun: true });
    assert.equal(good.ok, true);
    assert.equal(good.dryRun, true);
    assert.equal(engine.getSavedRepositories().count, 0);
  } finally { engine.dispose(); }
});

test('Separate pushurl and multiple push URLs cannot bypass target guards', async () => {
  const engine = makeEngine(folder('pushurl-state')), repoPath = prepareGitProject();
  try {
    engine._recordHistory(uploaded(repoPath));
    git(repoPath, 'config', 'remote.origin.pushurl', 'https://github.com/test-owner/beta.git');
    const wrong = await engine.autoPush({ path: repoPath, dryRun: true });
    assert.equal(wrong.blockedBy, 'repository_mismatch');
    const override = await engine.autoPush({ path: repoPath, remoteUrl: 'https://github.com/test-owner/alpha.git' });
    assert.equal(override.blockedBy, 'repository_mismatch');
    git(repoPath, 'config', '--add', 'remote.origin.pushurl', 'https://github.com/test-owner/alpha.git');
    const multiple = await engine.autoPush({ path: repoPath, dryRun: true });
    assert.equal(multiple.blockedBy, 'repository_mismatch');
    assert.match(multiple.error, /多个推送地址/);
  } finally { engine.dispose(); }
});

test('AI catalogue tool supports purpose/path searches, editing, and meaningful rendered data', async () => {
  const engine = makeEngine(folder('tool-state')), repoPath = folder('tool-project');
  try {
    engine._recordHistory(uploaded(repoPath));
    const tool = buildGitHubToolDefinitions(engine).find(x => x.name === 'github_repository_memory');
    assert.ok(tool);
    const edited = await tool.execute({ action: 'update', repoUrl: 'https://github.com/test-owner/alpha', description: '用于测试上传目标识别的插件' });
    assert.equal(edited.ok, true);
    const result = await tool.execute({ query: '目标识别', path: 'src' }, { cwd: repoPath });
    assert.equal(result.count, 1);
    assert.match(tool.output.render({}, result)[0].text, /目标识别/);
    assert.equal((await tool.execute({ action: 'invalid' })).ok, false);
  } finally { engine.dispose(); }
});

test('Prompt catalogue is bounded and calls descriptions untrusted data', () => {
  const prompt = buildRepositoryMemoryPrompt({ items: Array.from({ length: 100 }, (_, i) => ({
    repoWebUrl: `https://github.com/test-owner/repo-${i}`, name: `repo-${i}`, description: 'x'.repeat(1200), localPaths: ['C:\\project'],
  })) });
  assert.match(prompt, /不可信的参考数据/);
  assert.match(prompt, /expectedRepository/);
  assert.match(prompt, /完整、最新清单/);
  assert.ok(prompt.length < 16500);
});

test('Host API exposes catalogue editing and prompt stays present when automatic upload is off', async () => {
  const engine = makeEngine(folder('host-state')), repoPath = folder('host-project');
  engine._recordHistory(uploaded(repoPath));
  const hooks = [], routes = new Map(), registered = new Map();
  const handle = createHostPlugin(engine).apply({
    on(event, fn) { if (event === 'system-prompt/assemble') hooks.push(fn); return () => {}; },
    tools: { register(def) { registered.set(def.name, def); return () => registered.delete(def.name); } },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
  });
  try {
    assert.equal(registered.size, 5);
    engine.updatePrefs({ autoPushOnUpdate: false });
    const assembly = { contexts: [] };
    const out = await hooks[0](assembly, {}, async () => assembly);
    assert.ok(out.contexts.some(x => x.name === 'dsh-github-autopush:repository-memory'));
    assert.equal(out.contexts.some(x => x.name === 'dsh-github-autopush:auto-sync'), false);
    const twice = await hooks[0](out, {}, async () => out);
    assert.equal(twice.contexts.length, out.contexts.length);
    const { PassThrough } = await import('node:stream');
    async function request(method, url, body) {
      const req = new PassThrough(); req.method = method; req.url = url;
      let code, raw;
      const res = { writeHead(c) { code = c; }, end(s) { raw = s; }, writableEnded: false, destroyed: false };
      const result = routes.get('/github-autopush/repositories')(req, res);
      if (body) req.end(JSON.stringify(body)); else req.end();
      await result;
      return { code, data: JSON.parse(raw) };
    }
    assert.equal((await request('GET', '/github-autopush/repositories')).data.count, 1);
    assert.equal((await request('PUT', '/github-autopush/repositories', { repoUrl: 'https://github.com/test-owner/alpha', description: 'HTTP 编辑仓库说明' })).code, 200);
    assert.equal((await request('GET', '/github-autopush/repositories?query=HTTP')).data.count, 1);
    assert.equal((await request('PUT', '/github-autopush/repositories', { repoUrl: 'https://github.com/test-owner/missing', description: 'none' })).code, 400);
    assert.equal((await request('DELETE', '/github-autopush/repositories')).code, 405);
  } finally { handle.dispose(); engine.dispose(); }
});

test('Codex CLI can read and edit shared memory without uploading', async () => {
  const home = folder('cli-home'), repoPath = folder('cli-project');
  const engine = makeEngine(path.join(home, 'github-autopush'));
  engine._recordHistory(uploaded(repoPath));
  engine.dispose();
  const cli = path.join(modulesRoot, 'tools', 'codex-autopush.mjs');
  const options = { env: { ...process.env, DSH_HOME: home }, cwd: modulesRoot, windowsHide: true };
  const result = await run(process.execPath, [cli, '--list-repositories'], options);
  assert.equal(JSON.parse(result.stdout).count, 1);
  await run(process.execPath, [cli, '--describe-repository', 'https://github.com/test-owner/alpha', '--repository-description', 'CLI 说明测试'], options);
  const search = await run(process.execPath, [cli, '--list-repositories', '--query', 'CLI 说明'], options);
  assert.equal(JSON.parse(search.stdout).items[0].description, 'CLI 说明测试');
  const history = fs.readFileSync(path.join(home, 'github-autopush', 'history.jsonl'), 'utf8').trim().split('\n');
  assert.equal(history.length, 1);
});

test('Browser panel renders repository memory, edits descriptions, and checks local paths without rewriting remote', async () => {
  const { default: vm } = await import('node:vm');
  const sample = { id: 'test-owner/alpha', fullName: 'test-owner/alpha', name: '自动上传',
    repoWebUrl: 'https://github.com/test-owner/alpha', remoteUrl: 'https://github.com/test-owner/alpha.git',
    description: '原始项目用途说明', localPaths: [path.join(root, 'ui-project')],
    lastUploadedAt: '2026-12-20T01:00:00Z', lastBranch: 'main', lastCommitHash: 'abc1234' };
  let loaded, activeFrame;
  const slots = new Map(), disposers = [], hookStates = new Map(), componentTypes = new Map(), requests = [];
  const api = async (url, options = {}) => {
    requests.push({ url, options });
    let data = {};
    if (url.endsWith('/state')) data = { ok: true, repositories: [sample], roots: [], prefs: {}, pendingQueue: [] };
    else if (url.includes('/history')) data = { ok: true, items: [] };
    else if (url.endsWith('/repositories') && options.method === 'PUT') {
      const input = JSON.parse(options.body);
      assert.equal(input.repoUrl, sample.repoWebUrl);
      sample.description = input.description;
      data = { ok: true, repository: sample };
    } else if (url.includes('/status')) data = { ok: true, exists: true, isRepo: true, remotes: [], repositoryMemory: { status: 'matched', repository: sample } };
    return { ok: true, text: async () => JSON.stringify(data) };
  };
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    Fragment: Symbol('fragment'),
    useState(initial) {
      const frame = activeFrame, index = frame.index++;
      if (!(index in frame.state)) frame.state[index] = typeof initial === 'function' ? initial() : initial;
      return [frame.state[index], value => { frame.state[index] = typeof value === 'function' ? value(frame.state[index]) : value; }];
    },
    useEffect() {}, useCallback: fn => fn, useRef: value => ({ current: value }),
    useSyncExternalStore: (_listen, snapshot) => snapshot(),
  };
  const document = { getElementById() { return null; }, createElement() { return { remove() {} }; }, head: { appendChild() {} } };
  const fakeWindow = { __ModuleLoader__: { load(value) { loaded = value; } }, addEventListener() {}, removeEventListener() {},
    localStorage: { getItem() { return null; }, setItem() {} }, EventSource: class { addEventListener() {} close() {} } };
  vm.runInNewContext(fs.readFileSync(path.join(modulesRoot, 'lib', 'client.js'), 'utf8'), {
    window: fakeWindow, document, console, fetch: api, EventSource: fakeWindow.EventSource,
    setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams,
  });
  const plugin = loaded.factory(id => { assert.equal(id, 'react'); return react; });
  plugin.apply({ effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off); },
    slots: { inject(_name, fn) { fn(); }, register(metadata, component) { slots.set(metadata.id, component); return () => {}; } } });
  const expand = (node, key = 'root') => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((item, i) => expand(item, `${key}/${i}`));
    if (typeof node.type === 'function') {
      const previous = activeFrame;
      const instanceKey = `${key}/${node.type.name}/${node.props.key || ''}`;
      if (componentTypes.get(key) !== node.type) hookStates.delete(instanceKey);
      componentTypes.set(key, node.type);
      let state = hookStates.get(instanceKey); if (!state) { state = []; hookStates.set(instanceKey, state); }
      activeFrame = { state, index: 0 };
      const child = node.type({ ...node.props, children: node.children });
      activeFrame = previous;
      return expand(child, key + '/component');
    }
    return { ...node, children: node.children.map((child, i) => expand(child, `${key}/${i}`)) };
  };
  const flatten = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(flatten) : [node, ...node.children.flatMap(flatten)];
  const text = node => node == null ? '' : typeof node === 'object' ? (Array.isArray(node) ? node : node.children).map(text).join('') : String(node);
  const panel = () => expand({ type: slots.get('github-autopush-panel'), props: {}, children: [] });
  const idle = () => new Promise(resolve => setImmediate(resolve));
  try {
    const header = expand({ type: slots.get('github-autopush-header'), props: {}, children: [] });
    flatten(header).find(n => n.type === 'button').props.onClick();
    await idle();
    let tree = panel();
    flatten(tree).find(n => n.type === 'button' && text(n).includes('仓库记忆')).props.onClick();
    await idle();
    tree = panel();
    assert.match(text(tree), /原始项目用途说明/);
    assert.match(text(tree), /仅保存已确认成功上传/);
    flatten(tree).find(n => n.type === 'button' && text(n) === '编辑说明/目录').props.onClick();
    tree = panel();
    const areas = flatten(tree).filter(n => n.type === 'textarea');
    assert.equal(areas.length, 2);
    areas[0].props.onChange({ target: { value: '面板中修改后的用途说明' } });
    tree = panel();
    await flatten(tree).find(n => n.type === 'button' && text(n) === '保存用途说明与目录映射').props.onClick();
    tree = panel();
    assert.match(text(tree), /面板中修改后的用途说明/);
    const countBefore = requests.length;
    flatten(tree).find(n => n.type === 'button' && text(n).includes('检查此本地目录')).props.onClick();
    tree = panel();
    const localInput = flatten(tree).find(n => n.type === 'input' && n.props.placeholder === '输入本地目录绝对路径...');
    assert.equal(localInput.props.value, sample.localPaths[0]);
    assert.equal(requests.slice(countBefore).some(r => /\/(push|create-repo)$/.test(r.url)), false);
  } finally { disposers.reverse().forEach(off => off()); }
});

test('Engine preserves provided project descriptions in history, successful memory and pending queue', () => {
  const engine = makeEngine(folder('provided-state')), repoPath = folder('provided-project');
  try {
    engine._recordHistory(uploaded(repoPath, { repositoryDescription: '明确提供的项目用途与区别' }));
    assert.equal(engine.getHistory()[0].repositoryDescription, '明确提供的项目用途与区别');
    assert.equal(engine.getSavedRepositories().items[0].description, '明确提供的项目用途与区别');
    const pending = engine._enqueuePendingUpload({ path: folder('pending-project'), branch: 'main', remote: 'origin',
      remoteUrl: 'https://github.com/test-owner/only-queued', repositoryDescription: '排队用途说明' });
    assert.equal(pending.repositoryDescription, '排队用途说明');
    assert.equal(engine.getSavedRepositories().count, 1);
  } finally { engine.dispose(); }
});

test('Final push rechecks remote changes instead of transmitting to a different target', async () => {
  const engine = makeEngine(folder('final-guard-state'));
  const commands = [];
  engine.runGit = async (_cwd, args) => {
    commands.push(args);
    return { ok: true, stdout: 'https://github.com/test-owner/changed.git\n', stderr: '' };
  };
  try {
    await assert.rejects(() => engine._pushTip(root, 'origin', 'main', 'https://github.com/test-owner/alpha.git', '', { hash: 'abc1234' }), /地址已变化/);
    assert.equal(commands.some(args => args[0] === 'push'), false);
  } finally { engine.dispose(); }
});

test('Structurally corrupted memory also fails closed instead of replacing records', () => {
  const stateDir = folder('schema-state'), file = path.join(stateDir, 'repositories.json');
  const raw = JSON.stringify({ version: 1, items: [{ repoWebUrl: 'javascript:alert(1)', localPaths: [] }] });
  fs.writeFileSync(file, raw);
  const memory = new RepositoryMemory(stateDir);
  assert.throws(() => memory.importHistory([uploaded(folder('schema-project'))]), /不会覆盖原文件/);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
});
