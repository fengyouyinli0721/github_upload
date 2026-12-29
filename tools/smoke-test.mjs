#!/usr/bin/env node
/**
 * dsh-github-autopush 离线端到端冒烟测试（无需启动 DSH）
 *
 * 覆盖：
 *   1. lib/safety.js       — 敏感信息扫描与脱敏、大文件检测、.gitignore 幂等生成、智能 Commit 生成
 *   2. lib/git-engine.js   — 真实临时 Git 裸仓库全流程（dryRun -> 敏感拦截 -> 自动 init/commit/push -> 二次推送 -> 历史记录）
 *   3. lib/tools.js & index.js — Cordis 宿主挂载、4 个 AI Agent 工具执行与 render、HTTP 路由联调、Token 零泄露
 *   4. lib/client.js       — 模拟 window.__ModuleLoader__ 加载并验证 3 个官方插槽注册
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

let passed = 0;
let failed = 0;

async function test(title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${title}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${title}`);
    console.error(`         ${err?.stack || err}`);
  }
}

function httpRequest(port, method, path, body = null) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            // non-JSON
          }
          resolveReq({ status: res.statusCode, headers: res.headers, raw, json });
        });
      }
    );
    req.on('error', rejectReq);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  console.log(`\n=== dsh-github-autopush 冒烟测试 ===\n根目录: ${PACKAGE_ROOT}\n`);

  const sandboxRoot = mkdtempSync(join(tmpdir(), 'dsh-gh-autopush-test-'));
  const stateDir = join(sandboxRoot, 'state');
  const bareRepo = join(sandboxRoot, 'remote.git');
  const projectDir = join(sandboxRoot, 'demo-project');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(bareRepo, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  // 初始化真实本地裸仓库作为模拟 GitHub Remote
  execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' });

  try {
    const safety = await import('../lib/safety.js');
    const engineMod = await import('../lib/git-engine.js');
    const hostMod = await import('../lib/index.js');

    // ---------------- 1. safety.js ----------------
    console.log('1) safety.js 安全扫描与智能 Commit');

    await test('识别 GitHub PAT / API Key / 私钥并严格脱敏', async () => {
      const fakeDir = join(sandboxRoot, 'secret-check');
      mkdirSync(fakeDir, { recursive: true });
      const fakePat = ['ghp', '1234567890abcdefghij1234567890abcd'].join('_');
      const fakeSk = ['sk', 'proj1234567890abcdefghijklmnop'].join('-');
      writeFileSync(join(fakeDir, 'config.js'), `export const a = "${fakePat}";\nexport const b = "${fakeSk}";\n`, 'utf8');
      writeFileSync(join(fakeDir, '.env'), 'SECRET=1234567890abcdef\n', 'utf8');
      writeFileSync(join(fakeDir, 'safe.txt'), 'hello world\n', 'utf8');

      const res = await safety.scanFilesForSecrets(fakeDir, ['config.js', '.env', 'safe.txt']);
      assert.equal(res.ok, false);
      assert.ok(res.findings.length >= 3, `expected >=3 findings, got ${res.findings.length}`);
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes(fakePat), false, 'raw GitHub PAT leaked in scan output!');
      assert.equal(serialized.includes(fakeSk), false, 'raw API key leaked in scan output!');
    });

    await test('checkLargeFiles 正确检测超限文件', async () => {
      const bigDir = join(sandboxRoot, 'large-check');
      mkdirSync(bigDir, { recursive: true });
      writeFileSync(join(bigDir, 'big.bin'), Buffer.alloc(4096, 1));
      writeFileSync(join(bigDir, 'small.txt'), 'ok', 'utf8');

      const hits = await safety.checkLargeFiles(bigDir, ['big.bin', 'small.txt'], 1024);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].file, 'big.bin');
      assert.equal(hits[0].bytes, 4096);
    });

    await test('ensureGitignore 首次创建 + 二次幂等无重复', async () => {
      const giDir = join(sandboxRoot, 'gi-check');
      mkdirSync(giDir, { recursive: true });
      const first = await safety.ensureGitignore(giDir);
      assert.equal(first.created, true);
      assert.ok(first.addedRules.length > 0);
      const second = await safety.ensureGitignore(giDir);
      assert.equal(second.created, false);
      assert.equal(second.updated, false);
      assert.equal(second.addedRules.length, 0);
    });

    await test('generateCommitMessage 自动生成规范 Conventional Commit', async () => {
      const msg1 = safety.generateCommitMessage({ untracked: ['README.md', 'docs/guide.md'] });
      assert.ok(msg1.message.startsWith('docs'), `unexpected message: ${msg1.message}`);
      const msg2 = safety.generateCommitMessage({ untracked: ['src/app.js', 'src/utils.js'] }, '', { prefix: '[auto] ' });
      assert.ok(msg2.message.startsWith('[auto] '), `prefix missing: ${msg2.message}`);
    });

    // ---------------- 2. git-engine.js ----------------
    console.log('\n2) git-engine.js 真实 Git 推送全流程');

    const engine = new engineMod.GitAutoPushEngine(
      {
        defaultBranch: 'main',
        autoInit: true,
        autoGitignore: true,
        secretScan: true,
        blockOnSecret: true,
        dailyUploadLimitEnabled: false,
      },
      { stateDir, enableScheduler: false }
    );

    await test('remoteUrlToWebUrl 正确转换 HTTPS 与 SSH 地址', async () => {
      assert.equal(
        engineMod.remoteUrlToWebUrl('git@github.com:alice/demo-repo.git'),
        'https://github.com/alice/demo-repo'
      );
      assert.equal(
        engineMod.remoteUrlToWebUrl('https://github.com/alice/demo-repo.git'),
        'https://github.com/alice/demo-repo'
      );
    });

    await test('上传失败提示用通俗中文说明原因和下一步', async () => {
      assert.match(engineMod.diagnosePushError('remote: error: GH006: Protected branch update failed'), /不允许直接上传/);
      assert.match(engineMod.diagnosePushError('! [rejected] main -> main (non-fast-forward)'), /先拉取并合并/);
      assert.match(engineMod.diagnosePushError('fatal: unable to access: Could not resolve host: github.com'), /检查网络/);
      assert.match(engineMod.diagnosePushError('remote: error: GH013: secret scanning push protection'), /密码或密钥/);
    });

    await test('inspectRepo 识别未初始化目录', async () => {
      writeFileSync(join(projectDir, 'index.js'), 'console.log("hello");\n', 'utf8');
      writeFileSync(join(projectDir, '说明文档.md'), '# 中文文件名测试\n', 'utf8');
      const status = await engine.inspectRepo(projectDir);
      assert.equal(status.ok, true);
      assert.equal(status.exists, true);
      assert.equal(status.gitAvailable, true);
      assert.equal(status.isRepo, false);
    });

    await test('autoPush dryRun 预演不创建 .git 且返回完整计划', async () => {
      const plan = await engine.autoPush({
        path: projectDir,
        remoteUrl: bareRepo,
        branch: 'main',
        dryRun: true,
      });
      assert.equal(plan.ok, true);
      assert.equal(plan.dryRun, true);
      assert.ok(typeof plan.commitMessage === 'string' && plan.commitMessage.length > 0);
      const after = await engine.inspectRepo(projectDir);
      assert.equal(after.isRepo, false, 'dryRun should not initialize .git');
    });

    await test('autoPush 发现敏感信息时默认拦截且不推送', async () => {
      const leakFile = join(projectDir, 'leak.js');
      const leakToken = ['ghp', 'ABCDEF1234567890abcdef1234567890'].join('_');
      writeFileSync(leakFile, `const token = "${leakToken}";\n`, 'utf8');
      const blocked = await engine.autoPush({
        path: projectDir,
        remoteUrl: bareRepo,
        branch: 'main',
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.blockedBy, 'secrets');
      assert.ok(Array.isArray(blocked.findings) && blocked.findings.length >= 1);
      rmSync(leakFile, { force: true });
    });

    await test('autoPush 真实执行 init -> .gitignore -> add -> commit -> push 到裸仓库', async () => {
      // 确保仓库内有本地 user.name / user.email（即使运行环境没配全局 git config 也能稳过）
      execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'DSH Smoke Test'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'smoke@dsh.local'], { cwd: projectDir, stdio: 'ignore' });

      const pushed = await engine.autoPush({
        path: projectDir,
        remoteUrl: bareRepo,
        branch: 'main',
        source: 'agent',
      });
      assert.equal(pushed.ok, true, `push failed: ${JSON.stringify(pushed)}`);
      assert.ok(pushed.commitHash, 'missing commitHash');
      assert.equal(pushed.branch, 'main');

      // 验证裸仓库真实收到 refs/heads/main
      const remoteLog = await engine.runGit(sandboxRoot, ['--git-dir', bareRepo, 'log', 'main', '--oneline']);
      assert.equal(remoteLog.ok, true, `remote log failed: ${remoteLog.stderr}`);
      assert.ok(remoteLog.stdout.trim().length > 0, 'bare remote has no commits on main');

      // 验证中文文件名未被误处理，且 .gitignore 已生成
      const filesInHead = await engine.runGit(sandboxRoot, ['-c', 'core.quotepath=false', '--git-dir', bareRepo, 'ls-tree', '-r', '--name-only', 'main']);
      assert.equal(filesInHead.ok, true, `ls-tree failed: ${filesInHead.stderr}`);
      assert.ok(filesInHead.stdout.includes('index.js'));
      assert.ok(filesInHead.stdout.includes('.gitignore'));
      assert.ok(filesInHead.stdout.includes('说明文档.md'));
    });

    await test('工作区干净时再次 autoPush 返回 alreadyUpToDate', async () => {
      const again = await engine.autoPush({
        path: projectDir,
        branch: 'main',
      });
      assert.equal(again.ok, true);
      assert.equal(again.alreadyUpToDate, true);
    });

    await test('修改代码后二次推送成功并写入历史记录', async () => {
      writeFileSync(join(projectDir, 'index.js'), 'console.log("hello v2");\n', 'utf8');
      const pushed2 = await engine.autoPush({
        path: projectDir,
        message: 'feat: upgrade demo output to v2',
        source: 'ui',
      });
      assert.equal(pushed2.ok, true, `second push failed: ${JSON.stringify(pushed2)}`);
      const history = engine.getHistory(10);
      assert.ok(history.length >= 2, `expected >=2 history items, got ${history.length}`);
      assert.equal(history[0].commitMessage, 'feat: upgrade demo output to v2');
    });

    await test('Codex CLI 推送成功并把 Codex 与无需上传结果写入 DSH 历史', async () => {
      const codexDshHome = join(sandboxRoot, 'codex-dsh-home');
      const sharedStateDir = join(codexDshHome, 'github-autopush');
      const liveDshEngine = new engineMod.GitAutoPushEngine({}, { stateDir: sharedStateDir });
      const liveUpdate = new Promise((resolveEvent, rejectEvent) => {
        const timer = setTimeout(() => rejectEvent(new Error('DSH did not receive the Codex history update')), 10000);
        liveDshEngine.once('history', (payload) => {
          clearTimeout(timer);
          resolveEvent(payload);
        });
      });
      writeFileSync(join(projectDir, 'index.js'), 'console.log("hello from Codex");\n', 'utf8');
      const cliPath = join(PACKAGE_ROOT, 'tools', 'codex-autopush.mjs');
      const cliOutput = execFileSync(process.execPath, [cliPath, '--path', projectDir], {
        encoding: 'utf8',
        env: { ...process.env, DSH_HOME: codexDshHome },
      });
      assert.match(cliOutput, /\[Codex 上传\] 上传成功/);
      assert.match(cliOutput, /已写入 DSH「上传记录」/);
      const liveHistoryPayload = await liveUpdate;
      assert.ok(liveHistoryPayload.items.some((item) => item.source === 'codex' && item.ok));
      liveDshEngine.dispose();

      const secondOutput = execFileSync(process.execPath, [cliPath, '--path', projectDir], {
        encoding: 'utf8',
        env: { ...process.env, DSH_HOME: codexDshHome },
      });
      assert.match(secondOutput, /无需上传/);

      const codexEngine = new engineMod.GitAutoPushEngine({}, { stateDir: join(codexDshHome, 'github-autopush') });
      const latest = codexEngine.getHistory(2);
      assert.equal(latest[0].source, 'codex');
      assert.equal(latest[0].status, 'up-to-date');
      assert.equal(latest[1].source, 'codex');
      assert.equal(latest[1].status, 'success');
      codexEngine.dispose();
    });

    await test('保存 Token 后 getState / inspectRepo 绝不泄露明文', async () => {
      const dummyToken = ['ghp', 'SUPERSECRETTOKENVALUE1234567890'].join('_');
      const st = engine.updatePrefs({ token: dummyToken });
      assert.equal(st.hasToken, true);
      assert.equal(st.tokenSource, 'persisted');
      assert.equal(JSON.stringify(st).includes(dummyToken), false);
      const repoSt = await engine.inspectRepo(projectDir);
      assert.equal(repoSt.hasToken, true);
      assert.equal(JSON.stringify(repoSt).includes(dummyToken), false);
      const cleared = engine.updatePrefs({ clearToken: true });
      assert.equal(JSON.stringify(cleared).includes(dummyToken), false);
    });

    await test('每日仅上传一次机制：当日第二次自动本地提交并入队，次日自动补传成功', async () => {
      const dailyStateDir = join(sandboxRoot, 'daily-limit-state');
      mkdirSync(dailyStateDir, { recursive: true });
      let mockNow = new Date(2026, 11, 20, 12);
      const dailyEngine = new engineMod.GitAutoPushEngine(
        {
          defaultBranch: 'main',
          dailyUploadLimitEnabled: true,
          maxDailyUploads: 1,
          dailyQueueAutoFlush: true,
        },
        { stateDir: dailyStateDir, enableScheduler: false, now: () => mockNow }
      );
      try {
        writeFileSync(join(projectDir, 'daily.txt'), 'day1 first push\n', 'utf8');
        const first = await dailyEngine.autoPush({
          path: projectDir,
          message: 'feat: day1 first upload',
          source: 'agent',
        });
        assert.equal(first.ok, true, `first daily push should succeed: ${JSON.stringify(first)}`);
        assert.equal(first.pushed, true);
        assert.equal(dailyEngine.getDailyQuotaStatus().used, 1);
        assert.equal(dailyEngine.getDailyQuotaStatus().exhausted, true);

        const beforeRemoteHead = (await dailyEngine.runGit(sandboxRoot, ['--git-dir', bareRepo, 'rev-parse', 'main'])).stdout.trim();

        writeFileSync(join(projectDir, 'daily.txt'), 'day1 second push queued\n', 'utf8');
        const second = await dailyEngine.autoPush({
          path: projectDir,
          message: 'feat: day1 queued for tomorrow',
          source: 'agent',
        });
        assert.equal(second.ok, false);
        assert.equal(second.queued, true);
        assert.equal(second.pushed, false);
        assert.equal(second.blockedBy, 'daily_limit');
        assert.equal(second.scheduledDate, '2026-12-21');
        assert.ok(second.commitHash, 'queued change should be committed locally');
        assert.equal(dailyEngine.getPendingQueue().length, 1);

        // 验证队列日志：统计待传 commit 数与按天排期日期
        const qLog = await dailyEngine.getQueueLogSummary();
        assert.equal(qLog.ok, true);
        assert.equal(qLog.summary.queuedRepoCount, 1);
        assert.ok(qLog.summary.queuedCommitCount >= 1, 'should report >=1 queued commit');
        assert.equal(qLog.queuedItems[0].plannedUploadDate, '2026-12-21');
        assert.ok(qLog.uploadLog.some((row) => row.kind === 'queued' && row.uploadDate === '2026-12-21'));
        assert.ok(qLog.uploadLog.some((row) => row.kind === 'pushed' && row.uploadDate === '2026-12-20'));

        const duringRemoteHead = (await dailyEngine.runGit(sandboxRoot, ['--git-dir', bareRepo, 'rev-parse', 'main'])).stdout.trim();
        assert.equal(duringRemoteHead, beforeRemoteHead, 'remote should not be updated while daily limit is exhausted');

        // 当天尝试补传应被配额挡住
        const sameDayFlush = await dailyEngine.flushPendingQueue({ source: 'scheduler' });
        assert.equal(sameDayFlush.processed.length, 0);
        assert.equal(sameDayFlush.remaining, 1);

        // 跨到次日，自动补传成功并清空待传队列
        mockNow = new Date(2026, 11, 21, 0, 1);
        const git = (...args) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8', windowsHide: true }).trim();
        const remote = (...args) => git('--git-dir', bareRepo, ...args);
        const queuedHead = git('rev-parse', 'HEAD');
        assert.match(git('show', '-s', '--format=%aI', queuedHead), /^2026-12-20T12:00/);
        writeFileSync(join(projectDir, 'draft.txt'), 'not approved');
        git('add', 'draft.txt');
        writeFileSync(join(projectDir, 'daily.txt'), 'edited after queue');
        const dirty = git('status', '--porcelain');
        const realRun = dailyEngine.runGit.bind(dailyEngine);
        dailyEngine.runGit = (cwd, args, options) => args[0] === 'push'
          ? Promise.resolve({ ok: false, stderr: 'test: connection reset' }) : realRun(cwd, args, options);
        const failed = await dailyEngine.runDailyCheck();
        assert.equal(failed.ok, false);
        assert.equal(failed.remaining, 1);
        assert.equal(git('rev-parse', 'HEAD'), queuedHead);
        assert.equal(failed.dailyQuota.used, 0);
        assert.equal((await dailyEngine.getQueueLogSummary()).dailyCalendar.at(-1).status, 'error');
        assert.equal((await dailyEngine.runDailyCheck()).processed.length, 0, 'cooldown should suppress retry');
        dailyEngine.runGit = realRun;
        mockNow = new Date(2026, 11, 21, 0, 16);
        const other = new engineMod.GitAutoPushEngine({}, { stateDir: dailyStateDir, enableScheduler: false, now: () => mockNow });
        const [nextDayFlush, concurrent] = await Promise.all([dailyEngine.runDailyCheck(), other.runDailyCheck()]);
        other.dispose();
        assert.equal(concurrent.skipped, true);
        assert.equal(git('status', '--porcelain'), dirty, 'staged/unstaged edits must remain untouched');
        assert.equal(remote('rev-parse', 'main^'), queuedHead);
        assert.equal(remote('rev-parse', 'main^{tree}'), git('rev-parse', `${queuedHead}^{tree}`));
        assert.match(remote('show', '-s', '--format=%aI %cI', 'main'), /^2026-12-21T00:16:00\S+ 2026-12-21T00:16:00/);
        assert.equal(remote('rev-parse', 'main'), git('rev-parse', 'HEAD'));
        assert.equal((await dailyEngine.getQueueLogSummary()).dailyCalendar.at(-1).status, 'success');
        git('restore', '--staged', 'draft.txt');
        rmSync(join(projectDir, 'draft.txt'));
        assert.equal(nextDayFlush.ok, true);
        assert.equal(nextDayFlush.processed.length, 1);
        assert.equal(nextDayFlush.processed[0].ok, true);
        assert.equal(nextDayFlush.remaining, 0);
        assert.equal(dailyEngine.getPendingQueue().length, 0);

        const afterRemoteHead = (await dailyEngine.runGit(sandboxRoot, ['--git-dir', bareRepo, 'rev-parse', 'main'])).stdout.trim();
        assert.notEqual(afterRemoteHead, beforeRemoteHead, 'remote should receive queued commit on next day');

        // 次日额度已用完，显式 bypassDailyLimit 可立即推送
        writeFileSync(join(projectDir, 'daily.txt'), 'day2 urgent bypass\n', 'utf8');
        const bypassed = await dailyEngine.autoPush({
          path: projectDir,
          message: 'fix: urgent bypass daily limit',
          bypassDailyLimit: true,
          source: 'ui',
        });
        assert.equal(bypassed.ok, true);
        assert.equal(bypassed.pushed, true);
      } finally {
        dailyEngine.dispose();
      }
    });

    await test('无改动日保底只引用已同步的默认分支，保留草稿并拒绝重复或误传', async () => {
      const git = (...args) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8', windowsHide: true }).trim();
      const remote = (...args) => git('--git-dir', bareRepo, ...args);
      remote('symbolic-ref', 'HEAD', 'refs/heads/main');
      const original = remote('rev-parse', 'main');
      const originalTree = remote('rev-parse', 'main^{tree}');
      let now = new Date(2026, 11, 31, 20, 59);
      const worker = new engineMod.GitAutoPushEngine({}, {
        stateDir: join(sandboxRoot, 'fallback-state'), enableScheduler: false, now: () => now,
      });
      try {
        worker.updatePrefs({ dailySnapshotPath: projectDir });
        writeFileSync(join(projectDir, 'draft.txt'), 'not for upload');
        git('add', 'draft.txt');
        assert.equal((await worker.runDailyCheck()).processed.length, 0);
        now = new Date(2026, 11, 31, 21);
        assert.equal((await worker.flushPendingQueue()).processed.length, 0);
        const result = await worker.runDailyCheck();
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.processed[0].authorDate, '2026-12-31');
        assert.equal(remote('rev-parse', 'main^'), original);
        assert.equal(remote('rev-parse', 'main^{tree}'), originalTree);
        assert.equal(git('diff', '--cached', '--name-only'), 'draft.txt');
        now = new Date(2026, 11, 31, 23, 50);
        assert.equal((await worker.runDailyCheck()).processed.length, 0);
        const last = remote('rev-parse', 'main');
        now = new Date(2027, 0, 2, 21);
        git('commit', '-m', 'chore: unapproved work');
        const blocked = await worker.runDailyCheck();
        assert.equal(blocked.ok, false);
        assert.equal(remote('rev-parse', 'main'), last);
        const calendar = (await worker.getQueueLogSummary()).dailyCalendar;
        assert.deepEqual(calendar.slice(-3).map(x => x.status), ['success', 'error', 'error']);
        assert.equal(calendar.at(-2).date, '2027-01-01');
        worker.updatePrefs({ dailyQueueAutoFlush: false });
        assert.equal((await worker.runDailyCheck()).skipped, true);
        git('revert', '--no-edit', 'HEAD');
      } finally {
        worker.dispose();
      }
    });

    await test('原生 push 未获远端确认时不报成功，超时释放配额并显示红点', async () => {
      let now = new Date(2026, 11, 30, 8);
      const verifier = new engineMod.GitAutoPushEngine({}, {
        stateDir: join(sandboxRoot, 'verification'), enableScheduler: false, now: () => now,
      });
      try {
        verifier._recordHistory({ status: 'verifying', source: 'git-hook', path: projectDir,
          branch: 'main', remote: 'origin', commitFullHash: '1'.repeat(40), commitHash: '1111111' });
        assert.equal(verifier.getDailyQuotaStatus().used, 0);
        assert.equal(verifier.getDailyQuotaStatus().exhausted, true);
        now = new Date(2026, 11, 30, 8, 6);
        await verifier.runDailyCheck();
        assert.equal(verifier.getDailyQuotaStatus().exhausted, false);
        assert.equal(verifier.getHistory().length, 1);
        assert.equal(verifier.getHistory()[0].status, 'failed');
        assert.equal((await verifier.getQueueLogSummary()).dailyCalendar.at(-1).status, 'error');
      } finally {
        verifier.dispose();
      }
    });

    await test('全局 Git pre-push 钩子：原生 git push 首次计入配额、第二次拦截入队、环境变量可放行', async () => {
      const hookDshHome = join(sandboxRoot, 'hook-dsh-home');
      const hookStateDir = join(hookDshHome, 'github-autopush');
      const hooksDir = join(hookStateDir, 'git-hooks');
      mkdirSync(hooksDir, { recursive: true });
      const nodePosix = process.execPath.replace(/\\/g, '/');
      const hookScriptPosix = join(PACKAGE_ROOT, 'tools', 'git-pre-push-hook.mjs').replace(/\\/g, '/');
      writeFileSync(
        join(hooksDir, 'pre-push'),
        `#!/bin/sh\nexec "${nodePosix}" "${hookScriptPosix}" "$@"\n`,
        { encoding: 'utf8', mode: 0o755 },
      );
      const hooksDirPosix = hooksDir.replace(/\\/g, '/');
      const baseEnv = {
        ...process.env,
        DSH_HOME: hookDshHome,
        DSH_GITHUB_AUTOPUSH_ENFORCE_LOCAL: '1',
      };

      // 首次原生 git push 应放行并计入今日配额
      writeFileSync(join(projectDir, 'hook-test.txt'), 'first native push\n', 'utf8');
      execFileSync('git', ['add', 'hook-test.txt'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'feat: native push 1'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['-c', `core.hooksPath=${hooksDirPosix}`, 'push', 'origin', 'main'], {
        cwd: projectDir,
        env: baseEnv,
        stdio: 'pipe',
      });

      const hookEngine = new engineMod.GitAutoPushEngine({}, { stateDir: hookStateDir, enableScheduler: false });
      try {
        assert.equal(hookEngine.getDailyQuotaStatus().reserved, 1);
        assert.equal(hookEngine.getHistory(1)[0].status, 'verifying');
        await hookEngine.runDailyCheck();
        assert.equal(hookEngine.getDailyQuotaStatus().used, 1);
        assert.equal(hookEngine.getDailyQuotaStatus().exhausted, true);

        // 第二次原生 git push 应被钩子拦截并写入待传队列
        writeFileSync(join(projectDir, 'hook-test.txt'), 'second native push blocked\n', 'utf8');
        execFileSync('git', ['add', 'hook-test.txt'], { cwd: projectDir, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'feat: native push 2'], { cwd: projectDir, stdio: 'ignore' });
        let blocked = false;
        let errOut = '';
        try {
          execFileSync('git', ['-c', `core.hooksPath=${hooksDirPosix}`, 'push', 'origin', 'main'], {
            cwd: projectDir,
            env: baseEnv,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          blocked = true;
          errOut = String(err?.stderr || err?.message || '');
        }
        assert.equal(blocked, true, 'second native git push should be blocked by pre-push hook');
        assert.match(errOut, /已拦截本次 git push/);
        assert.equal(hookEngine.getPendingQueue().length, 1);

        // 显式 DSH_GITHUB_AUTOPUSH_BYPASS_HOOK=1 可放行
        execFileSync('git', ['-c', `core.hooksPath=${hooksDirPosix}`, 'push', 'origin', 'main'], {
          cwd: projectDir,
          env: { ...baseEnv, DSH_GITHUB_AUTOPUSH_BYPASS_HOOK: '1' },
          stdio: 'pipe',
        });
      } finally {
        hookEngine.dispose();
      }
    });

    engine.dispose();

    // ---------------- 3. Host Plugin (tools + HTTP routes) ----------------
    console.log('\n3) lib/index.js & lib/tools.js 宿主插件与路由/工具联调');

    const registeredTools = new Map();
    const registeredRoutes = new Map();
    const promptHooks = [];
    const cleanups = [];

    const mockCtx = {
      logger: { info() {}, warn() {}, error() {} },
      get() { return null; },
      on(event, fn) {
        if (event === 'system-prompt/assemble' && typeof fn === 'function') {
          promptHooks.push(fn);
          return () => {
            const idx = promptHooks.indexOf(fn);
            if (idx >= 0) promptHooks.splice(idx, 1);
          };
        }
        return () => {};
      },
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') cleanups.push(d);
      },
      inject(deps, cb) {
        const scoped = {
          logger: mockCtx.logger,
          get: mockCtx.get,
          on(_ev, fn) { if (typeof fn === 'function') cleanups.push(fn); },
          tools: {
            register(def) {
              registeredTools.set(def.name, def);
              return () => registeredTools.delete(def.name);
            },
          },
          webServer: {
            register(route) {
              registeredRoutes.set(route.path, route.handler);
              return () => registeredRoutes.delete(route.path);
            },
          },
        };
        cb(scoped);
      },
    };

    const hostStateDir = join(sandboxRoot, 'host-state');
    mkdirSync(hostStateDir, { recursive: true });
    const hostHandle = hostMod.apply(mockCtx, { stateDir: hostStateDir, roots: [projectDir] });

    await test('宿主正确注册 5 个 AI Agent 工具、HTTP/SSE 路由与两类提示钩子', async () => {
      for (const name of ['github_repository_memory', 'github_repo_status', 'github_autopush', 'github_create_repo', 'github_push_history']) {
        assert.ok(registeredTools.has(name), `missing tool: ${name}`);
      }
      for (const route of [
        '/github-autopush/state',
        '/github-autopush/prefs',
        '/github-autopush/status',
        '/github-autopush/push',
        '/github-autopush/create-repo',
        '/github-autopush/history',
        '/github-autopush/repositories',
        '/github-autopush/queue',
        '/github-autopush/queue/log',
        '/github-autopush/queue/flush',
        '/github-autopush/queue/remove',
        '/github-autopush/events',
      ]) {
        assert.ok(registeredRoutes.has(route), `missing route: ${route}`);
      }
      assert.equal(promptHooks.length, 1, 'expected system-prompt/assemble hook to be registered');
    });

    await test('system-prompt/assemble 默认注入原仓库更新自动上传提示，关闭偏好后不再注入', async () => {
      const hook = promptHooks[0];
      const baseAssembly = { contexts: [{ name: 'existing', order: 100, text: 'hello' }] };
      const outOn = await hook(baseAssembly, {}, async () => baseAssembly);
      const injected = outOn.contexts.find((c) => c.name === 'dsh-github-autopush:auto-sync');
      assert.ok(injected, 'auto-sync context not injected');
      assert.ok(injected.text.includes('github_autopush'), 'injected prompt should mention github_autopush');
      assert.ok(injected.text.includes('无需等待用户额外说明'), 'injected prompt should instruct auto upload without user reminder');

      hostHandle.engine.updatePrefs({ autoPushOnUpdate: false });
      const outOff = await hook(baseAssembly, {}, async () => baseAssembly);
      assert.equal(outOff.contexts.some((c) => c.name === 'dsh-github-autopush:auto-sync'), false, 'should not inject when autoPushOnUpdate is false');
      assert.ok(outOff.contexts.some(c => c.name === 'dsh-github-autopush:repository-memory'), 'repository identification must stay enabled');
      hostHandle.engine.updatePrefs({ autoPushOnUpdate: true });
    });

    await test('AI 工具 github_repo_status 与 github_autopush(dryRun) 可直接调用并渲染非空输出', async () => {
      const statusTool = registeredTools.get('github_repo_status');
      const statusVal = await statusTool.execute({ path: projectDir }, { cwd: projectDir });
      assert.equal(statusVal.ok, true);
      assert.equal(statusVal.isRepo, true);
      const renderedStatus = statusTool.output.render({ path: projectDir }, statusVal);
      assert.ok(Array.isArray(renderedStatus) && renderedStatus[0]?.text?.length > 10);

      writeFileSync(join(projectDir, 'agent-file.js'), 'export const ok = true;\n', 'utf8');
      const pushTool = registeredTools.get('github_autopush');
      const pushVal = await pushTool.execute({ path: projectDir, dryRun: true }, { cwd: projectDir });
      assert.equal(pushVal.ok, true);
      assert.equal(pushVal.dryRun, true);
      const renderedPush = pushTool.output.render({ path: projectDir, dryRun: true }, pushVal);
      assert.ok(Array.isArray(renderedPush) && renderedPush[0]?.text?.length > 10);
    });

    await test('HTTP 路由 /state, /status, /prefs, /push(dryRun), /history 全部返回正确 JSON', async () => {
      const server = http.createServer((req, res) => {
        const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
        const handler = registeredRoutes.get(pathname);
        if (!handler) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        Promise.resolve(handler(req, res)).catch((err) => {
          res.writeHead(500);
          res.end(String(err));
        });
      });

      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      try {
        const s1 = await httpRequest(port, 'GET', '/github-autopush/state');
        assert.equal(s1.status, 200);
        assert.equal(s1.json.ok, true);
        assert.ok(Array.isArray(s1.json.roots));

        const s2 = await httpRequest(port, 'GET', `/github-autopush/status?path=${encodeURIComponent(projectDir)}`);
        assert.equal(s2.status, 200);
        assert.equal(s2.json.ok, true);
        assert.equal(s2.json.isRepo, true);

        const s3 = await httpRequest(port, 'PUT', '/github-autopush/prefs', { commitPrefix: '[dsh] ' });
        assert.equal(s3.status, 200);
        assert.equal(s3.json.prefs.commitPrefix, '[dsh] ');

        const s4 = await httpRequest(port, 'POST', '/github-autopush/push', { path: projectDir, dryRun: true });
        assert.equal(s4.status, 200);
        assert.equal(s4.json.ok, true);
        assert.equal(s4.json.dryRun, true);

        const s5 = await httpRequest(port, 'GET', '/github-autopush/history');
        assert.equal(s5.status, 200);
        assert.equal(s5.json.ok, true);
        assert.ok(Array.isArray(s5.json.items));

        const s6 = await httpRequest(port, 'GET', '/github-autopush/queue');
        assert.equal(s6.status, 200);
        assert.equal(s6.json.ok, true);
        assert.ok(Array.isArray(s6.json.items));
        assert.ok(s6.json.dailyQuota && typeof s6.json.dailyQuota === 'object');

        const s7 = await httpRequest(port, 'GET', '/github-autopush/queue/log');
        assert.equal(s7.status, 200);
        assert.equal(s7.json.ok, true);
        assert.ok(s7.json.summary && typeof s7.json.summary.queuedCommitCount === 'number');
        assert.ok(Array.isArray(s7.json.queuedItems));
        assert.ok(Array.isArray(s7.json.uploadLog));
        assert.equal(s7.json.dailyCalendar.length, 14);
      } finally {
        await new Promise((r) => server.close(r));
      }
    });

    for (const d of cleanups) {
      try { d(); } catch { /* ignore */ }
    }

    // ---------------- 4. Client Bundle ----------------
    console.log('\n4) lib/client.js 浏览器插件加载与插槽注册');

    await test('window.__ModuleLoader__.load 注册 id 正确且挂入 3 个官方插槽', async () => {
      const clientCode = readFileSync(join(PACKAGE_ROOT, 'lib', 'client.js'), 'utf8');
      let loadedModule = null;
      const registeredSlots = [];
      const mockWindow = {
        __ModuleLoader__: {
          load(mod) { loadedModule = mod; },
        },
        addEventListener() {},
        removeEventListener() {},
        localStorage: { getItem() { return null; }, setItem() {} },
        EventSource: class { close() {} addEventListener() {} },
        fetch: async () => ({ ok: true, json: async () => ({}) }),
      };
      const mockDocument = {
        getElementById() { return null; },
        createElement() { return { id: '', textContent: '', remove() {} }; },
        head: { appendChild() {} },
      };

      vm.runInNewContext(clientCode, {
        window: mockWindow,
        document: mockDocument,
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        URL,
        URLSearchParams,
      });

      assert.ok(loadedModule, 'client.js did not call window.__ModuleLoader__.load');
      assert.equal(loadedModule.id, 'dsh-github-autopush');
      assert.equal(typeof loadedModule.factory, 'function');

      const fakeReact = {
        createElement: () => null,
        useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
        useEffect: () => {},
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useRef: (v) => ({ current: v }),
        useSyncExternalStore: (_sub, snap) => snap(),
        Fragment: Symbol('Fragment'),
      };
      const plugin = loadedModule.factory((id) => {
        if (id === 'react') return fakeReact;
        throw new Error(`unexpected require(${id})`);
      });

      assert.equal(plugin.name, 'github-autopush');
      assert.deepEqual(Array.from(plugin.inject), ['slots']);
      assert.equal(typeof plugin.apply, 'function');

      const clientDisposers = [];
      plugin.apply({
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') clientDisposers.push(d);
        },
        slots: {
          inject(_name, fn) { fn(); },
          register(meta, component) {
            registeredSlots.push({ meta, component });
            return () => {};
          },
        },
      });

      const slotNames = registeredSlots.map((s) => s.meta.name);
      assert.ok(slotNames.includes('conversation.session.header.actions'), 'missing header slot');
      assert.ok(slotNames.includes('sidebar.footer.action'), 'missing sidebar footer slot');
      assert.ok(slotNames.includes('shell.overlay'), 'missing shell.overlay slot');

      for (const d of clientDisposers) {
        try { d(); } catch { /* ignore */ }
      }
    });
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }

  console.log(`\n=== 测试汇总：${passed} 通过，${failed} 失败 ===\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
