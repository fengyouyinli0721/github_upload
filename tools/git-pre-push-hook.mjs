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

function extractBranchName(updates, repoRoot) {
  for (const u of updates) {
    if (u.localRef && u.localRef.startsWith('refs/heads/')) {
      return u.localRef.slice('refs/heads/'.length);
    }
    if (u.remoteRef && u.remoteRef.startsWith('refs/heads/')) {
      return u.remoteRef.slice('refs/heads/'.length);
    }
  }
  return runGitSafe(repoRoot, ['symbolic-ref', '--short', 'HEAD']) || 'main';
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

  const branch = extractBranchName(updates, repoRoot);
  const primaryUpdate = updates.find((u) => u.localSha && u.localSha !== ZERO_SHA) || updates[0];
  const commitFullHash = primaryUpdate?.localSha && primaryUpdate.localSha !== ZERO_SHA
    ? primaryUpdate.localSha
    : runGitSafe(repoRoot, ['rev-parse', 'HEAD']);
  const commitHash = commitFullHash ? commitFullHash.slice(0, 7) : '';
  const commitMessage = commitFullHash
    ? runGitSafe(repoRoot, ['log', '-1', '--format=%s', commitFullHash]) || '(git push)'
    : '(git push)';
  const repoWebUrl = remoteUrlToWebUrl(remoteUrl);

  const engine = new GitAutoPushEngine({}, { enableScheduler: false });
  try {
    const quota = engine.getDailyQuotaStatus();
    if (!quota.enabled) {
      process.exit(0);
    }

    if (quota.exhausted) {
      const scheduledDate = quota.nextDate;
      engine._enqueuePendingUpload({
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
        scheduledDate,
      });

      const hint =
        `当前已开启「每天最多上传 ${quota.limit} 次」全局机制，今日额度已用完（${quota.used}/${quota.limit}）。` +
        `本次提交（${commitHash || branch}）已保存在本地并自动加入待传队列，将于 ${scheduledDate}（明天）自动补传。` +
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
      console.error(`- 已自动加入待传队列，将于 ${scheduledDate}（明天）自动补传。`);
      console.error('- 若确实需要今天强制推送，请临时设置环境变量 DSH_GITHUB_AUTOPUSH_BYPASS_HOOK=1 后重试。');
      console.error('');
      process.exit(1);
    }

    // Daily quota available: allow this native git push and count it against today's quota.
    engine._removeQueuedItemExact(repoRoot, branch, remoteName);
    engine._recordHistory({
      ok: true,
      status: 'success',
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
    process.exit(0);
  } finally {
    engine.dispose();
  }
}

main();
