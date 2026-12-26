#!/usr/bin/env node
/**
 * Global Git pre-push hook for dsh-github-autopush.
 *
 * Enforces the shared daily upload limit across ALL agents and CLI tools
 * (Claude Code, Codex raw git push, manual git push, IDE push, etc.).
 *
 * - Bypass for internal plugin pushes or explicit user override:
 *     DSH_GITHUB_AUTOPUSH_BYPASS_HOOK=1
 * - Local filesystem bare repos (e.g. unit tests) are skipped unless:
 *     DSH_GITHUB_AUTOPUSH_ENFORCE_LOCAL=1
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GitAutoPushEngine, remoteUrlToWebUrl } from '../lib/git-engine.js';
import { tryUploadLock } from '../lib/daily.js';

const ZERO_SHA = '0000000000000000000000000000000000000000';

function isNetworkRemoteUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) return true;
  // SCP-like SSH syntax: git@github.com:owner/repo.git (exclude Windows drive paths C:\...)
  if (!/^[A-Za-z]:[\\/]/.test(trimmed) && /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s/].*$/.test(trimmed)) {
    return true;
  }
  return false;
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function runGitSafe(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

function parsePushLines(stdinText) {
  const updates = [];
  for (const rawLine of String(stdinText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    // Skip no-op updates where remote already matches local
    if (localSha && remoteSha && localSha === remoteSha) continue;
    updates.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return updates;
}

function main() {
  if (process.env.DSH_GITHUB_AUTOPUSH_BYPASS_HOOK === '1') {
    process.exit(0);
  }

  const remoteName = (process.argv[2] || 'origin').trim() || 'origin';
  const remoteUrlArg = (process.argv[3] || '').trim();
  const cwd = process.cwd();
  const repoRoot = path.resolve(runGitSafe(cwd, ['rev-parse', '--show-toplevel']) || cwd);
  const remoteUrl = remoteUrlArg || runGitSafe(repoRoot, ['remote', 'get-url', remoteName]);

  const enforceLocal = process.env.DSH_GITHUB_AUTOPUSH_ENFORCE_LOCAL === '1';
  if (!enforceLocal && !isNetworkRemoteUrl(remoteUrl)) {
    process.exit(0);
  }

  const stdinText = readStdinSync();
  const updates = parsePushLines(stdinText);
  if (updates.length === 0) {
    process.exit(0);
  }

  // A tag or branch deletion is not a code delivery. Never queue it as HEAD.
  const primaryUpdate = updates.find(u => u.remoteRef.startsWith('refs/heads/') && u.localSha !== ZERO_SHA);
  if (!primaryUpdate) return;
  const branch = primaryUpdate.remoteRef.slice('refs/heads/'.length);
  const commitFullHash = primaryUpdate.localSha;
  const commitHash = commitFullHash ? commitFullHash.slice(0, 7) : '';
  const commitMessage = commitFullHash
    ? runGitSafe(repoRoot, ['log', '-1', '--format=%s', commitFullHash]) || '(git push)'
    : '(git push)';
  const repoWebUrl = remoteUrlToWebUrl(remoteUrl);

  const engine = new GitAutoPushEngine({}, { enableScheduler: false });
  const release = tryUploadLock(engine.stateDir);
  try {
    if (!release) {
      console.error('[dsh-github-autopush] 另一个上传任务正在运行，请稍后重试。');
      process.exitCode = 1;
      return;
    }
    const quota = engine.getDailyQuotaStatus();
    if (!quota.enabled) return;

    if (quota.exhausted) {
      if (updates.length !== 1 || primaryUpdate.localRef !== primaryUpdate.remoteRef) {
        console.error('[dsh-github-autopush] 今日上传额度已用完，多分支或改名推送请稍后手动重试。');
        process.exitCode = 1;
        return;
      }
      const queued = engine._enqueuePendingUpload({
        path: repoRoot,
        branch,
        remote: remoteName,
        remoteUrl,
        repoWebUrl,
        commitHash,
        commitFullHash,
        commitMessage,
        source: 'git-hook',
        pullBeforePush: false,
        force: false,
        scheduledDate: quota.nextDate,
      });
      const scheduledDate = queued.plannedUploadDate || quota.nextDate;

      const hint =
        `当前已开启「每天最多上传 ${quota.limit} 次」全局机制，今日额度已用完（${quota.used}/${quota.limit}）。` +
        `本次提交（${commitHash || branch}）已保存在本地并自动加入待传队列，预计在 ${scheduledDate} 自动补传。` +
        `如确需今日立即推送，请设置环境变量 DSH_GITHUB_AUTOPUSH_BYPASS_HOOK=1 后重试。`;

      engine._recordHistory({
        ok: false,
        status: 'queued',
        queued: true,
        scheduledDate,
        blockedBy: 'daily_limit',
        source: 'git-hook',
        path: repoRoot,
        branch,
        remote: remoteName,
        remoteUrl,
        repoWebUrl,
        commitHash,
        commitMessage,
        fileCount: 0,
        alreadyUpToDate: false,
        error: `全局 Git 钩子拦截：今日上传次数已达上限（${quota.used}/${quota.limit}），已暂存待 ${scheduledDate} 自动上传`,
        hint,
        durationMs: 0,
      });

      console.error('');
      console.error(`[dsh-github-autopush] 已拦截本次 git push（今日上传额度 ${quota.used}/${quota.limit} 已用完）`);
      console.error(`- 仓库：${repoRoot} (${branch})`);
      if (commitHash) console.error(`- 本地提交：${commitHash} ${commitMessage}`);
      console.error(`- 已自动加入待传队列，预计在 ${scheduledDate} 自动补传。`);
      console.error('- 若确实需要今天强制推送，请临时设置环境变量 DSH_GITHUB_AUTOPUSH_BYPASS_HOOK=1 后重试。');
      console.error('');
      process.exitCode = 1;
      return;
    }

    // Reserve the slot, but do not report a successful push before Git has
    // received the remote's response. The engine verifies the tracking ref.
    engine._recordHistory({
      ok: false,
      status: 'verifying',
      commitFullHash,
      authorDate: runGitSafe(repoRoot, ['show', '-s', '--format=%aI', commitFullHash]).slice(0, 10),
      source: 'git-hook',
      path: repoRoot,
      branch,
      remote: remoteName,
      remoteUrl,
      repoWebUrl,
      commitHash,
      commitMessage,
      fileCount: 0,
      alreadyUpToDate: false,
      durationMs: 0,
    });
  } finally {
    release?.();
    engine.dispose();
  }
}

main();
