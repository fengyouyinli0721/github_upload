/**
 * @fileoverview Core Git & GitHub automation engine for dsh-github-autopush.
 *
 * Pure ESM, Node.js >= 20, zero external dependencies.
 * Never invokes a shell (`exec`); all Git commands run via `execFile('git', ...)`
 * with `windowsHide: true` and `GIT_TERMINAL_PROMPT=0`.
 * Never writes tokens to `.git/config`, logs, state snapshots, or history.
 */

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RepositoryMemory, githubRepository } from './repository-memory.js';

import { addDaysToDateKey, toLocalDateKey, commitClock, dailyCalendar, tryUploadLock, prepareTip } from './daily.js';
export { addDaysToDateKey, toLocalDateKey } from './daily.js';

import {
  checkLargeFiles,
  ensureGitignore,
  generateCommitMessage,
  maskSecret,
  scanFilesForSecrets,
} from './safety.js';

/**
 * Default engine configuration aligned with `cordis.patch.yml`.
 */
export const DEFAULT_CONFIG = Object.freeze({
  defaultBranch: 'main',
  defaultRemote: 'origin',
  defaultVisibility: 'private',
  autoInit: true,
  autoGitignore: true,
  secretScan: true,
  blockOnSecret: true,
  maxFileBytes: 52428800, // 50 MiB
  autoPullRebase: false,
  autoPushOnUpdate: true,
  dailyUploadLimitEnabled: true,
  maxDailyUploads: 1,
  dailyQueueAutoFlush: true,
  dailySnapshotPath: '',
  commitPrefix: '',
  timeoutMs: 120000,
  tokenEnv: 'GITHUB_TOKEN',
  githubApiBase: 'https://api.github.com',
  roots: [],
  token: '',
});

const MAX_HISTORY_ENTRIES = 100;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_DRYRUN_SCAN_FILES = 2000;
const DAILY_FLUSH_CHECK_MS = 60 * 1000;

const PUBLIC_PREF_KEYS = Object.freeze([
  'defaultBranch',
  'defaultRemote',
  'defaultVisibility',
  'autoInit',
  'autoGitignore',
  'secretScan',
  'blockOnSecret',
  'autoPullRebase',
  'autoPushOnUpdate',
  'dailyUploadLimitEnabled',
  'maxDailyUploads',
  'dailyQueueAutoFlush',
  'dailySnapshotPath',
  'maxFileBytes',
  'commitPrefix',
]);

const DRYRUN_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  '.tmp',
]);

/**
 * Convert a Git remote URL (SSH or HTTPS) to a clean browser-friendly web URL.
 * Strips embedded credentials and trailing `.git`.
 * Returns `''` for local paths or non-convertible URLs.
 *
 * @param {string} url
 * @returns {string}
 */
export function remoteUrlToWebUrl(url) {
  if (typeof url !== 'string') {
    return '';
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return '';
  }

  // SCP-like SSH syntax: git@github.com:owner/repo.git
  const scpMatch = trimmed.match(/^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^\s/].*)$/);
  if (scpMatch && !/^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.includes('://')) {
    const host = scpMatch[1];
    const repoPath = scpMatch[2].replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
    if (host && repoPath) {
      return `https://${host}/${repoPath}`;
    }
    return '';
  }

  // Standard URL syntax: ssh://, https://, http://, git://
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname;
      if (!host) {
        return '';
      }
      const repoPath = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
      if (!repoPath) {
        return '';
      }
      const scheme = parsed.protocol === 'http:' ? 'http:' : 'https:';
      const portPart =
        parsed.port &&
        parsed.protocol !== 'ssh:' &&
        !(scheme === 'https:' && parsed.port === '443') &&
        !(scheme === 'http:' && parsed.port === '80')
          ? `:${parsed.port}`
          : '';
      return `${scheme}//${host}${portPart}/${repoPath}`;
    } catch {
      return '';
    }
  }

  return '';
}

/**
 * Strip any accidental token, basic/bearer Authorization header, or embedded
 * credentials from text output before logging, emitting, or returning.
 *
 * @param {unknown} text
 * @param {string} [token='']
 * @returns {string}
 */
export function sanitizeText(text, token = '') {
  if (text == null) {
    return '';
  }
  let out = String(text);
  if (!out) {
    return '';
  }

  if (typeof token === 'string' && token.length > 0) {
    out = out.split(token).join('[REDACTED]');
    const basicB64 = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    if (basicB64) {
      out = out.split(basicB64).join('[REDACTED]');
    }
  }

  // Strip Authorization headers
  out = out.replace(/AUTHORIZATION\s*:\s*basic\s+[A-Za-z0-9+/=]+/gi, 'AUTHORIZATION: basic [REDACTED]');
  out = out.replace(/AUTHORIZATION\s*:\s*bearer\s+\S+/gi, 'AUTHORIZATION: bearer [REDACTED]');

  // Strip git extraheader flags if echoed
  out = out.replace(/http\.[^=\s]*\.extraheader=[^\r\n'"]+/gi, 'http.extraheader=[REDACTED]');

  // Strip credentials embedded in URLs (e.g. https://user:token@github.com/...)
  out = out.replace(/(https?:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@');

  // Strip raw GitHub token patterns
  out = out.replace(/\b(?:gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_TOKEN]');

  return out;
}

/**
 * Check whether a remote URL targets `https://github.com/...`.
 *
 * @param {string} url
 * @returns {boolean}
 */
function isGitHubHttpsUrl(url) {
  if (typeof url !== 'string') {
    return false;
  }
  return /^https:\/\/(?:[^@/\s]+@)?github\.com\//i.test(url.trim());
}

/**
 * Validate a Git branch name conservatively.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isValidBranchName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (trimmed.startsWith('-') || trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.endsWith('.')) {
    return false;
  }
  if (/[\s~^:?*[\]\\\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (trimmed.includes('..') || trimmed.includes('@{') || trimmed.includes('//') || trimmed.endsWith('.lock')) {
    return false;
  }
  return true;
}

/**
 * Validate a Git remote name.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isValidRemoteName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed);
}

/**
 * Normalize a path for lock-key comparison (case-insensitive on Windows).
 *
 * @param {string} p
 * @returns {string}
 */
function toLockKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Unquote a Git C-quoted path if wrapped in double quotes.
 *
 * @param {string} raw
 * @returns {string}
 */
function unquoteGitPath(raw) {
  if (typeof raw !== 'string') return '';
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1);
    return inner.replace(/\\(["\\tnr])/g, (_m, ch) => {
      if (ch === 't') return '\t';
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      return ch;
    });
  }
  return raw;
}

/**
 * Parse `git -c core.quotepath=false status --porcelain=v1 -uall` output.
 * Never trims the leading whitespace of the whole string because index status
 * on line 1 may legitimately be a space (`' M file.js'`).
 *
 * @param {string} stdout
 */
function parsePorcelainStatus(stdout) {
  const files = [];
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const conflicted = [];
  const deleted = new Set();

  if (typeof stdout === 'string' && stdout.length > 0) {
    const lines = stdout.split(/\n/);
    for (const rawLine of lines) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length < 4) {
        continue;
      }
      const x = line[0];
      const y = line[1];
      const rest = line.slice(3);
      if (!rest) {
        continue;
      }

      let filePath = rest;
      let fromPath = '';
      if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && rest.includes(' -> ')) {
        const parts = rest.split(' -> ');
        fromPath = unquoteGitPath(parts[0]);
        filePath = unquoteGitPath(parts.slice(1).join(' -> '));
      } else {
        filePath = unquoteGitPath(rest);
      }

      filePath = filePath.replace(/\\/g, '/');

      const isUntracked = x === '?' && y === '?';
      const isIgnored = x === '!' && y === '!';
      if (isIgnored) {
        continue;
      }
      const isConflicted =
        x === 'U' ||
        y === 'U' ||
        (x === 'A' && y === 'A') ||
        (x === 'D' && y === 'D');
      const isStaged = x !== ' ' && x !== '?';
      const isUnstaged = y !== ' ' && y !== '?';
      const statusCode = isUntracked ? '??' : `${x}${y}`.trim() || 'M';

      const entry = {
        path: filePath,
        ...(fromPath ? { from: fromPath.replace(/\\/g, '/') } : {}),
        indexStatus: x,
        worktreeStatus: y,
        status: statusCode,
        staged: isStaged,
        unstaged: isUnstaged,
        untracked: isUntracked,
        conflicted: isConflicted,
      };
      files.push(entry);

      if (isStaged) {
        staged.push({ path: filePath, status: x });
      }
      if (isUnstaged) {
        unstaged.push({ path: filePath, status: y });
      }
      if (isUntracked) {
        untracked.push(filePath);
      }
      if (isConflicted) {
        conflicted.push(filePath);
      }
      if (x === 'D' || y === 'D') {
        deleted.add(filePath);
      }
    }
  }

  const counts = {
    total: files.length,
    staged: staged.length,
    unstaged: unstaged.length,
    untracked: untracked.length,
    conflicted: conflicted.length,
  };

  return {
    files,
    staged,
    unstaged,
    untracked,
    conflicted,
    deleted,
    counts,
    isClean: files.length === 0,
    statusSummary: {
      staged,
      unstaged,
      untracked,
      files: files.map((f) => ({ path: f.path, status: f.status })),
    },
  };
}

/**
 * Parse `git remote -v` output into structured remote entries.
 *
 * @param {string} stdout
 * @param {string} [token='']
 */
function parseRemotes(stdout, token = '') {
  const map = new Map();
  if (typeof stdout === 'string' && stdout.trim()) {
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)$/);
      if (!match) continue;
      const [, name, rawUrl, kind] = match;
      const cleanUrl = sanitizeText(rawUrl.trim(), token);
      if (!map.has(name)) {
        map.set(name, {
          name,
          fetchUrl: '',
          pushUrl: '',
          webUrl: '',
        });
      }
      const item = map.get(name);
      if (kind === 'fetch') {
        item.fetchUrl = cleanUrl;
      } else {
        item.pushUrl = cleanUrl;
      }
      if (!item.webUrl) {
        item.webUrl = remoteUrlToWebUrl(rawUrl.trim());
      }
    }
  }
  return Array.from(map.values());
}

/**
 * Recursively collect candidate relative file paths for an uninitialized directory
 * during `dryRun` so safety scanning and commit message preview work accurately.
 *
 * @param {string} rootDir
 * @param {number} [maxFiles=MAX_DRYRUN_SCAN_FILES]
 * @returns {Promise<string[]>}
 */
async function listFilesForDryRun(rootDir, maxFiles = MAX_DRYRUN_SCAN_FILES) {
  const results = [];

  async function walk(currentDir, relPrefix) {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (DRYRUN_SKIP_DIRS.has(name)) continue;
        await walk(path.join(currentDir, name), relPrefix ? `${relPrefix}/${name}` : name);
      } else if (entry.isFile()) {
        results.push(relPrefix ? `${relPrefix}/${name}` : name);
      }
    }
  }

  await walk(rootDir, '');
  return results;
}

/**
 * Explain common Git upload failures in plain Chinese and suggest a safe next step.
 *
 * @param {string} stderr
 * @returns {string}
 */
export function diagnosePushError(stderr) {
  const lower = String(stderr || '').toLowerCase();
  if (
    lower.includes('protected branch') ||
    lower.includes('gh006')
  ) {
    return '这个分支不允许直接上传。请改推到新分支并创建 Pull Request，或请仓库管理员检查分支保护规则。';
  }
  if (lower.includes('secret scanning') || lower.includes('push protection') || (lower.includes('gh013') && lower.includes('secret'))) {
    return 'GitHub 检测到提交里可能有密码或密钥，已拦截上传。请先从代码和提交记录中移除密钥，再重新提交。';
  }
  if (lower.includes('gh013') || lower.includes('repository rule violations')) {
    return 'GitHub 仓库规则阻止了上传。请查看错误详情里的规则名称；如果是分支限制，请换到允许推送的分支或联系仓库管理员。';
  }
  if (
    lower.includes('authentication failed') ||
    lower.includes('could not read username') ||
    lower.includes('invalid username or password') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('permission to') ||
    lower.includes('write access to repository not granted') ||
    lower.includes('access denied') ||
    lower.includes('permission denied (publickey)') ||
    lower.includes('could not read from remote repository')
  ) {
    return 'GitHub 没有接受当前登录凭据，或账号没有写入权限。请检查 DSH 设置里的 Token，或电脑上的 GitHub 登录/SSH 配置。';
  }
  if (lower.includes('non-fast-forward') || lower.includes('fetch first') || lower.includes('updates were rejected')) {
    return 'GitHub 上有本地没有的新提交，所以拒绝覆盖。请先拉取并合并远程改动，再重新上传。';
  }
  if (lower.includes('repository not found') || lower.includes('does not appear to be a git repository')) {
    return '找不到这个远程仓库，或者当前账号无权查看它。请核对仓库地址和登录账号。';
  }
  if (lower.includes('gh001') || lower.includes('large files') || lower.includes('exceeds github')) {
    return 'GitHub 拒收了过大的文件（单个文件超过 100 MB）。请删掉该文件，或改用 Git LFS 后再上传。';
  }
  if (lower.includes('rate limit') || lower.includes('api rate limit exceeded') || lower.includes('returned error: 429')) {
    return 'GitHub 暂时限制了请求次数。请稍等一会儿再上传。';
  }
  if (/returned error: 5\d\d/.test(lower) || lower.includes('bad gateway') || lower.includes('service unavailable')) {
    return 'GitHub 服务暂时没有响应。请稍后重试，代码仍保留在本地。';
  }
  if (
    lower.includes('could not resolve host') ||
    lower.includes('failed to connect') ||
    lower.includes('network is unreachable') ||
    lower.includes('connection refused') ||
    lower.includes('connection timed out') ||
    lower.includes('operation timed out') ||
    lower.includes('timed out')
  ) {
    return '电脑暂时连不上 GitHub。请检查网络、代理或 DNS，然后重试。';
  }
  if (lower.includes('ssl certificate') || lower.includes('certificate verify failed') || lower.includes('schannel')) {
    return '电脑无法验证 GitHub 的安全证书。请检查系统时间、网络代理或公司网络证书设置。';
  }
  if (
    lower.includes('remote end hung up unexpectedly') ||
    lower.includes('connection reset') ||
    lower.includes('curl 56') ||
    lower.includes('rpc failed') ||
    lower.includes('http/2 stream') ||
    lower.includes('unexpected disconnect')
  ) {
    return '上传过程中网络连接中断了。请检查网络后重试；如果提交包含大文件，可以分批上传或使用 Git LFS。';
  }
  if (lower.includes('src refspec') || lower.includes('does not match any')) {
    return '本地没有要上传的分支或提交。请确认当前分支有提交，并检查目标分支名称。';
  }
  if (lower.includes('rejected')) {
    return 'GitHub 拒绝了这次上传。请查看下面的 Git 错误详情，确认分支权限、仓库规则或远程更新后再试。';
  }
  return 'Git 没能完成上传。请检查远程仓库地址、账号权限和网络；下方错误详情可帮助定位具体问题。';
}

/**
 * Sanitize a repository name candidate derived from a directory name.
 *
 * @param {string} rawName
 * @returns {string}
 */
function sanitizeRepoName(rawName) {
  if (typeof rawName !== 'string') return '';
  return rawName
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

/**
 * Core Git/GitHub auto-push engine with live step progress events,
 * safety scanning, preference persistence, and sanitized push history.
 */
export class GitAutoPushEngine extends EventEmitter {
  /**
   * @param {Partial<typeof DEFAULT_CONFIG> & { stateDir?: string }} [config={}]
   * @param {{ stateDir?: string, logger?: { info?: Function, warn?: Function, error?: Function } }} [opts={}]
   */
  constructor(config = {}, opts = {}) {
    super();

    this.config = {
      ...DEFAULT_CONFIG,
      ...(config && typeof config === 'object' ? config : {}),
    };

    this.logger = opts.logger || null;
    this.stateDir =
      opts.stateDir ||
      config?.stateDir ||
      path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'github-autopush');

    this._prefsFile = path.join(this.stateDir, 'prefs.json');
    this._historyFile = path.join(this.stateDir, 'history.jsonl');
    this._queueFile = path.join(this.stateDir, 'pending-queue.json');
    this._now = typeof opts.now === 'function' ? opts.now : () => new Date();

    /** @type {Record<string, any>} */
    this._prefs = this._extractPublicPrefs(this.config);
    /** @type {string} */
    this._savedToken = '';
    /** @type {Array<Record<string, any>>} */
    this._history = [];
    /** @type {Array<Record<string, any>>} */
    this._pendingQueue = [];
    /** @type {Set<string>} */
    this._activePaths = new Set();
    /** @type {Record<string, any> | null} */
    this._activeJob = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    this._dailyFlushTimer = null;
    this._legacyDates = new Map();

    this._ensureStateDir();
    this._loadPrefsFromDisk();
    this._loadHistoryFromDisk();
    this._repositoryMemory = new RepositoryMemory(this.stateDir, text => sanitizeText(text, this._resolveToken().token));
    this._syncRepositoryMemory(this._history);
    this._loadQueueFromDisk();
    this._onHistoryFileChange = () => {
      this._loadHistoryFromDisk();
      this._syncRepositoryMemory(this._history);
      this.emit('history', { items: this.getHistory(MAX_HISTORY_ENTRIES) });
      this.emit('state', this.getState());
    };
    this._onQueueFileChange = () => {
      this._loadQueueFromDisk();
      this.emit('queue', { items: this.getPendingQueue() });
      this.emit('state', this.getState());
    };
    this._onRepositoryFileChange = () => this.emit('state', this.getState());
    fs.watchFile(this._repositoryMemory.file, { interval: 1000, persistent: false }, this._onRepositoryFileChange);
    fs.watchFile(this._historyFile, { interval: 1000, persistent: false }, this._onHistoryFileChange);
    fs.watchFile(this._queueFile, { interval: 1000, persistent: false }, this._onQueueFileChange);

    if (opts.enableScheduler !== false) {
      this._startDailyQueueScheduler();
    }
  }

  /**
   * Release listeners and internal references when the plugin unloads.
   */
  dispose() {
    fs.unwatchFile(this._repositoryMemory.file, this._onRepositoryFileChange);
    clearTimeout(this._startupTimer);
    if (this._dailyFlushTimer) {
      clearInterval(this._dailyFlushTimer);
      this._dailyFlushTimer = null;
    }
    fs.unwatchFile(this._historyFile, this._onHistoryFileChange);
    fs.unwatchFile(this._queueFile, this._onQueueFileChange);
    this._activePaths.clear();
    this._activeJob = null;
    this.removeAllListeners();
  }

  /**
   * Extract the safe subset of user preferences from a config object.
   *
   * @param {Record<string, any>} src
   */
  _extractPublicPrefs(src) {
    return {
      defaultBranch: isValidBranchName(src.defaultBranch) ? src.defaultBranch.trim() : DEFAULT_CONFIG.defaultBranch,
      defaultRemote: isValidRemoteName(src.defaultRemote) ? src.defaultRemote.trim() : DEFAULT_CONFIG.defaultRemote,
      defaultVisibility: src.defaultVisibility === 'public' ? 'public' : 'private',
      autoInit: typeof src.autoInit === 'boolean' ? src.autoInit : DEFAULT_CONFIG.autoInit,
      autoGitignore: typeof src.autoGitignore === 'boolean' ? src.autoGitignore : DEFAULT_CONFIG.autoGitignore,
      secretScan: typeof src.secretScan === 'boolean' ? src.secretScan : DEFAULT_CONFIG.secretScan,
      blockOnSecret: typeof src.blockOnSecret === 'boolean' ? src.blockOnSecret : DEFAULT_CONFIG.blockOnSecret,
      autoPullRebase: typeof src.autoPullRebase === 'boolean' ? src.autoPullRebase : DEFAULT_CONFIG.autoPullRebase,
      autoPushOnUpdate: typeof src.autoPushOnUpdate === 'boolean' ? src.autoPushOnUpdate : DEFAULT_CONFIG.autoPushOnUpdate,
      dailyUploadLimitEnabled:
        typeof src.dailyUploadLimitEnabled === 'boolean'
          ? src.dailyUploadLimitEnabled
          : DEFAULT_CONFIG.dailyUploadLimitEnabled,
      maxDailyUploads:
        typeof src.maxDailyUploads === 'number' && Number.isFinite(src.maxDailyUploads) && src.maxDailyUploads >= 1
          ? Math.min(100, Math.floor(src.maxDailyUploads))
          : DEFAULT_CONFIG.maxDailyUploads,
      dailySnapshotPath: typeof src.dailySnapshotPath === 'string' ? src.dailySnapshotPath.trim() : '',
      dailyQueueAutoFlush:
        typeof src.dailyQueueAutoFlush === 'boolean'
          ? src.dailyQueueAutoFlush
          : DEFAULT_CONFIG.dailyQueueAutoFlush,
      maxFileBytes:
        typeof src.maxFileBytes === 'number' && Number.isFinite(src.maxFileBytes) && src.maxFileBytes >= 1024
          ? Math.floor(src.maxFileBytes)
          : DEFAULT_CONFIG.maxFileBytes,
      commitPrefix:
        typeof src.commitPrefix === 'string'
          ? src.commitPrefix.replace(/[\r\n]+/g, ' ').slice(0, 100)
          : DEFAULT_CONFIG.commitPrefix,
    };
  }

  _ensureStateDir() {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
    } catch {
      // Ignore if stateDir cannot be created in a restricted sandbox; ops degrade gracefully.
    }
  }

  _loadPrefsFromDisk() {
    try {
      if (!fs.existsSync(this._prefsFile)) {
        return;
      }
      const raw = fs.readFileSync(this._prefsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') {
        return;
      }
      const merged = { ...this._prefs };
      for (const key of PUBLIC_PREF_KEYS) {
        if (key in parsed) {
          merged[key] = parsed[key];
        }
      }
      this._prefs = this._extractPublicPrefs(merged);
      this._savedToken = typeof parsed.savedToken === 'string' ? parsed.savedToken.trim() : '';
    } catch {
      // Ignore corrupt prefs file and fall back to defaults.
    }
  }

  _savePrefsToDisk() {
    try {
      this._ensureStateDir();
      const payload = {
        ...this._prefs,
        ...(this._savedToken ? { savedToken: this._savedToken } : {}),
      };
      const tmpPath = `${this._prefsFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, this._prefsFile);
    } catch {
      try {
        const payload = {
          ...this._prefs,
          ...(this._savedToken ? { savedToken: this._savedToken } : {}),
        };
        fs.writeFileSync(this._prefsFile, JSON.stringify(payload, null, 2) + '\n', {
          encoding: 'utf8',
          mode: 0o600,
        });
      } catch {
        // Ignore persistence write error.
      }
    }
  }

  _loadHistoryFromDisk() {
    try {
      if (!fs.existsSync(this._historyFile)) {
        return;
      }
      const raw = fs.readFileSync(this._historyFile, 'utf8');
      const entries = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const item = JSON.parse(trimmed);
          if (item && typeof item === 'object') {
            entries.push(item);
          }
        } catch {
          // Skip malformed line.
        }
      }
      this._history = entries.reverse();
    } catch {
      this._history = [];
    }
  }

  _persistHistoryToDisk(entry) {
    const lockFile = `${this._historyFile}.lock`;
    let lockFd = null;
    const deadline = Date.now() + 3000;
    const waitCell = new Int32Array(new SharedArrayBuffer(4));
    try {
      this._ensureStateDir();
      while (lockFd === null) {
        try {
          lockFd = fs.openSync(lockFile, 'wx', 0o600);
        } catch (err) {
          if (err?.code !== 'EEXIST') return false;
          try {
            if (Date.now() - fs.statSync(lockFile).mtimeMs > 30_000) fs.unlinkSync(lockFile);
          } catch {
            // Another writer may have just released the lock.
          }
          if (Date.now() >= deadline) return false;
          Atomics.wait(waitCell, 0, 0, 20);
        }
      }

      const entries = [];
      try {
        const raw = fs.readFileSync(this._historyFile, 'utf8');
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const item = JSON.parse(line);
            if (item && typeof item === 'object') entries.push(item);
          } catch {
            // Skip malformed lines and keep the remaining history intact.
          }
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      const pending = entries.findIndex(x => x.id === entry.id && x.status === 'verifying');
      if (pending >= 0) entries[pending] = entry;
      else if (!entries.some(x => x.id === entry.id)) entries.push(entry);
      // A busy queue or repeated network errors must not evict today's quota
      // or yesterday's successful check-in from the rolling activity log.
      const cutoff = addDaysToDateKey(this._getTodayKey(), -13);
      const kept = entries.filter((x, i) => i >= entries.length - MAX_HISTORY_ENTRIES ||
        (['success', 'verifying'].includes(x.status) && toLocalDateKey(x.timestamp) >= cutoff));
      const content = kept.map((item) => JSON.stringify(item)).join('\n') + (kept.length ? '\n' : '');
      const tmpPath = `${this._historyFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.renameSync(tmpPath, this._historyFile);
      } catch {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        return false;
      }
      return true;
    } catch {
      return false;
    } finally {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch { /* ignore */ }
        try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
      }
    }
  }

  _getCurrentDate() {
    const raw = this._now();
    const d = raw instanceof Date ? raw : new Date(raw);
    return Number.isNaN(d.getTime()) ? new Date() : d;
  }

  _getTodayKey() {
    return toLocalDateKey(this._getCurrentDate());
  }

  _loadQueueFromDisk() {
    try {
      if (!fs.existsSync(this._queueFile)) {
        this._pendingQueue = [];
        return;
      }
      const raw = fs.readFileSync(this._queueFile, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
      this._pendingQueue = list.filter((item) => item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim());
    } catch {
      this._pendingQueue = [];
    }
  }

  _mutateQueueOnDisk(mutator) {
    const lockFile = `${this._queueFile}.lock`;
    let lockFd = null;
    const deadline = Date.now() + 3000;
    const waitCell = new Int32Array(new SharedArrayBuffer(4));
    try {
      this._ensureStateDir();
      while (lockFd === null) {
        try {
          lockFd = fs.openSync(lockFile, 'wx', 0o600);
        } catch (err) {
          if (err?.code !== 'EEXIST') return false;
          try {
            if (Date.now() - fs.statSync(lockFile).mtimeMs > 30_000) fs.unlinkSync(lockFile);
          } catch {
            // Another writer may have just released the lock.
          }
          if (Date.now() >= deadline) return false;
          Atomics.wait(waitCell, 0, 0, 20);
        }
      }

      let current = [];
      try {
        const raw = fs.readFileSync(this._queueFile, 'utf8');
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
        current = list.filter((item) => item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim());
      } catch (err) {
        if (err?.code !== 'ENOENT') current = [...this._pendingQueue];
      }

      const next = mutator(current);
      if (!Array.isArray(next)) return false;

      const payload = { version: 1, updatedAt: this._getCurrentDate().toISOString(), items: next };
      const tmpPath = `${this._queueFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      try {
        fs.renameSync(tmpPath, this._queueFile);
      } catch {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        fs.writeFileSync(this._queueFile, JSON.stringify(payload, null, 2) + '\n', {
          encoding: 'utf8',
          mode: 0o600,
        });
      }
      this._pendingQueue = next;
      return true;
    } catch {
      return false;
    } finally {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch { /* ignore */ }
        try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
      }
    }
  }

  _queueItemKey(repoPath, branch = '', remote = '') {
    return `${toLockKey(repoPath)}::${String(branch || '').trim()}::${String(remote || 'origin').trim()}`;
  }

  /**
   * Compute today's daily upload quota status based on shared history.
   * Counts successful real pushes (excluding dryRun, alreadyUpToDate, queued, failed).
   */
  getDailyQuotaStatus() {
    this._loadHistoryFromDisk();
    this._loadQueueFromDisk();
    const todayKey = this._getTodayKey();
    const enabled = this._prefs.dailyUploadLimitEnabled !== false;
    const limit = Math.max(1, Number(this._prefs.maxDailyUploads) || 1);

    const todayPushes = [];
    let reserved = 0;
    for (const item of this._history) {
      if (item?.status === 'verifying' && toLocalDateKey(item.timestamp) === todayKey) reserved++;
      if (!item || item.ok !== true) continue;
      if (item.dryRun || item.alreadyUpToDate || item.status === 'up-to-date' || item.status === 'queued') continue;
      const itemDate = toLocalDateKey(item.timestamp);
      if (itemDate === todayKey) {
        todayPushes.push(item);
      }
    }

    const used = todayPushes.length;
    const remaining = enabled ? Math.max(0, limit - used - reserved) : Number.POSITIVE_INFINITY;
    const lastPushToday = todayPushes[0] || null;

    return {
      enabled,
      autoFlush: this._prefs.dailyQueueAutoFlush !== false,
      date: todayKey,
      nextDate: addDaysToDateKey(todayKey, 1),
      limit,
      used,
      remaining: Number.isFinite(remaining) ? remaining : null,
      reserved,
      exhausted: enabled && used + reserved >= limit,
      pendingCount: this._pendingQueue.length,
      lastPushToday: lastPushToday
        ? {
            id: lastPushToday.id || '',
            timestamp: lastPushToday.timestamp || '',
            path: lastPushToday.path || '',
            branch: lastPushToday.branch || '',
            commitHash: lastPushToday.commitHash || '',
            repoWebUrl: lastPushToday.repoWebUrl || '',
            source: lastPushToday.source || '',
          }
        : null,
    };
  }

  /**
   * Return the persistent queue of deferred uploads waiting for the next available day,
   * annotated with dynamic FIFO `plannedUploadDate` based on daily quota.
   */
  getPendingQueue() {
    this._loadQueueFromDisk();
    const quota = this.getDailyQuotaStatus();
    return this._assignPlannedUploadDates(this._pendingQueue, quota);
  }

  /**
   * Compute FIFO planned upload dates (`YYYY-MM-DD`) for queued items according to daily quota.
   *
   * @param {Array<Record<string, any>>} items
   * @param {ReturnType<GitAutoPushEngine['getDailyQuotaStatus']>} quota
   */
  _assignPlannedUploadDates(items, quota) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const todayKey = quota?.date || this._getTodayKey();
    const nextDate = quota?.nextDate || addDaysToDateKey(todayKey, 1);
    const enabled = Boolean(quota?.enabled);
    const limit = Math.max(1, Number(quota?.limit) || 1);
    const usedByDay = new Map();
    usedByDay.set(todayKey, Math.max(0, Number(quota?.used) || 0));

    return items.map((item) => {
      let planned = todayKey;
      if (enabled) {
        const requested =
          typeof item.scheduledDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.scheduledDate)
            ? item.scheduledDate
            : nextDate;
        planned = requested > todayKey ? requested : quota.exhausted ? nextDate : todayKey;
        let guard = 0;
        while ((usedByDay.get(planned) || 0) >= limit && guard < 365) {
          planned = addDaysToDateKey(planned, 1);
          guard += 1;
        }
        usedByDay.set(planned, (usedByDay.get(planned) || 0) + 1);
      }
      return {
        ...item,
        repoName: path.basename(item.path || '') || item.path || '',
        plannedUploadDate: planned,
      };
    });
  }

  /**
   * Inspect unpushed local commits for a queued repository so the UI can show
   * exact commit counts and per-commit details waiting in the queue.
   *
   * @param {Record<string, any>} item
   * @returns {Promise<{ commitCount: number, commits: Array<{ hash: string, shortHash: string, subject: string, date: string }> }>}
   */
  async _inspectQueuedRepoCommits(item) {
    const repoPath = item?.path;
    const branch = item?.branch || this._prefs.defaultBranch || 'main';
    const remote = item?.remote || this._prefs.defaultRemote || 'origin';
    const fallbackCommits = item?.commitHash
      ? [
          {
            hash: item.commitFullHash || item.commitHash,
            shortHash: String(item.commitHash).slice(0, 7),
            subject: item.commitMessage || '(pending local commit)',
            date: item.updatedAt || item.queuedAt || '',
          },
        ]
      : [];

    if (!repoPath || !fs.existsSync(repoPath)) {
      return { commitCount: fallbackCommits.length, commits: fallbackCommits };
    }

    const parseLog = (stdout) => {
      const list = [];
      for (const rawLine of String(stdout || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const [hash = '', shortHash = '', subject = '', date = ''] = line.split('\x1f');
        if (!hash && !shortHash) continue;
        list.push({
          hash: hash.trim(),
          shortHash: (shortHash || hash).trim().slice(0, 7),
          subject: subject.trim(),
          date: date.trim(),
        });
      }
      return list;
    };

    const formatArg = '--format=%H%x1f%h%x1f%s%x1f%aI';
    const tip = /^[a-f0-9]{40,64}$/i.test(item.commitFullHash) ? item.commitFullHash : `refs/heads/${branch}`;
    const trackingRef = `refs/remotes/${remote}/${branch}`;
    const hasTracking = await this.runGit(repoPath, ['show-ref', '--verify', '--quiet', trackingRef], {
      timeoutMs: 6000,
    });

    if (hasTracking.ok) {
      const rangeRes = await this.runGit(
        repoPath,
        ['log', formatArg, '-n', '30', `${trackingRef}..${tip}`],
        { timeoutMs: 8000 },
      );
      if (rangeRes.ok) {
        const commits = parseLog(rangeRes.stdout);
        return { commitCount: commits.length, commits };
      }
    }

    const upstreamRes = await this.runGit(repoPath, ['log', formatArg, '-n', '30', `${branch}@{u}..${tip}`], {
      timeoutMs: 8000,
    });
    if (upstreamRes.ok) {
      const commits = parseLog(upstreamRes.stdout);
      return { commitCount: commits.length, commits };
    }

    const headRes = await this.runGit(repoPath, ['log', formatArg, '-n', '30', tip], { timeoutMs: 8000 });
    if (headRes.ok) {
      const commits = parseLog(headRes.stdout);
      if (commits.length > 0) {
        return { commitCount: commits.length, commits };
      }
    }

    return { commitCount: fallbackCommits.length, commits: fallbackCommits };
  }

  /**
   * Build a complete queue & upload-schedule log for UI / API / AI tools:
   * - Total queued repos and total queued commits across all queued repos
   * - Each queued repo with its unpushed commit list and planned upload date
   * - Unified chronological upload log recording which day each upload is scheduled for or was pushed on
   *
   * @param {{ limit?: number }} [options={}]
   */
  async getQueueLogSummary(options = {}) {
    const rawLimit = Number(options.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 50;

    await this._verifyNativePushes();
    const dailyQuota = this.getDailyQuotaStatus();
    const scheduledQueue = this._assignPlannedUploadDates(this._pendingQueue, dailyQuota);
    const history = this._history.map(item => ({ ...item }));
    // Older releases stored only push time. Resolve the actual author day
    // from a local commit when possible, without modifying saved history.
    for (const item of history) {
      if (item.status !== 'success' || item.authorDate || !item.path || !/^[a-f0-9]{7,64}$/i.test(item.commitHash)) continue;
      if (toLocalDateKey(item.timestamp) < addDaysToDateKey(dailyQuota.date, -13)) continue;
      const key = `${item.path}:${item.commitHash}`;
      if (!this._legacyDates.has(key)) {
        const result = await this.runGit(item.path, ['show', '-s', '--format=%aI', item.commitHash], { timeoutMs: 5000 });
        this._legacyDates.set(key, result.ok ? result.stdout.trim().slice(0, 10) : '');
      }
      item.authorDate = this._legacyDates.get(key);
    }

    const enrichedQueue = await Promise.all(
      scheduledQueue.map(async (item) => {
        const inspected = await this._inspectQueuedRepoCommits(item);
        return {
          ...item,
          commitCount: inspected.commitCount,
          commits: inspected.commits,
        };
      }),
    );

    const queuedCommitCount = enrichedQueue.reduce((sum, item) => sum + (Number(item.commitCount) || 0), 0);
    this._cachedPendingCommitCount = queuedCommitCount;

    const queuedLogs = enrichedQueue.map((item) => ({
      id: `queue:${item.id}`,
      queueId: item.id,
      kind: 'queued',
      status: 'queued',
      dateType: 'planned',
      uploadDate: item.plannedUploadDate || item.scheduledDate || dailyQuota.nextDate,
      queuedDate: item.queuedDate || '',
      timestamp: item.updatedAt || item.queuedAt || '',
      repoName: item.repoName || path.basename(item.path || '') || item.path || '',
      path: item.path,
      branch: item.branch || 'main',
      remote: item.remote || 'origin',
      repoWebUrl: item.repoWebUrl || '',
      commitHash: item.commitHash || '',
      commitMessage: item.commitMessage || '',
      commitCount: item.commitCount,
      commits: item.commits,
      source: item.source || 'manual',
      attempts: Number(item.attempts) || 0,
      lastError: item.lastError || '',
    }));

    const historyLogs = [];
    for (const item of history) {
      if (!item || item.dryRun || item.alreadyUpToDate || item.status === 'up-to-date') continue;
      // Skip redundant queued events when live queue already tracks active pending uploads
      if (item.status === 'verifying' || item.status === 'queued' || item.blockedBy === 'daily_limit' || item.queued === true) continue;
      const kind = item.ok
        ? 'pushed'
        : item.blockedBy === 'secrets' || item.blockedBy === 'large_files'
          ? 'blocked'
          : 'failed';
      historyLogs.push({
        id: `hist:${item.id || item.timestamp}`,
        historyId: item.id || '',
        kind,
        status: item.status || (item.ok ? 'success' : 'failed'),
        dateType: 'actual',
        authorDate: item.authorDate || '',
        snapshotOf: item.snapshotOf || '',
        uploadDate: toLocalDateKey(item.timestamp),
        timestamp: item.timestamp || '',
        repoName: path.basename(item.path || '') || item.path || '',
        path: item.path || '',
        branch: item.branch || 'main',
        remote: item.remote || 'origin',
        repoWebUrl: item.repoWebUrl || '',
        commitHash: item.commitHash || '',
        commitMessage: item.commitMessage || '',
        commitCount: item.commitHash ? 1 : 0,
        commits: [],
        source: item.source || 'manual',
        error: item.error || '',
        hint: item.hint || '',
      });
      if (historyLogs.length >= limit) break;
    }

    return {
      ok: true,
      generatedAt: this._getCurrentDate().toISOString(),
      dailyQuota,
      summary: {
        queuedRepoCount: enrichedQueue.length,
        queuedCommitCount,
        todayDate: dailyQuota.date,
        todayUsed: dailyQuota.used,
        todayLimit: dailyQuota.limit,
        todayRemaining: dailyQuota.remaining,
        nextUploadDate: enrichedQueue[0]?.plannedUploadDate || dailyQuota.nextDate,
        pushedCount: historyLogs.filter((x) => x.kind === 'pushed').length,
      },
      dailyCalendar: dailyCalendar(history, dailyQuota.date),
      queuedItems: enrichedQueue,
      uploadLog: [...queuedLogs, ...historyLogs],
    };
  }

  /**
   * Add or update a deferred upload item in `pending-queue.json`.
   *
   * @param {Record<string, any>} entry
   * @param {string} [token='']
   */
  _enqueuePendingUpload(entry, token = '') {
    const nowIso = this._getCurrentDate().toISOString();
    const todayKey = this._getTodayKey();
    const itemKey = this._queueItemKey(entry.path, entry.branch, entry.remote);
    let savedItem = null;

    const saved = this._mutateQueueOnDisk((items) => {
      const existingIdx = items.findIndex(
        (it) => this._queueItemKey(it.path, it.branch, it.remote) === itemKey,
      );
      const existing = existingIdx >= 0 ? items[existingIdx] : null;
      const nextItem = {
        id: existing?.id || entry.id || crypto.randomUUID(),
        key: itemKey,
        path: path.resolve(entry.path),
        branch: String(entry.branch || this._prefs.defaultBranch || 'main'),
        remote: String(entry.remote || this._prefs.defaultRemote || 'origin'),
        remoteUrl: sanitizeText(entry.remoteUrl || '', token),
        repositoryDescription: sanitizeText(entry.repositoryDescription || '', token),
        repoWebUrl: String(entry.repoWebUrl || ''),
        commitHash: String(entry.commitHash || ''),
        commitFullHash: String(entry.commitFullHash || ''),
        commitMessage: sanitizeText(entry.commitMessage || '', token),
        source: String(entry.source || 'manual'),
        pullBeforePush: Boolean(entry.pullBeforePush),
        force: Boolean(entry.force),
        queuedAt: existing?.queuedAt || nowIso,
        updatedAt: nowIso,
        queuedDate: existing?.queuedDate || todayKey,
        scheduledDate:
          typeof entry.scheduledDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.scheduledDate)
            ? entry.scheduledDate
            : addDaysToDateKey(todayKey, 1),
        attempts: Number.isFinite(existing?.attempts) ? existing.attempts : 0,
        lastError: sanitizeText(entry.lastError || '', token),
      };
      savedItem = nextItem;
      if (existingIdx >= 0) {
        const copy = [...items];
        copy[existingIdx] = nextItem;
        return copy;
      }
      return [...items, nextItem];
    });

    if (!saved) throw new Error('无法保存待传队列，提交仍在本地，请检查数据目录并重试。');
    const planned = this.getPendingQueue();
    this.emit('queue', { items: planned });
    this.emit('state', this.getState());
    return planned.find(item => item.id === savedItem.id) || savedItem;
  }

  /**
   * Remove a queued upload by id or repo path+branch+remote.
   *
   * @param {string} idOrKey
   */
  removePendingUpload(idOrKey) {
    if (!idOrKey || typeof idOrKey !== 'string') {
      return { ok: false, removed: false, items: this.getPendingQueue() };
    }
    const target = idOrKey.trim();
    let removed = false;
    this._mutateQueueOnDisk((items) => {
      const next = items.filter((it) => {
        const match = it.id === target || it.key === target || toLockKey(it.path) === toLockKey(target);
        if (match) removed = true;
        return !match;
      });
      return next;
    });
    const current = this.getPendingQueue();
    this.emit('queue', { items: current });
    this.emit('state', this.getState());
    return { ok: true, removed, items: current };
  }

  _removeQueuedItemExact(repoPath, branch, remote, expectedHash = '') {
    const key = this._queueItemKey(repoPath, branch, remote);
    let changed = false;
    this._mutateQueueOnDisk((items) => {
      const next = items.filter((it) => {
        const hit = (!expectedHash || it.commitFullHash === expectedHash) &&
          (it.key === key || this._queueItemKey(it.path, it.branch, it.remote) === key);
        if (hit) changed = true;
        return !hit;
      });
      return next;
    });
    if (changed) {
      this.emit('queue', { items: this.getPendingQueue() });
    }
    return changed;
  }

  _startDailyQueueScheduler() {
    if (this._dailyFlushTimer) return;
    let lastDay = this._getTodayKey();
    const tick = () => {
      if (lastDay !== this._getTodayKey()) {
        lastDay = this._getTodayKey();
        this.emit('state', this.getState());
      }
      this.runDailyCheck().catch(err => this.logger?.warn?.(sanitizeText(err.message)));
    };
    this._startupTimer = setTimeout(tick, 5000);
    this._startupTimer.unref?.();
    this._dailyFlushTimer = setInterval(tick, DAILY_FLUSH_CHECK_MS);
    this._dailyFlushTimer.unref?.();
  }

  // pre-push runs *before* the server can reject a push. Only a matching
  // remote-tracking ref (updated by Git on success) converts a reservation
  // to a success. A failed attempt must not consume the day's only slot.
  async _verifyNativePushes() {
    this._loadHistoryFromDisk();
    for (const item of this._history.filter(x => x.status === 'verifying')) {
      if (!isValidRemoteName(item.remote) || !isValidBranchName(item.branch)) continue;
      const ref = `refs/remotes/${item.remote}/${item.branch}`;
      const tracked = await this.runGit(item.path, ['rev-parse', '--verify', ref]);
      const ok = tracked.ok && tracked.stdout.trim() === item.commitFullHash;
      if (!ok && this._getCurrentDate() - Date.parse(item.timestamp) < 5 * 60000) continue;
      this._recordHistory({ ...item, ok, status: ok ? 'success' : 'failed',
        error: ok ? '' : '未确认原生 git push 成功，请检查远程分支及 Git 输出。' });
      if (ok) this._removeQueuedItemExact(item.path, item.branch, item.remote, item.commitFullHash);
    }
  }

  // Give real work priority. The opt-in fallback only runs late in the day,
  // never on an ordinary manual flush or when scheduling is disabled.
  async runDailyCheck() {
    this._loadPrefsFromDisk();
    await this._verifyNativePushes();
    if (!this._prefs.dailyQueueAutoFlush || this.getDailyQuotaStatus().exhausted) {
      return { ok: true, processed: [], skipped: true };
    }
    return this.flushPendingQueue({ source: 'scheduler', automatic: true });
  }

  _checkedGit(dir, url, token) {
    return async (args, options = {}) => {
      const res = await this.runGit(dir, args, { authUrl: url, authToken: token, ...options });
      if (!res.ok) throw new Error(res.stderr || `git ${args[0]} 失败`);
      return res.stdout.trim();
    };
  }

  // Only advance the branch after a successful push, and only if it still
  // points at the approved parent. A retry cannot accumulate local snapshots.
  async _pushTip(dir, remote, branch, url, token, tip, force = false) {
    const actual = await this.runGit(dir, ['remote', 'get-url', '--push', '--all', remote]);
    if (!actual.ok || actual.stdout.trim() !== url) throw new Error('远程推送地址已变化，请核对后重试');
    const targetCheck = await this._verifyRepositoryTarget(dir, remote, '', githubRepository(url) ? url : '');
    if (!targetCheck.ok) throw new Error(targetCheck.error);
    const ref = `refs/heads/${branch}`;
    const src = (tip.snapshotOf || tip.pinned) ? tip.hash : ref;
    const args = ['push', '--porcelain', ...(src === ref ? ['-u'] : []),
      ...(force ? ['--force-with-lease'] : []), remote, `${src}:${ref}`];
    const res = await this.runGit(dir, args, {
      authUrl: url, authToken: token, env: { DSH_GITHUB_AUTOPUSH_BYPASS_HOOK: '1' },
    });
    if (!res.ok) throw new Error(res.stderr || '推送失败');
    if (/^=\t/m.test(res.stdout)) throw new Error('远程已是最新，未上传新的提交');
    if (tip.snapshotOf) {
      const moved = await this.runGit(dir, ['update-ref', '-m', tip.message, ref, tip.hash, tip.snapshotOf]);
      if (!moved.ok) return '远程已收到快照，但本地分支已变动，请手动同步。';
    }
    return '';
  }

  // The queue contains immutable, previously approved commits. Do not reuse
  // autoPush here: that would stage unrelated edits and may switch branches.
  async _deliverSaved(item, source, fallback = false) {
    const { token } = this._resolveToken();
    const dir = item.path;
    const remote = item.remote;
    const record = { path: dir, remote, branch: item.branch, source, remoteUrl: item.remoteUrl,
      repositoryDescription: item.repositoryDescription || '',
      repoWebUrl: item.repoWebUrl, commitHash: item.commitHash, commitMessage: item.commitMessage };
    try {
      if (!path.isAbsolute(dir) || !isValidRemoteName(remote) || !isValidBranchName(item.branch)) {
        throw new Error('无效的仓库路径、分支或远程名');
      }
      const git = this._checkedGit(dir, item.remoteUrl, token);
      const root = await git(['rev-parse', '--show-toplevel']);
      if (toLockKey(root) !== toLockKey(dir)) throw new Error('仓库根目录已变化，请检查本地路径');
      const url = await git(['remote', 'get-url', '--push', '--all', remote]);
      if (url !== item.remoteUrl || url.includes('\n')) throw new Error('远程推送地址已变化，请核对后重新加入队列');
      const ref = `refs/heads/${item.branch}`;
      const hash = await git(['rev-parse', '--verify', ref]);
      if (!fallback && hash !== item.commitFullHash) throw new Error('本地分支已变化；请重新检查并提交，避免误传未入队代码');
      const refs = await git(['ls-remote', '--symref', '--', url, 'HEAD', ref], { timeoutMs: 30000 });
      const defaultRef = refs.match(/^ref: (refs\/heads\/\S+)\s+HEAD$/m)?.[1];
      record.defaultBranchMatch = !defaultRef || defaultRef === ref || item.branch === 'gh-pages';
      const remoteHash = refs.split(/\r?\n/).find(line => line.endsWith(`\t${ref}`))?.split('\t')[0];
      if (fallback) {
        if (defaultRef !== ref || remoteHash !== hash) throw new Error('保底仓库的默认分支与远端不一致，未自动推送任何本地改动');
      } else if (remoteHash === hash) {
        return { ok: true, alreadyUpToDate: true, commitHash: hash.slice(0, 7) };
      }
      const tip = await prepareTip(git, hash, this._getCurrentDate(), {
        daily: this._prefs.dailyUploadLimitEnabled, fallback,
      });
      const hint = await this._pushTip(dir, remote, item.branch, url, token, { ...tip, pinned: true });
      this._recordHistory({ ...record, ok: true, status: 'success', hint,
        commitHash: tip.hash.slice(0, 7), commitFullHash: tip.hash, snapshotOf: tip.snapshotOf, authorDate: tip.authorDate,
        commitMessage: tip.message || item.commitMessage }, token);
      return { ok: true, pushed: true, commitHash: tip.hash.slice(0, 7), authorDate: tip.authorDate, hint };
    } catch (err) {
      const error = sanitizeText(err.message, token).slice(0, 800);
      this._recordHistory({ ...record, ok: false, status: 'failed', error }, token);
      return { ok: false, error };
    }
  }

  async flushPendingQueue(options = {}) {
    const bypass = Boolean(options.bypassDailyLimit || options.forceNow);
    const source = options.source || 'scheduler';
    const processed = [];
    const summary = () => {
      const dailyQuota = this.getDailyQuotaStatus();
      const failed = processed.find(x => !x.ok);
      return { ok: !failed, error: failed?.error, processed, remaining: dailyQuota.pendingCount, dailyQuota };
    };
    const release = tryUploadLock(this.stateDir);
    if (!release) return { ...summary(), skipped: true, reason: 'already_flushing' };
    try {
      const today = this._getTodayKey();
      const now = this._getCurrentDate();
      for (const item of this.getPendingQueue()) {
        if (options.itemId && item.id !== options.itemId) continue;
        if (!bypass && this.getDailyQuotaStatus().exhausted) break;
        if (!bypass && this._prefs.dailyUploadLimitEnabled && item.scheduledDate > today) continue;
        if (options.automatic && item.lastError && now - Date.parse(item.updatedAt) < 15 * 60000) continue;
        const result = await this._deliverSaved(item, source);
        processed.push({ id: item.id, path: item.path, branch: item.branch, ...result });
        if (result.ok) {
          this._removeQueuedItemExact(item.path, item.branch, item.remote, item.commitFullHash);
        } else {
          this._mutateQueueOnDisk(items => items.map(it =>
            it.id === item.id && it.commitFullHash === item.commitFullHash
              ? { ...it, attempts: (it.attempts || 0) + 1, lastError: result.error, updatedAt: now.toISOString() }
              : it));
          this.emit('queue', { items: this.getPendingQueue() });
        }
      }
      const quota = this.getDailyQuotaStatus();
      const dir = this._prefs.dailySnapshotPath;
      const lastAttempt = this._history.find(x => x.source === 'daily-snapshot');
      if (options.automatic && dir && quota.enabled && !quota.exhausted && quota.used === 0 && now.getHours() >= 21 &&
          (!lastAttempt || now - Date.parse(lastAttempt.timestamp) >= 15 * 60000)) {
        const remote = this._prefs.defaultRemote;
        const branch = this._prefs.defaultBranch;
        const result = await this.runGit(dir, ['remote', 'get-url', remote]);
        const remoteUrl = result.ok ? result.stdout.trim() : '';
        const snapshot = await this._deliverSaved({ path: dir, remote, branch, remoteUrl,
          repoWebUrl: remoteUrlToWebUrl(remoteUrl) }, 'daily-snapshot', true);
        processed.push({ path: dir, branch, ...snapshot });
      }
      if (processed.length) this.emit('state', this.getState());
      return summary();
    } finally {
      release();
    }
  }

  /**
   * Resolve the active GitHub token without exposing it publicly.
   * Priority: persisted token -> config.token -> process.env[tokenEnv || 'GITHUB_TOKEN'] -> process.env.GH_TOKEN
   *
   * @returns {{ token: string, source: string | null }}
   */
  _resolveToken() {
    if (this._savedToken) {
      return { token: this._savedToken, source: 'persisted' };
    }
    if (typeof this.config.token === 'string' && this.config.token.trim()) {
      return { token: this.config.token.trim(), source: 'config' };
    }
    const envName = (typeof this.config.tokenEnv === 'string' && this.config.tokenEnv.trim()) || 'GITHUB_TOKEN';
    const primaryEnvVal = process.env[envName];
    if (typeof primaryEnvVal === 'string' && primaryEnvVal.trim()) {
      return { token: primaryEnvVal.trim(), source: `env:${envName}` };
    }
    const ghTokenVal = process.env.GH_TOKEN;
    if (typeof ghTokenVal === 'string' && ghTokenVal.trim()) {
      return { token: ghTokenVal.trim(), source: 'env:GH_TOKEN' };
    }
    return { token: '', source: null };
  }

  /**
   * Record a sanitized push history entry (never stores raw tokens).
   *
   * @param {Record<string, any>} entry
   * @param {string} [token='']
   */
  _recordHistory(entry, token = '') {
    const cleanEntry = {
      id: entry.id || crypto.randomUUID(),
      timestamp: entry.timestamp || this._getCurrentDate().toISOString(),
      ok: Boolean(entry.ok),
      status: entry.status || (entry.ok ? 'success' : 'failed'),
      source: typeof entry.source === 'string' && entry.source.trim() ? entry.source.trim() : 'manual',
      path: String(entry.path || ''),
      branch: String(entry.branch || ''),
      remote: String(entry.remote || ''),
      remoteUrl: sanitizeText(entry.remoteUrl || '', token),
      repoWebUrl: String(entry.repoWebUrl || ''),
      commitHash: String(entry.commitHash || ''),
      commitFullHash: entry.commitFullHash || '',
      authorDate: entry.authorDate || '',
      snapshotOf: entry.snapshotOf || '',
      defaultBranchMatch: entry.defaultBranchMatch,
      commitMessage: sanitizeText(entry.commitMessage || '', token),
      repositoryDescription: sanitizeText(entry.repositoryDescription || '', token),
      fileCount: Number.isFinite(entry.fileCount) ? entry.fileCount : 0,
      alreadyUpToDate: Boolean(entry.alreadyUpToDate),
      queued: Boolean(entry.queued),
      scheduledDate: typeof entry.scheduledDate === 'string' ? entry.scheduledDate : '',
      blockedBy: entry.blockedBy || null,
      error: entry.error ? sanitizeText(entry.error, token) : '',
      hint: entry.hint ? sanitizeText(entry.hint, token) : '',
      durationMs: Number.isFinite(entry.durationMs) ? entry.durationMs : 0,
    };

    this._syncRepositoryMemory([cleanEntry]);
    if (this._persistHistoryToDisk(cleanEntry)) {
      this._loadHistoryFromDisk();
    } else {
      this._history.unshift(cleanEntry);
      this._history.length = Math.min(this._history.length, MAX_HISTORY_ENTRIES);
    }
    this.emit('history', { ...cleanEntry });
    this.emit('state', this.getState());
    return cleanEntry;
  }

  /**
   * Return a sanitized snapshot of engine state. Never exposes any raw token.
   */
  getState() {
    this._loadHistoryFromDisk();
    this._loadQueueFromDisk();
    const { token, source } = this._resolveToken();
    let successPushes = 0;
    let failedPushes = 0;
    for (const item of this._history) {
      if (item.ok) {
        successPushes += 1;
      } else {
        failedPushes += 1;
      }
    }
    const dailyQuota = this.getDailyQuotaStatus();
    const pendingQueue = this._assignPlannedUploadDates(this._pendingQueue, dailyQuota);
    const savedRepositories = this.getSavedRepositories();
    const pendingCommitCount =
      pendingQueue.length === 0
        ? 0
        : Number.isFinite(this._cachedPendingCommitCount) && this._cachedPendingCommitCount >= pendingQueue.length
          ? this._cachedPendingCommitCount
          : pendingQueue.length;

    return {
      ok: true,
      prefs: { ...this._prefs },
      hasToken: Boolean(token),
      tokenSource: source,
      tokenMasked: token ? maskSecret(token) : '',
      dailyQuota,
      pendingQueue,
      pendingCount: pendingQueue.length,
      pendingCommitCount,
      activeJob: this._activeJob
        ? {
            ...this._activeJob,
            steps: Array.isArray(this._activeJob.steps)
              ? this._activeJob.steps.map((s) => ({ ...s }))
              : [],
          }
        : null,
      stats: {
        totalPushes: successPushes + failedPushes,
        successPushes,
        failedPushes,
      },
      repositories: savedRepositories.items,
      repositoryMemoryError: savedRepositories.error || this._repositoryMemoryError || '',
      historyCount: this._history.length,
      roots: Array.isArray(this.config.roots) ? [...this.config.roots] : [],
    };
  }

  /**
   * Validate and merge preference updates, persist to `prefs.json`, emit `'state'`.
   *
   * @param {Record<string, any>} [patch={}]
   */
  updatePrefs(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      return this.getState();
    }

    const next = { ...this._prefs };

    if ('defaultBranch' in patch && isValidBranchName(patch.defaultBranch)) {
      next.defaultBranch = patch.defaultBranch.trim();
    }
    if ('defaultRemote' in patch && isValidRemoteName(patch.defaultRemote)) {
      next.defaultRemote = patch.defaultRemote.trim();
    }
    if ('defaultVisibility' in patch && (patch.defaultVisibility === 'private' || patch.defaultVisibility === 'public')) {
      next.defaultVisibility = patch.defaultVisibility;
    }
    for (const boolKey of [
      'autoInit',
      'autoGitignore',
      'secretScan',
      'blockOnSecret',
      'autoPullRebase',
      'autoPushOnUpdate',
      'dailyUploadLimitEnabled',
      'dailyQueueAutoFlush',
    ]) {
      if (typeof patch[boolKey] === 'boolean') {
        next[boolKey] = patch[boolKey];
      }
    }
    if (typeof patch.dailySnapshotPath === 'string') next.dailySnapshotPath = patch.dailySnapshotPath.trim();
    if ('maxDailyUploads' in patch) {
      const n = Number(patch.maxDailyUploads);
      if (Number.isFinite(n) && n >= 1) {
        next.maxDailyUploads = Math.min(100, Math.floor(n));
      }
    }
    if ('maxFileBytes' in patch) {
      const n = Number(patch.maxFileBytes);
      if (Number.isFinite(n) && n >= 1024) {
        next.maxFileBytes = Math.floor(n);
      }
    }
    if (typeof patch.commitPrefix === 'string') {
      next.commitPrefix = patch.commitPrefix.replace(/[\r\n]+/g, ' ').slice(0, 100);
    }

    if (patch.clearToken === true) {
      this._savedToken = '';
    } else if (typeof patch.token === 'string' && patch.token.trim().length > 0) {
      this._savedToken = patch.token.trim();
    }

    this._prefs = next;
    this._savePrefsToDisk();

    const state = this.getState();
    this.emit('state', state);
    return state;
  }

  /** Import confirmed uploads into the independent local catalogue. */
  _syncRepositoryMemory(entries) {
    try {
      this._repositoryMemory.importHistory(entries);
      this._repositoryMemoryError = '';
    } catch (err) {
      this._repositoryMemoryError = sanitizeText(err.message, this._resolveToken().token);
    }
  }

  getSavedRepositories(options = {}) {
    try {
      this._loadHistoryFromDisk();
      this._syncRepositoryMemory(this._history);
      const items = this._repositoryMemory.list(options);
      return { ok: true, count: items.length, items };
    } catch (err) {
      return { ok: false, count: 0, items: [], error: sanitizeText(err.message, this._resolveToken().token) };
    }
  }

  updateSavedRepository(patch = {}) {
    try {
      const repository = this._repositoryMemory.update(patch);
      this._repositoryMemoryError = '';
      this.emit('state', this.getState());
      return { ok: true, repository };
    } catch (err) {
      return { ok: false, error: sanitizeText(err.message, this._resolveToken().token) };
    }
  }

  async _verifyRepositoryTarget(repoPath, remote, proposedUrl = '', expectedRepository = '') {
    const pushUrls = await this.runGit(repoPath, ['remote', 'get-url', '--push', '--all', remote], { timeoutMs: 10000 });
    const urls = pushUrls.ok ? pushUrls.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
    if (urls.length > 1) return { ok: false, blockedBy: 'repository_mismatch',
      error: '同一远程配置了多个推送地址，无法确定本次更新的唯一目标。',
      hint: '请核对 git remote get-url --push --all 的结果，保留正确的推送目标后再重试。' };
    const target = proposedUrl || urls[0] || '';
    let memory;
    try {
      memory = this._repositoryMemory.match(repoPath, target);
      const actual = urls.length ? this._repositoryMemory.match(repoPath, urls[0]) : null;
      if (actual?.status === 'remote-mismatch') memory = actual;
    }
    catch (err) { return { ok: false, blockedBy: 'repository_memory_unavailable', error: err.message }; }
    const expected = expectedRepository && githubRepository(expectedRepository);
    if ((expectedRepository && (!expected || expected.id !== githubRepository(target)?.id)) || memory.status === 'remote-mismatch')
      return { ok: false, blockedBy: 'repository_mismatch', repositoryMemory: memory,
        error: '目标仓库与已保存的目录映射或指定的 GitHub 仓库不一致，已停止以免传错仓库。',
        hint: '请阅读 github_repository_memory 的用途说明并核对路径和远程地址；确需迁移目录时，先由用户明确指定，再更新仓库记忆的本地路径映射。' };
    return { ok: true, repositoryMemory: memory };
  }

  /** Return newest-first push history entries (up to 100). */
  getHistory(limit = 30) {
    this._loadHistoryFromDisk();
    this._syncRepositoryMemory(this._history);
    const n = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(MAX_HISTORY_ENTRIES, Math.floor(Number(limit)))) : 30;
    return this._history.slice(0, n).map((item) => ({ ...item }));
  }

  /**
   * Execute a `git` command directly via `execFile` (never through a shell).
   *
   * @param {string} cwd
   * @param {string[]} args
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   * @param {Record<string, string>} [options.env]
   * @param {string} [options.authUrl] - Target remote URL; if `https://github.com/...` and token is available, injects ephemeral auth header.
   * @param {string} [options.authToken] - Explicit token override for ephemeral auth header.
   * @returns {Promise<{ ok: boolean, code: number, stdout: string, stderr: string, durationMs: number, timedOut: boolean }>}
   */
  runGit(cwd, args, options = {}) {
    const startMs = Date.now();
    const timeout =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : this.config.timeoutMs || DEFAULT_CONFIG.timeoutMs;

    const token = typeof options.authToken === 'string' ? options.authToken : '';
    const finalArgs = [];
    // Some Windows proxies reset HTTP/2 Git streams. Restrict the transport
    // preference to this invocation, without modifying the user's Git config.
    if (isGitHubHttpsUrl(options.authUrl)) finalArgs.push('-c', 'http.version=HTTP/1.1');

    if (token && options.authUrl && isGitHubHttpsUrl(options.authUrl)) {
      const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
      // Ephemeral per-invocation header only; never persisted into .git/config.
      finalArgs.push('-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`);
    }

    finalArgs.push(...args);

    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...(options.env && typeof options.env === 'object' ? options.env : {}),
    };

    const runWithFileStdioFallback = () =>
      new Promise((resolveFallback) => {
        const tag = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const outPath = path.join(os.tmpdir(), `dsh-git-out-${tag}.tmp`);
        const errPath = path.join(os.tmpdir(), `dsh-git-err-${tag}.tmp`);
        let outFd = null;
        let errFd = null;
        let settled = false;
        let timer = null;

        const cleanupFiles = () => {
          if (outFd !== null) {
            try { fs.closeSync(outFd); } catch { /* ignore */ }
            outFd = null;
          }
          if (errFd !== null) {
            try { fs.closeSync(errFd); } catch { /* ignore */ }
            errFd = null;
          }
          try { fs.unlinkSync(outPath); } catch { /* ignore */ }
          try { fs.unlinkSync(errPath); } catch { /* ignore */ }
        };

        const finish = (code, timedOut, extraErr = '') => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (outFd !== null) {
            try { fs.closeSync(outFd); } catch { /* ignore */ }
            outFd = null;
          }
          if (errFd !== null) {
            try { fs.closeSync(errFd); } catch { /* ignore */ }
            errFd = null;
          }
          let rawOut = '';
          let rawErr = '';
          try { rawOut = fs.readFileSync(outPath, 'utf8'); } catch { /* ignore */ }
          try { rawErr = fs.readFileSync(errPath, 'utf8'); } catch { /* ignore */ }
          cleanupFiles();

          const durationMs = Date.now() - startMs;
          const safeStdout = sanitizeText(rawOut, token);
          const safeStderr = sanitizeText(rawErr || extraErr, token);
          const exitCode = typeof code === 'number' ? code : 1;

          resolveFallback({
            ok: !timedOut && exitCode === 0,
            code: timedOut ? 1 : exitCode,
            stdout: safeStdout,
            stderr: timedOut ? `命令超时 (${timeout}ms): ${safeStderr}` : safeStderr,
            durationMs,
            timedOut,
          });
        };

        try {
          outFd = fs.openSync(outPath, 'w');
          errFd = fs.openSync(errPath, 'w');
          const child = spawn('git', finalArgs, {
            cwd,
            env,
            stdio: ['ignore', outFd, errFd],
            windowsHide: true,
          });
          timer = setTimeout(() => {
            try { child.kill(); } catch { /* ignore */ }
            finish(1, true, 'git command timed out');
          }, timeout);
          child.on('error', (spawnErr) => {
            finish(1, false, spawnErr?.message || String(spawnErr));
          });
          child.on('close', (code) => {
            finish(code ?? 1, false);
          });
        } catch (fallbackErr) {
          cleanupFiles();
          resolveFallback({
            ok: false,
            code: 1,
            stdout: '',
            stderr: sanitizeText(fallbackErr?.message || String(fallbackErr), token),
            durationMs: Date.now() - startMs,
            timedOut: false,
          });
        }
      });

    return new Promise((resolveRun) => {
      try {
        execFile(
          'git',
          finalArgs,
          {
            cwd,
            env,
            timeout,
            maxBuffer: MAX_BUFFER_BYTES,
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            if (error && (error.code === 'EPERM' || error.errno === -4048)) {
              // Windows confined sandbox blocks named pipes for piped stdio;
              // transparently retry with file-backed stdio descriptors.
              runWithFileStdioFallback().then(resolveRun);
              return;
            }

            const durationMs = Date.now() - startMs;
            const safeStdout = sanitizeText(stdout ?? '', token);
            const safeStderr = sanitizeText(stderr ?? '', token);

            if (!error) {
              resolveRun({
                ok: true,
                code: 0,
                stdout: safeStdout,
                stderr: safeStderr,
                durationMs,
                timedOut: false,
              });
              return;
            }

            const timedOut = Boolean(error.killed && error.signal);
            const code = typeof error.code === 'number' ? error.code : 1;
            const fallbackErr = safeStderr || sanitizeText(error.message || 'git command failed', token);

            resolveRun({
              ok: false,
              code,
              stdout: safeStdout,
              stderr: timedOut ? `命令超时 (${timeout}ms): ${fallbackErr}` : fallbackErr,
              durationMs,
              timedOut,
            });
          },
        );
      } catch (syncErr) {
        if (syncErr && (syncErr.code === 'EPERM' || syncErr.errno === -4048)) {
          runWithFileStdioFallback().then(resolveRun);
          return;
        }
        resolveRun({
          ok: false,
          code: 1,
          stdout: '',
          stderr: sanitizeText(syncErr?.message || String(syncErr), token),
          durationMs: Date.now() - startMs,
          timedOut: false,
        });
      }
    });
  }

  /**
   * Inspect a local directory's Git repository state, remotes, working tree,
   * ahead/behind counts, last commit, Git identity, and GitHub auth readiness.
   *
   * @param {string} [repoPath]
   */
  async inspectRepo(repoPath) {
    const targetPath = path.resolve(repoPath || process.cwd());
    const { token, source: tokenSource } = this._resolveToken();
    const hasToken = Boolean(token);
    const tokenMasked = token ? maskSecret(token) : '';

    let dirStat = null;
    try {
      dirStat = await stat(targetPath);
    } catch {
      return {
        ok: false,
        exists: false,
        isDirectory: false,
        path: targetPath,
        gitAvailable: false,
        gitVersion: '',
        isRepo: false,
        isGitRepo: false,
        hasToken,
        tokenSource,
        tokenMasked,
        auth: { hasToken, tokenSource, tokenMasked },
        error: `目录不存在：${targetPath}`,
      };
    }

    if (!dirStat.isDirectory()) {
      return {
        ok: false,
        exists: true,
        isDirectory: false,
        path: targetPath,
        gitAvailable: false,
        gitVersion: '',
        isRepo: false,
        isGitRepo: false,
        hasToken,
        tokenSource,
        tokenMasked,
        auth: { hasToken, tokenSource, tokenMasked },
        error: `目标路径不是目录：${targetPath}`,
      };
    }

    const versionRes = await this.runGit(targetPath, ['--version'], { timeoutMs: 15000 });
    const gitAvailable = versionRes.ok;
    const gitVersion = gitAvailable ? versionRes.stdout.trim() : '';

    if (!gitAvailable) {
      return {
        ok: false,
        exists: true,
        isDirectory: true,
        path: targetPath,
        gitAvailable: false,
        gitVersion: '',
        isRepo: false,
        isGitRepo: false,
        hasToken,
        tokenSource,
        tokenMasked,
        auth: { hasToken, tokenSource, tokenMasked },
        error: '系统未安装 Git 或 git 不在 PATH 中',
      };
    }

    const [insideRes, topRes] = await Promise.all([
      this.runGit(targetPath, ['rev-parse', '--is-inside-work-tree'], { timeoutMs: 15000 }),
      this.runGit(targetPath, ['rev-parse', '--show-toplevel'], { timeoutMs: 15000 }),
    ]);

    const isRepo = insideRes.ok && insideRes.stdout.trim() === 'true';
    const repoRoot = isRepo && topRes.ok ? path.resolve(topRes.stdout.trim()) : null;
    const isSubdir = Boolean(isRepo && repoRoot && toLockKey(repoRoot) !== toLockKey(targetPath));

    if (!isRepo) {
      const [userNameRes, userEmailRes] = await Promise.all([
        this.runGit(targetPath, ['config', 'user.name'], { timeoutMs: 10000 }),
        this.runGit(targetPath, ['config', 'user.email'], { timeoutMs: 10000 }),
      ]);
      const userName = userNameRes.ok ? userNameRes.stdout.trim() : '';
      const userEmail = userEmailRes.ok ? userEmailRes.stdout.trim() : '';

      return {
        ok: true,
        exists: true,
        isDirectory: true,
        path: targetPath,
        gitAvailable: true,
        gitVersion,
        isRepo: false,
        isGitRepo: false,
        repoRoot: null,
        isSubdir: false,
        branch: this._prefs.defaultBranch,
        unborn: true,
        detached: false,
        hasCommits: false,
        remotes: [],
        defaultRemote: this._prefs.defaultRemote,
        remoteUrl: '',
        repoWebUrl: '',
        upstream: null,
        ahead: 0,
        behind: 0,
        isClean: true,
        dirty: false,
        files: [],
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
        statusSummary: { staged: [], unstaged: [], untracked: [], files: [] },
        lastCommit: null,
        user: {
          name: userName,
          email: userEmail,
          configured: Boolean(userName && userEmail),
        },
        hasToken,
        tokenSource,
        tokenMasked,
        auth: { hasToken, tokenSource, tokenMasked },
      };
    }

    const workDir = repoRoot || targetPath;

    const [
      symRefRes,
      abbrevRefRes,
      verifyHeadRes,
      remotesRes,
      statusRes,
      upstreamRes,
      userNameRes,
      userEmailRes,
    ] = await Promise.all([
      this.runGit(workDir, ['symbolic-ref', '--short', 'HEAD'], { timeoutMs: 15000 }),
      this.runGit(workDir, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 15000 }),
      this.runGit(workDir, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 15000 }),
      this.runGit(workDir, ['remote', '-v'], { timeoutMs: 15000 }),
      this.runGit(workDir, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], { timeoutMs: 30000 }),
      this.runGit(workDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { timeoutMs: 15000 }),
      this.runGit(workDir, ['config', 'user.name'], { timeoutMs: 10000 }),
      this.runGit(workDir, ['config', 'user.email'], { timeoutMs: 10000 }),
    ]);

    const hasCommits = verifyHeadRes.ok;
    const unborn = !hasCommits;
    const branch = symRefRes.ok
      ? symRefRes.stdout.trim()
      : abbrevRefRes.ok
        ? abbrevRefRes.stdout.trim()
        : this._prefs.defaultBranch;
    const detached = !symRefRes.ok && hasCommits;

    const remotes = parseRemotes(remotesRes.ok ? remotesRes.stdout : '', token);
    const preferredRemote =
      remotes.find((r) => r.name === this._prefs.defaultRemote) ||
      remotes.find((r) => r.name === 'origin') ||
      remotes[0] ||
      null;

    const parsedStatus = parsePorcelainStatus(statusRes.ok ? statusRes.stdout : '');

    let upstream = null;
    let ahead = 0;
    let behind = 0;
    if (upstreamRes.ok && upstreamRes.stdout.trim()) {
      upstream = upstreamRes.stdout.trim();
      const abRes = await this.runGit(workDir, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], {
        timeoutMs: 15000,
      });
      if (abRes.ok) {
        const parts = abRes.stdout.trim().split(/\s+/);
        if (parts.length >= 2) {
          behind = Number.parseInt(parts[0], 10) || 0;
          ahead = Number.parseInt(parts[1], 10) || 0;
        }
      }
    }

    let lastCommit = null;
    if (hasCommits) {
      const logRes = await this.runGit(workDir, ['log', '-1', '--format=%H%n%h%n%s%n%ci%n%an'], {
        timeoutMs: 15000,
      });
      if (logRes.ok && logRes.stdout.trim()) {
        const lines = logRes.stdout.split(/\r?\n/);
        lastCommit = {
          hash: (lines[0] || '').trim(),
          shortHash: (lines[1] || '').trim(),
          subject: (lines[2] || '').trim(),
          date: (lines[3] || '').trim(),
          author: (lines[4] || '').trim(),
        };
      }
    }

    const userName = userNameRes.ok ? userNameRes.stdout.trim() : '';
    const userEmail = userEmailRes.ok ? userEmailRes.stdout.trim() : '';

    return {
      ok: true,
      exists: true,
      isDirectory: true,
      path: targetPath,
      gitAvailable: true,
      gitVersion,
      isRepo: true,
      isGitRepo: true,
      repoRoot: workDir,
      isSubdir,
      branch,
      unborn,
      detached,
      hasCommits,
      remotes,
      repositoryMemory: (() => {
        try { return this._repositoryMemory.match(workDir, preferredRemote?.pushUrl || preferredRemote?.fetchUrl || ''); }
        catch (err) { return { status: 'unavailable', warning: err.message }; }
      })(),
      defaultRemote: preferredRemote ? preferredRemote.name : this._prefs.defaultRemote,
      remoteUrl: preferredRemote ? preferredRemote.pushUrl || preferredRemote.fetchUrl : '',
      repoWebUrl: preferredRemote ? preferredRemote.webUrl : '',
      upstream,
      ahead,
      behind,
      isClean: parsedStatus.isClean,
      dirty: !parsedStatus.isClean,
      files: parsedStatus.files,
      staged: parsedStatus.staged,
      unstaged: parsedStatus.unstaged,
      untracked: parsedStatus.untracked,
      conflicted: parsedStatus.conflicted,
      counts: parsedStatus.counts,
      statusSummary: parsedStatus.statusSummary,
      lastCommit,
      user: {
        name: userName,
        email: userEmail,
        configured: Boolean(userName && userEmail),
      },
      hasToken,
      tokenSource,
      tokenMasked,
      auth: { hasToken, tokenSource, tokenMasked },
    };
  }

  /**
   * Create a new repository on GitHub via the REST API (Node 20+ global `fetch`).
   * Optionally binds `origin` (or default remote) when `repoPath` is an existing Git repository.
   *
   * @param {object} [params]
   * @param {string} [params.name]
   * @param {string} [params.description='']
   * @param {boolean} [params.isPrivate]
   * @param {boolean} [params.private]
   * @param {string} [params.owner='']
   * @param {boolean} [params.autoInit=false]
   * @param {string} [params.repoPath='']
   * @param {string} [params.remote='']
   */
  async createGitHubRepo({
    name,
    description = '',
    isPrivate,
    private: privOpt,
    owner = '',
    autoInit = false,
    repoPath = '',
    remote = '',
  } = {}) {
    const { token } = this._resolveToken();
    if (!token) {
      return {
        ok: false,
        error: '未配置 GitHub Token',
        hint: '请设置环境变量 GITHUB_TOKEN（或 GH_TOKEN），或在插件设置面板保存具有 repo 权限的 GitHub Personal Access Token。',
      };
    }

    const repoName =
      (typeof name === 'string' && name.trim()) ||
      (repoPath ? sanitizeRepoName(path.basename(path.resolve(repoPath))) : '');

    if (!repoName) {
      return {
        ok: false,
        error: '仓库名称不能为空',
        hint: '请提供有效的 GitHub 仓库名称（name）。',
      };
    }

    const shouldBePrivate =
      typeof isPrivate === 'boolean'
        ? isPrivate
        : typeof privOpt === 'boolean'
          ? privOpt
          : this._prefs.defaultVisibility !== 'public';

    const apiBase = String(this.config.githubApiBase || DEFAULT_CONFIG.githubApiBase).replace(/\/+$/, '');
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'dsh-github-autopush/1.0.0',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    };

    const requestTimeout = Math.min(this.config.timeoutMs || DEFAULT_CONFIG.timeoutMs, 60000);
    let endpoint = `${apiBase}/user/repos`;

    const cleanOwner = typeof owner === 'string' ? owner.trim() : '';
    if (cleanOwner) {
      try {
        const whoRes = await fetch(`${apiBase}/user`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(requestTimeout),
        });
        if (whoRes.ok) {
          const me = await whoRes.json();
          if (me?.login && me.login.toLowerCase() !== cleanOwner.toLowerCase()) {
            endpoint = `${apiBase}/orgs/${encodeURIComponent(cleanOwner)}/repos`;
          }
        } else {
          endpoint = `${apiBase}/orgs/${encodeURIComponent(cleanOwner)}/repos`;
        }
      } catch {
        endpoint = `${apiBase}/orgs/${encodeURIComponent(cleanOwner)}/repos`;
      }
    }

    let response;
    let payload;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: repoName,
          description: typeof description === 'string' ? description : '',
          private: shouldBePrivate,
          auto_init: Boolean(autoInit),
        }),
        signal: AbortSignal.timeout(requestTimeout),
      });
      const text = await response.text();
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        payload = { message: text };
      }
    } catch (err) {
      return {
        ok: false,
        error: `请求 GitHub API 失败：${sanitizeText(err?.message || err, token)}`,
        hint: '请检查网络连接或 githubApiBase 配置。',
      };
    }

    if (response.status !== 201) {
      const apiMsg = sanitizeText(
        payload?.errors?.[0]?.message || payload?.message || `HTTP ${response.status}`,
        token,
      );
      let hint = '请检查仓库名和 Token 权限后重试。';
      if (response.status === 401) {
        hint = 'GitHub Token 无效或已过期，请更新有效的 Personal Access Token。';
      } else if (response.status === 403) {
        hint = 'GitHub Token 权限不足，请确认勾选了 repo（或组织写）权限。';
      } else if (response.status === 422) {
        hint = '同名仓库可能已存在，或仓库名称包含非法字符。';
      }
      return {
        ok: false,
        status: response.status,
        error: `创建 GitHub 仓库失败：${apiMsg}`,
        hint,
      };
    }

    const cloneUrl = payload.clone_url || '';
    const sshUrl = payload.ssh_url || '';
    const htmlUrl = payload.html_url || remoteUrlToWebUrl(cloneUrl);
    const fullName = payload.full_name || repoName;

    let remoteBound = false;
    let boundRemote = '';

    if (repoPath && cloneUrl) {
      const targetDir = path.resolve(repoPath);
      const targetRemote =
        (typeof remote === 'string' && isValidRemoteName(remote) && remote.trim()) ||
        this._prefs.defaultRemote ||
        'origin';

      const insideRes = await this.runGit(targetDir, ['rev-parse', '--is-inside-work-tree'], { timeoutMs: 10000 });
      if (insideRes.ok && insideRes.stdout.trim() === 'true') {
        const existingRemote = await this.runGit(targetDir, ['remote', 'get-url', targetRemote], { timeoutMs: 10000 });
        if (!existingRemote.ok) {
          const addRes = await this.runGit(targetDir, ['remote', 'add', targetRemote, cloneUrl], { timeoutMs: 10000 });
          if (addRes.ok) {
            remoteBound = true;
            boundRemote = targetRemote;
          }
        }
      }
    }

    return {
      ok: true,
      name: payload.name || repoName,
      fullName,
      private: Boolean(payload.private),
      defaultBranch: payload.default_branch || this._prefs.defaultBranch,
      cloneUrl,
      sshUrl,
      htmlUrl,
      remoteBound,
      boundRemote,
    };
  }

  /**
   * Execute the full automated Git/GitHub upload pipeline with live step tracking,
   * secret/large-file guardrails, optional repo creation, and `dryRun` preview.
   *
   * @param {object} [params]
   */
  async autoPush(params = {}) {
    const pipelineStartMs = Date.now();
    const targetPath = path.resolve(params.path || params.repoPath || process.cwd());
    const lockKey = toLockKey(targetPath);

    if (this._activePaths.has(lockKey)) {
      return {
        ok: false,
        error: '该仓库正在推送中，请稍候',
        path: targetPath,
      };
    }

    this._activePaths.add(lockKey);

    const { token } = this._resolveToken();
    const dryRun = Boolean(params.dryRun);
    const source = typeof params.source === 'string' && params.source.trim() ? params.source.trim() : 'manual';
    const autoInit = typeof params.autoInit === 'boolean' ? params.autoInit : this._prefs.autoInit;
    const autoGitignore = typeof params.autoGitignore === 'boolean' ? params.autoGitignore : this._prefs.autoGitignore;
    const secretScan = typeof params.secretScan === 'boolean' ? params.secretScan : this._prefs.secretScan;
    const blockOnSecret = typeof params.blockOnSecret === 'boolean' ? params.blockOnSecret : this._prefs.blockOnSecret;
    const allowSecrets = Boolean(params.allowSecrets);
    const maxFileBytes =
      typeof params.maxFileBytes === 'number' && Number.isFinite(params.maxFileBytes) && params.maxFileBytes > 0
        ? Math.floor(params.maxFileBytes)
        : this._prefs.maxFileBytes;
    const pullBeforePush =
      typeof params.pullBeforePush === 'boolean' ? params.pullBeforePush : this._prefs.autoPullRebase;
    const force = params.force === true;
    const bypassDailyLimit = params.bypassDailyLimit === true;
    const targetRemote =
      typeof params.remote === 'string' && isValidRemoteName(params.remote)
        ? params.remote.trim()
        : this._prefs.defaultRemote || 'origin';
    const requestedBranch =
      typeof params.branch === 'string' && params.branch.trim() ? params.branch.trim() : '';
    const commitPrefix =
      typeof params.commitPrefix === 'string' ? params.commitPrefix : this._prefs.commitPrefix || '';

    const jobId = crypto.randomUUID();
    let releaseUpload;
    const startedAt = new Date().toISOString();
    const job = {
      id: jobId,
      phase: 'validate',
      step: 'validate',
      status: 'running',
      message: '开始执行自动推送流程…',
      path: targetPath,
      dryRun,
      startedAt,
      updatedAt: startedAt,
      steps: [],
    };

    const emitJob = () => {
      job.updatedAt = new Date().toISOString();
      this.emit('job', {
        ...job,
        steps: job.steps.map((s) => ({ ...s })),
      });
    };

    const beginStep = (name, message) => {
      const startedMs = Date.now();
      job.phase = name;
      job.step = name;
      job.message = message;
      let stepObj = job.steps.find((s) => s.name === name);
      if (!stepObj) {
        stepObj = { name, status: 'running', detail: message, durationMs: 0 };
        job.steps.push(stepObj);
      } else {
        stepObj.status = 'running';
        stepObj.detail = message;
      }
      emitJob();
      return startedMs;
    };

    const completeStep = (name, status, detail, startedMs) => {
      const durationMs = Math.max(0, Date.now() - startedMs);
      let stepObj = job.steps.find((s) => s.name === name);
      if (!stepObj) {
        stepObj = { name, status, detail, durationMs };
        job.steps.push(stepObj);
      } else {
        stepObj.status = status;
        stepObj.detail = detail;
        stepObj.durationMs = durationMs;
      }
      job.message = detail;
      emitJob();
    };

    this._activeJob = job;
    this.emit('state', this.getState());
    emitJob();

    let repoDir = targetPath;
    let resolvedBranch = requestedBranch || this._prefs.defaultBranch || 'main';
    let resolvedRemoteUrl = '';
    let repoWebUrl = '';
    let commitMessage = '';
    let commitHash = '';
    let commitFullHash = '';
    let createdRepo = null;
    let gitignoreResult = null;
    let safetyInfo = {
      enabled: secretScan,
      scannedCount: 0,
      findings: [],
      largeFiles: [],
      skippedLarge: [],
    };

    const finishJobFailure = (resultObj) => {
      const isSafetyBlock = resultObj.blockedBy === 'secrets' || resultObj.blockedBy === 'large_files';
      job.status = isSafetyBlock ? 'blocked' : 'failed';
      job.message = resultObj.error || '自动推送失败';
      emitJob();

      if (!dryRun) {
        this._recordHistory(
          {
            id: jobId,
            ok: false,
            status: isSafetyBlock ? 'blocked' : 'failed',
            source,
            path: repoDir,
            branch: resolvedBranch,
            remote: targetRemote,
            remoteUrl: resolvedRemoteUrl,
            repoWebUrl,
            commitHash,
            commitMessage,
            fileCount: 0,
            blockedBy: resultObj.blockedBy || null,
            error: resultObj.error || '自动推送失败',
            hint: resultObj.hint || '',
            durationMs: Date.now() - pipelineStartMs,
          },
          token,
        );
      }

      return {
        ok: false,
        jobId,
        dryRun,
        path: repoDir,
        branch: resolvedBranch,
        remote: targetRemote,
        remoteUrl: sanitizeText(resolvedRemoteUrl, token),
        repoWebUrl,
        steps: job.steps.map((s) => ({ ...s })),
        ...resultObj,
      };
    };

    try {
      // ------------------------------------------------------------------
      // Step 1: validate
      // ------------------------------------------------------------------
      const tValidate = beginStep('validate', '校验项目目录与 Git 环境…');
      let dirStat;
      try {
        dirStat = await stat(targetPath);
      } catch {
        completeStep('validate', 'failed', `目录不存在：${targetPath}`, tValidate);
        return finishJobFailure({
          blockedBy: 'invalid_path',
          error: `目录不存在：${targetPath}`,
          hint: '请确认传入的本地项目路径正确。',
        });
      }
      if (!dirStat.isDirectory()) {
        completeStep('validate', 'failed', `路径不是目录：${targetPath}`, tValidate);
        return finishJobFailure({
          blockedBy: 'invalid_path',
          error: `目标路径不是目录：${targetPath}`,
          hint: '请传入项目文件夹路径，而不是单个文件路径。',
        });
      }

      if (requestedBranch && !isValidBranchName(requestedBranch)) {
        completeStep('validate', 'failed', `非法分支名：${requestedBranch}`, tValidate);
        return finishJobFailure({
          blockedBy: 'invalid_branch',
          error: `非法的 Git 分支名：${requestedBranch}`,
          hint: '请使用合法的分支名称（例如 main、dev、feat/login）。',
        });
      }

      const verRes = await this.runGit(targetPath, ['--version'], { timeoutMs: 15000 });
      if (!verRes.ok) {
        completeStep('validate', 'failed', '未检测到可用 Git', tValidate);
        return finishJobFailure({
          blockedBy: 'git_unavailable',
          error: '系统未安装 Git 或 git 不在 PATH 中',
          hint: '请先安装 Git 并确保命令行可直接执行 git --version。',
        });
      }
      completeStep('validate', 'done', verRes.stdout.trim(), tValidate);

      // ------------------------------------------------------------------
      // Step 2: init
      // ------------------------------------------------------------------
      const tInit = beginStep('init', '检查 Git 仓库初始化状态…');
      const insideRes = await this.runGit(targetPath, ['rev-parse', '--is-inside-work-tree'], { timeoutMs: 15000 });
      let isGitRepo = insideRes.ok && insideRes.stdout.trim() === 'true';
      let initializedNow = false;

      if (isGitRepo) {
        const topRes = await this.runGit(targetPath, ['rev-parse', '--show-toplevel'], { timeoutMs: 15000 });
        if (topRes.ok && topRes.stdout.trim()) {
          repoDir = path.resolve(topRes.stdout.trim());
        }

        const memoryCheck = await this._verifyRepositoryTarget(repoDir, targetRemote, params.remoteUrl, params.expectedRepository);
        if (!memoryCheck.ok) return finishJobFailure(memoryCheck);

        const symRes = await this.runGit(repoDir, ['symbolic-ref', '--short', 'HEAD'], { timeoutMs: 10000 });
        const abbrevRes = await this.runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 10000 });
        const currentBranch = symRes.ok
          ? symRes.stdout.trim()
          : abbrevRes.ok && abbrevRes.stdout.trim() !== 'HEAD'
            ? abbrevRes.stdout.trim()
            : '';

        if (requestedBranch) {
          resolvedBranch = requestedBranch;
          if (!dryRun && currentBranch && currentBranch !== requestedBranch) {
            const headVerify = await this.runGit(repoDir, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 10000 });
            if (!headVerify.ok) {
              // Unborn HEAD: move symbolic ref cleanly
              const moveRef = await this.runGit(repoDir, ['symbolic-ref', 'HEAD', `refs/heads/${requestedBranch}`], {
                timeoutMs: 10000,
              });
              if (!moveRef.ok) {
                completeStep('init', 'failed', `切换初始分支失败：${moveRef.stderr}`, tInit);
                return finishJobFailure({
                  blockedBy: 'branch_switch_failed',
                  error: `无法切换到分支 ${requestedBranch}`,
                  detail: moveRef.stderr,
                });
              }
            } else {
              const branchExists = await this.runGit(
                repoDir,
                ['show-ref', '--verify', '--quiet', `refs/heads/${requestedBranch}`],
                { timeoutMs: 10000 },
              );
              const checkoutArgs = branchExists.ok
                ? ['checkout', requestedBranch]
                : ['checkout', '-b', requestedBranch];
              const coRes = await this.runGit(repoDir, checkoutArgs, { timeoutMs: 20000 });
              if (!coRes.ok) {
                completeStep('init', 'failed', `切换分支失败：${coRes.stderr}`, tInit);
                return finishJobFailure({
                  blockedBy: 'branch_switch_failed',
                  error: `切换到分支 ${requestedBranch} 失败`,
                  detail: coRes.stderr,
                  hint: '请先处理工作区冲突改动后再切换分支。',
                });
              }
            }
          }
        } else {
          resolvedBranch = currentBranch || this._prefs.defaultBranch || 'main';
        }

        completeStep('init', 'skipped', `已是 Git 仓库（分支 ${resolvedBranch}）`, tInit);
      } else {
        const memoryCheck = await this._verifyRepositoryTarget(repoDir, targetRemote, params.remoteUrl, params.expectedRepository);
        if (!memoryCheck.ok) return finishJobFailure(memoryCheck);
        if (!autoInit) {
          completeStep('init', 'failed', '当前目录不是 Git 仓库，且未启用 autoInit', tInit);
          return finishJobFailure({
            blockedBy: 'not_git_repo',
            error: '当前目录不是 Git 仓库，且未启用自动初始化',
            hint: '请传入 autoInit: true 或在插件设置中开启「自动初始化 Git 仓库」。',
          });
        }

        resolvedBranch = requestedBranch || this._prefs.defaultBranch || 'main';
        if (dryRun) {
          completeStep('init', 'planned', `预演：将执行 git init -b ${resolvedBranch}`, tInit);
        } else {
          let initRes = await this.runGit(repoDir, ['init', '-b', resolvedBranch], { timeoutMs: 20000 });
          if (!initRes.ok) {
            // Fallback for older Git versions without `init -b`
            initRes = await this.runGit(repoDir, ['init'], { timeoutMs: 20000 });
            if (initRes.ok) {
              const coRes = await this.runGit(repoDir, ['checkout', '-b', resolvedBranch], { timeoutMs: 15000 });
              if (!coRes.ok) {
                await this.runGit(repoDir, ['symbolic-ref', 'HEAD', `refs/heads/${resolvedBranch}`], {
                  timeoutMs: 10000,
                });
              }
            }
          }
          if (!initRes.ok) {
            completeStep('init', 'failed', `git init 失败：${initRes.stderr}`, tInit);
            return finishJobFailure({
              blockedBy: 'init_failed',
              error: '初始化 Git 仓库失败',
              detail: initRes.stderr,
            });
          }
          isGitRepo = true;
          initializedNow = true;
          completeStep('init', 'done', `已初始化 Git 仓库（分支 ${resolvedBranch}）`, tInit);
        }
      }

      // ------------------------------------------------------------------
      // Step 3: gitignore
      // ------------------------------------------------------------------
      const tGi = beginStep('gitignore', '检查 .gitignore 忽略规则…');
      if (autoGitignore) {
        try {
          gitignoreResult = await ensureGitignore(repoDir, { dryRun });
          if (dryRun && gitignoreResult.addedRules.length > 0) {
            completeStep(
              'gitignore',
              'planned',
              `预演：将补充 ${gitignoreResult.addedRules.length} 条 .gitignore 规则`,
              tGi,
            );
          } else if (gitignoreResult.created) {
            completeStep('gitignore', 'done', `已创建 .gitignore（${gitignoreResult.addedRules.length} 条规则）`, tGi);
          } else if (gitignoreResult.updated) {
            completeStep('gitignore', 'done', `已补充 ${gitignoreResult.addedRules.length} 条 .gitignore 规则`, tGi);
          } else {
            completeStep('gitignore', 'skipped', '.gitignore 规则已完整', tGi);
          }
        } catch (err) {
          completeStep('gitignore', 'failed', `处理 .gitignore 失败：${err?.message || err}`, tGi);
          return finishJobFailure({
            blockedBy: 'gitignore_failed',
            error: `生成或更新 .gitignore 失败：${err?.message || err}`,
          });
        }
      } else {
        completeStep('gitignore', 'skipped', '已关闭自动 .gitignore', tGi);
      }

      // ------------------------------------------------------------------
      // Step 4: status
      // ------------------------------------------------------------------
      const tStatus = beginStep('status', '扫描工作区文件变动…');
      let parsedStatus;
      let candidateFiles = [];
      let scanCandidateFiles = [];

      if (isGitRepo) {
        const stRes = await this.runGit(
          repoDir,
          ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'],
          { timeoutMs: 30000 },
        );
        if (!stRes.ok) {
          completeStep('status', 'failed', `读取 git status 失败：${stRes.stderr}`, tStatus);
          return finishJobFailure({
            blockedBy: 'status_failed',
            error: '读取 Git 工作区状态失败',
            detail: stRes.stderr,
          });
        }
        parsedStatus = parsePorcelainStatus(stRes.stdout);
      } else {
        // dryRun on an uninitialized directory: inspect filesystem directly
        const discovered = await listFilesForDryRun(repoDir);
        parsedStatus = {
          files: discovered.map((p) => ({
            path: p,
            indexStatus: '?',
            worktreeStatus: '?',
            status: '??',
            staged: false,
            unstaged: false,
            untracked: true,
            conflicted: false,
          })),
          staged: [],
          unstaged: [],
          untracked: discovered,
          conflicted: [],
          deleted: new Set(),
          counts: {
            total: discovered.length,
            staged: 0,
            unstaged: 0,
            untracked: discovered.length,
            conflicted: 0,
          },
          isClean: discovered.length === 0,
          statusSummary: {
            staged: [],
            unstaged: [],
            untracked: discovered,
            files: discovered.map((p) => ({ path: p, status: '??' })),
          },
        };
      }

      const explicitFiles = Array.isArray(params.files) && params.files.length > 0;
      if (explicitFiles) {
        const seen = new Set();
        for (const rawFile of params.files) {
          if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
          const absFile = path.resolve(targetPath, rawFile.trim());
          const rel = path.relative(repoDir, absFile).replace(/\\/g, '/');
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
          if (!seen.has(rel)) {
            seen.add(rel);
            candidateFiles.push(rel);
          }
        }
        scanCandidateFiles = candidateFiles.filter((f) => !parsedStatus.deleted.has(f));
      } else {
        candidateFiles = parsedStatus.files.map((f) => f.path);
        scanCandidateFiles = parsedStatus.files
          .filter((f) => !parsedStatus.deleted.has(f.path))
          .map((f) => f.path);
      }

      completeStep(
        'status',
        'done',
        candidateFiles.length > 0
          ? `检测到 ${candidateFiles.length} 个待处理文件`
          : '工作区干净，无未提交改动',
        tStatus,
      );

      // ------------------------------------------------------------------
      // Step 5: safety (secret scan + large file check)
      // ------------------------------------------------------------------
      const tSafety = beginStep('safety', '执行敏感信息与超大文件安全检查…');
      let findings = [];
      let scannedCount = 0;
      let skippedLarge = [];
      let largeFiles = [];

      if (scanCandidateFiles.length > 0) {
        if (secretScan) {
          const scanRes = await scanFilesForSecrets(repoDir, scanCandidateFiles, {
            maxFileBytes,
          });
          scannedCount = Number.isFinite(scanRes?.scannedCount) ? scanRes.scannedCount : 0;
          findings = Array.isArray(scanRes?.findings) ? scanRes.findings : [];
          skippedLarge = Array.isArray(scanRes?.skippedLarge) ? scanRes.skippedLarge : [];
        }
        largeFiles = await checkLargeFiles(repoDir, scanCandidateFiles, maxFileBytes);
      }

      safetyInfo = {
        enabled: secretScan,
        scannedCount,
        findings,
        largeFiles,
        skippedLarge,
      };

      if (findings.length > 0 && blockOnSecret && !allowSecrets) {
        completeStep('safety', 'blocked', `检测到 ${findings.length} 处疑似敏感信息，已拦截`, tSafety);
        return finishJobFailure({
          blockedBy: 'secrets',
          error: `检测到 ${findings.length} 处疑似敏感信息，已阻止提交推送`,
          findings,
          largeFiles,
          safety: safetyInfo,
          hint: '请移除代码中的明文密钥/Token 或将其加入 .gitignore；若确认属于误报，可显式传入 allowSecrets: true 重试。',
        });
      }

      if (largeFiles.length > 0) {
        completeStep('safety', 'blocked', `检测到 ${largeFiles.length} 个超大文件超过限制，已拦截`, tSafety);
        return finishJobFailure({
          blockedBy: 'large_files',
          error: `检测到 ${largeFiles.length} 个文件超过单文件大小上限 (${Math.round(maxFileBytes / 1024 / 1024)}MB)`,
          largeFiles,
          findings,
          safety: safetyInfo,
          hint: '请将大文件加入 .gitignore、改用 Git LFS，或调高 maxFileBytes 阈值。',
        });
      }

      completeStep(
        'safety',
        secretScan ? 'done' : 'skipped',
        secretScan
          ? findings.length > 0
            ? `已放行 ${findings.length} 处敏感告警（allowSecrets/非阻断模式）`
            : `安全扫描通过（已检查 ${scannedCount} 个文件）`
          : '已跳过敏感信息扫描（已通过大文件检测）',
        tSafety,
      );

      // ------------------------------------------------------------------
      // Step 6: remote
      // ------------------------------------------------------------------
      const tRemote = beginStep('remote', `解析远程仓库 ${targetRemote}…`);
      let existingRemoteUrl = '';
      if (isGitRepo) {
        const getUrlRes = await this.runGit(repoDir, ['remote', 'get-url', '--push', '--all', targetRemote], { timeoutMs: 10000 });
        if (getUrlRes.ok) {
          existingRemoteUrl = getUrlRes.stdout.trim();
        }
      }

      const createRepoOpts =
        params.createRepo === true
          ? { enabled: true }
          : params.createRepo && typeof params.createRepo === 'object' && params.createRepo.enabled !== false
            ? { enabled: true, ...params.createRepo }
            : null;

      const requestedRemoteUrl = typeof params.remoteUrl === 'string' ? params.remoteUrl.trim() : '';

      if (requestedRemoteUrl) {
        if (/[\r\n\x00]/.test(requestedRemoteUrl)) {
          completeStep('remote', 'failed', 'remoteUrl 包含非法换行或控制字符', tRemote);
          return finishJobFailure({
            blockedBy: 'invalid_remote',
            error: '远程仓库地址格式非法',
          });
        }
        resolvedRemoteUrl = requestedRemoteUrl;
        if (dryRun) {
          completeStep(
            'remote',
            'planned',
            `预演：将${existingRemoteUrl ? '更新' : '绑定'}远程 ${targetRemote} -> ${sanitizeText(resolvedRemoteUrl, token)}`,
            tRemote,
          );
        } else {
          if (existingRemoteUrl) {
            if (existingRemoteUrl !== resolvedRemoteUrl) {
              const setRes = await this.runGit(repoDir, ['remote', 'set-url', targetRemote, resolvedRemoteUrl], {
                timeoutMs: 10000,
              });
              if (!setRes.ok) {
                completeStep('remote', 'failed', `更新远程地址失败：${setRes.stderr}`, tRemote);
                return finishJobFailure({
                  blockedBy: 'remote_config_failed',
                  error: `更新远程仓库 ${targetRemote} 失败`,
                  detail: setRes.stderr,
                });
              }
            }
          } else {
            const addRes = await this.runGit(repoDir, ['remote', 'add', targetRemote, resolvedRemoteUrl], {
              timeoutMs: 10000,
            });
            if (!addRes.ok) {
              completeStep('remote', 'failed', `添加远程仓库失败：${addRes.stderr}`, tRemote);
              return finishJobFailure({
                blockedBy: 'remote_config_failed',
                error: `添加远程仓库 ${targetRemote} 失败`,
                detail: addRes.stderr,
              });
            }
          }
          completeStep('remote', 'done', `远程 ${targetRemote} -> ${sanitizeText(resolvedRemoteUrl, token)}`, tRemote);
        }
      } else if (existingRemoteUrl) {
        resolvedRemoteUrl = existingRemoteUrl;
        completeStep('remote', 'done', `使用已有远程 ${targetRemote} -> ${sanitizeText(resolvedRemoteUrl, token)}`, tRemote);
      } else if (createRepoOpts?.enabled) {
        const plannedRepoName = createRepoOpts.name || sanitizeRepoName(path.basename(repoDir)) || 'repo';
        if (dryRun) {
          resolvedRemoteUrl = `https://github.com/${createRepoOpts.owner || '<your-account>'}/${plannedRepoName}.git`;
          completeStep(
            'remote',
            'planned',
            `预演：将调用 GitHub API 自动新建仓库 ${plannedRepoName} 并绑定 ${targetRemote}`,
            tRemote,
          );
        } else {
          const created = await this.createGitHubRepo({
            name: plannedRepoName,
            description: createRepoOpts.description || '',
            isPrivate: createRepoOpts.isPrivate ?? createRepoOpts.private,
            owner: createRepoOpts.owner || '',
            autoInit: false,
            repoPath: repoDir,
            remote: targetRemote,
          });
          if (!created.ok) {
            completeStep('remote', 'failed', created.error || '自动建仓失败', tRemote);
            return finishJobFailure({
              blockedBy: 'create_repo_failed',
              error: created.error || '自动创建 GitHub 仓库失败',
              hint: created.hint,
            });
          }
          createdRepo = created;
          resolvedRemoteUrl = created.cloneUrl;
          // Ensure targetRemote is bound even if createGitHubRepo skipped binding
          const verifyRemote = await this.runGit(repoDir, ['remote', 'get-url', targetRemote], { timeoutMs: 10000 });
          if (!verifyRemote.ok) {
            await this.runGit(repoDir, ['remote', 'add', targetRemote, resolvedRemoteUrl], { timeoutMs: 10000 });
          }
          completeStep('remote', 'done', `已自动建仓 ${created.fullName} 并绑定 ${targetRemote}`, tRemote);
        }
      } else {
        completeStep('remote', 'failed', '未配置远程仓库地址', tRemote);
        return finishJobFailure({
          blockedBy: 'no_remote',
          error: '未配置远程仓库地址',
          hint: '请传入 remoteUrl（如 https://github.com/user/repo.git），或配置 GITHUB_TOKEN 并启用 createRepo 自动建仓。',
        });
      }

      if (!dryRun) {
        const pushTarget = await this.runGit(repoDir, ['remote', 'get-url', '--push', '--all', targetRemote]);
        if (!pushTarget.ok || pushTarget.stdout.trim() !== resolvedRemoteUrl) return finishJobFailure({
          blockedBy: 'repository_mismatch', error: '实际推送地址与本次目标不一致，已停止上传。',
          hint: '请检查单独配置的 remote pushurl 或 URL 重写，不要只核对 fetch 地址。',
        });
      }
      repoWebUrl = createdRepo?.htmlUrl || remoteUrlToWebUrl(resolvedRemoteUrl);

      // ------------------------------------------------------------------
      // Step 7: commit_message
      // ------------------------------------------------------------------
      const tMsg = beginStep('commit_message', '生成提交信息…');
      if (typeof params.message === 'string' && params.message.trim()) {
        commitMessage = params.message.trim();
        completeStep('commit_message', 'done', `使用指定提交信息：${commitMessage.split(/\r?\n/)[0]}`, tMsg);
      } else {
        let diffStat = '';
        if (isGitRepo && candidateFiles.length > 0) {
          const [unstagedStat, cachedStat] = await Promise.all([
            this.runGit(repoDir, ['diff', '--stat'], { timeoutMs: 15000 }),
            this.runGit(repoDir, ['diff', '--cached', '--stat'], { timeoutMs: 15000 }),
          ]);
          diffStat = [cachedStat.ok ? cachedStat.stdout : '', unstagedStat.ok ? unstagedStat.stdout : '']
            .filter(Boolean)
            .join('\n');
        }

        const effectiveSummary = explicitFiles
          ? {
              files: candidateFiles.map((f) => {
                const match = parsedStatus.files.find((item) => item.path === f);
                return { path: f, status: match ? match.status : 'M' };
              }),
            }
          : parsedStatus.statusSummary;

        const generated = await generateCommitMessage(effectiveSummary, diffStat, {
          hint: typeof params.hint === 'string' ? params.hint : '',
          prefix: commitPrefix,
        });
        commitMessage = generated?.message || generated?.subject || 'chore: auto push updates';
        completeStep('commit_message', 'done', `自动生成：${commitMessage.split(/\r?\n/)[0]}`, tMsg);
      }

      // ------------------------------------------------------------------
      // Step 8: dryRun early return (zero side effects)
      // ------------------------------------------------------------------
      if (dryRun) {
        const dryQuota = this.getDailyQuotaStatus();
        if (!bypassDailyLimit && dryQuota.enabled && dryQuota.exhausted) {
          const tQuota = beginStep('daily_quota', '检查每日上传配额…');
          completeStep(
            'daily_quota',
            'planned',
            `预演：今日已上传 ${dryQuota.used}/${dryQuota.limit} 次，正式执行将仅本地提交并暂存到 ${dryQuota.nextDate} 自动上传`,
            tQuota,
          );
        }
        job.status = 'completed';
        job.phase = 'done';
        job.message = '预演完成，未执行实际写入或推送';
        emitJob();

        return {
          ok: true,
          dryRun: true,
          jobId,
          path: repoDir,
          branch: resolvedBranch,
          remote: targetRemote,
          remoteUrl: sanitizeText(resolvedRemoteUrl, token),
          repoWebUrl,
          commitMessage,
          candidateFiles,
          fileCount: candidateFiles.length,
          dailyQuota: dryQuota,
          wouldQueue: Boolean(!bypassDailyLimit && dryQuota.enabled && dryQuota.exhausted),
          safety: safetyInfo,
          gitignore: gitignoreResult,
          steps: job.steps.map((s) => ({ ...s })),
          durationMs: Date.now() - pipelineStartMs,
          message: '预演完成，未执行实际写入或推送',
        };
      }

      // ------------------------------------------------------------------
      // Step 9: stage
      // ------------------------------------------------------------------
      const tStage = beginStep('stage', '暂存改动文件…');
      if (explicitFiles) {
        if (candidateFiles.length > 0) {
          const addRes = await this.runGit(repoDir, ['add', '--', ...candidateFiles], { timeoutMs: 60000 });
          if (!addRes.ok) {
            completeStep('stage', 'failed', `git add 失败：${addRes.stderr}`, tStage);
            return finishJobFailure({
              blockedBy: 'stage_failed',
              error: '暂存指定文件失败',
              detail: addRes.stderr,
            });
          }
          completeStep('stage', 'done', `已暂存 ${candidateFiles.length} 个指定文件`, tStage);
        } else {
          completeStep('stage', 'skipped', '指定的 files 列表无可暂存文件', tStage);
        }
      } else if (candidateFiles.length > 0 || !parsedStatus.isClean || initializedNow) {
        const addRes = await this.runGit(repoDir, ['add', '-A'], { timeoutMs: 60000 });
        if (!addRes.ok) {
          completeStep('stage', 'failed', `git add -A 失败：${addRes.stderr}`, tStage);
          return finishJobFailure({
            blockedBy: 'stage_failed',
            error: '暂存工作区改动失败',
            detail: addRes.stderr,
          });
        }
        completeStep('stage', 'done', '已暂存全部工作区改动 (git add -A)', tStage);
      } else {
        completeStep('stage', 'skipped', '无需要暂存的新改动', tStage);
      }

      // ------------------------------------------------------------------
      // Step 10: commit
      // ------------------------------------------------------------------
      const tCommit = beginStep('commit', '检查暂存区并创建提交…');
      const cachedNamesRes = await this.runGit(
        repoDir,
        ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only'],
        { timeoutMs: 20000 },
      );
      const stagedFiles = cachedNamesRes.ok
        ? cachedNamesRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
        : [];

      if (stagedFiles.length > 0) {
        const [uNameRes, uEmailRes] = await Promise.all([
          this.runGit(repoDir, ['config', 'user.name'], { timeoutMs: 10000 }),
          this.runGit(repoDir, ['config', 'user.email'], { timeoutMs: 10000 }),
        ]);
        const hasIdentity = Boolean(uNameRes.ok && uNameRes.stdout.trim() && uEmailRes.ok && uEmailRes.stdout.trim());
        if (!hasIdentity) {
          completeStep('commit', 'failed', '缺少 Git user.name / user.email 配置', tCommit);
          return finishJobFailure({
            blockedBy: 'missing_git_identity',
            error: '未配置 Git 提交身份（user.name 或 user.email）',
            hint: '请先执行：git config --global user.name "Your Name" && git config --global user.email "you@example.com"',
          });
        }

        const commitRes = await this.runGit(repoDir, ['commit', '-m', commitMessage], {
          timeoutMs: 60000, env: commitClock(this._getCurrentDate()),
        });
        if (!commitRes.ok) {
          completeStep('commit', 'failed', `git commit 失败：${commitRes.stderr}`, tCommit);
          return finishJobFailure({
            blockedBy: 'commit_failed',
            error: '创建 Git 提交失败',
            detail: commitRes.stderr,
          });
        }

        const [shortHashRes, fullHashRes] = await Promise.all([
          this.runGit(repoDir, ['rev-parse', '--short', 'HEAD'], { timeoutMs: 10000 }),
          this.runGit(repoDir, ['rev-parse', 'HEAD'], { timeoutMs: 10000 }),
        ]);
        commitHash = shortHashRes.ok ? shortHashRes.stdout.trim() : '';
        commitFullHash = fullHashRes.ok ? fullHashRes.stdout.trim() : '';
        completeStep(
          'commit',
          'done',
          `已提交 ${commitHash || '(HEAD)'}（${stagedFiles.length} 个文件）`,
          tCommit,
        );
      } else {
        // No staged changes: verify whether there are unpushed commits
        const headFullRes = await this.runGit(repoDir, ['rev-parse', 'HEAD'], { timeoutMs: 10000 });
        if (!headFullRes.ok) {
          completeStep('commit', 'skipped', '仓库尚无提交且无改动文件', tCommit);
          job.status = 'completed';
          job.phase = 'done';
          job.message = '工作区为空，无需推送';
          emitJob();
          this._recordHistory(
            {
              id: jobId,
              ok: true,
              status: 'up-to-date',
              source,
              path: repoDir,
              branch: resolvedBranch,
              remote: targetRemote,
              remoteUrl: resolvedRemoteUrl,
              repoWebUrl,
              alreadyUpToDate: true,
              durationMs: Date.now() - pipelineStartMs,
            },
            token,
          );

          return {
            ok: true,
            alreadyUpToDate: true,
            pushed: false,
            jobId,
            path: repoDir,
            branch: resolvedBranch,
            remote: targetRemote,
            remoteUrl: sanitizeText(resolvedRemoteUrl, token),
            repoWebUrl,
            commitHash: '',
            commitMessage: '',
            filesCommitted: [],
            fileCount: 0,
            safety: safetyInfo,
            gitignore: gitignoreResult,
            steps: job.steps.map((s) => ({ ...s })),
            durationMs: Date.now() - pipelineStartMs,
            message: '工作区为空，没有可提交或推送的内容',
          };
        }

        commitFullHash = headFullRes.stdout.trim();
        const headShortRes = await this.runGit(repoDir, ['rev-parse', '--short', 'HEAD'], { timeoutMs: 10000 });
        commitHash = headShortRes.ok ? headShortRes.stdout.trim() : commitFullHash.slice(0, 7);

        let needsPush = true;
        const lsRemoteRes = await this.runGit(
          repoDir,
          ['ls-remote', '--heads', targetRemote, `refs/heads/${resolvedBranch}`],
          { authUrl: resolvedRemoteUrl, authToken: token, timeoutMs: 30000 },
        );

        if (lsRemoteRes.ok) {
          const firstLine = lsRemoteRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean);
          const remoteHash = firstLine ? firstLine.split(/\s+/)[0] : '';
          if (remoteHash && remoteHash === commitFullHash) {
            needsPush = false;
          }

        }

        if (!needsPush) {
          this._removeQueuedItemExact(repoDir, resolvedBranch, targetRemote);
          completeStep('commit', 'skipped', '工作区干净且与远程分支完全一致', tCommit);
          job.status = 'completed';
          job.phase = 'done';
          job.message = '工作区干净且与远程一致，无需推送';
          emitJob();
          this._recordHistory(
            {
              id: jobId,
              ok: true,
              status: 'up-to-date',
              source,
              path: repoDir,
              branch: resolvedBranch,
              remote: targetRemote,
              remoteUrl: resolvedRemoteUrl,
              repoWebUrl,
              commitHash,
              alreadyUpToDate: true,
              durationMs: Date.now() - pipelineStartMs,
            },
            token,
          );

          return {
            ok: true,
            alreadyUpToDate: true,
            pushed: false,
            jobId,
            path: repoDir,
            branch: resolvedBranch,
            remote: targetRemote,
            remoteUrl: sanitizeText(resolvedRemoteUrl, token),
            repoWebUrl,
            commitHash,
            commitFullHash,
            commitMessage: '',
            filesCommitted: [],
            fileCount: 0,
            safety: safetyInfo,
            gitignore: gitignoreResult,
            steps: job.steps.map((s) => ({ ...s })),
            durationMs: Date.now() - pipelineStartMs,
            message: '工作区干净且与远程仓库一致，无需推送',
          };
        }

        completeStep('commit', 'skipped', '工作区干净，直接推送已有提交', tCommit);
      }

      // ------------------------------------------------------------------
      // Step 10.5: daily upload quota gate (max N pushes per calendar day)
      // ------------------------------------------------------------------
      // Concurrent Codex/DSH work is still saved to the queue, not dropped.
      releaseUpload = tryUploadLock(this.stateDir);
      if (!releaseUpload) {
        const retry = this._enqueuePendingUpload({ path: repoDir, branch: resolvedBranch, remote: targetRemote,
          remoteUrl: resolvedRemoteUrl, repoWebUrl, commitHash, commitFullHash, commitMessage, source,
          scheduledDate: this._getTodayKey() }, token);
        return finishJobFailure({ blockedBy: 'upload_busy', commitHash, scheduledDate: retry.plannedUploadDate,
          error: '另一个上传任务正在运行，提交已保存在本地并加入待传队列。' });
      }
      const quotaBeforePush = this.getDailyQuotaStatus();
      if (!bypassDailyLimit && quotaBeforePush.enabled && quotaBeforePush.exhausted) {
        const tQuota = beginStep('daily_quota', '检查每日上传次数限制…');
        let scheduledDate = quotaBeforePush.nextDate;
        const queuedItem = this._enqueuePendingUpload(
          {
            path: repoDir,
            branch: resolvedBranch,
            remote: targetRemote,
            remoteUrl: resolvedRemoteUrl,
            repositoryDescription: params.repositoryDescription || '',
            repoWebUrl,
            commitHash,
            commitFullHash,
            commitMessage: stagedFiles.length > 0 ? commitMessage : '(pending local commits)',
            source,
            pullBeforePush,
            force,
            scheduledDate,
          },
          token,
        );
        scheduledDate = queuedItem.plannedUploadDate || scheduledDate;
        const durationMs = Date.now() - pipelineStartMs;
        const quotaMsg = `今天已完成 ${quotaBeforePush.used}/${quotaBeforePush.limit} 次上传，本次改动已本地提交并暂存，待 ${scheduledDate} 自动上传`;
        const quotaHint = `当前已开启「每天最多上传 ${quotaBeforePush.limit} 次」机制，今日额度已用完，所以本次未推送到 GitHub。改动已安全保存在本地仓库并加入待传队列，预计在 ${scheduledDate} 自动补传；若确实要今天立刻推，可在面板点「立即补传」或传 bypassDailyLimit: true。`;
        completeStep('daily_quota', 'blocked', quotaMsg, tQuota);
        job.status = 'blocked';
        job.phase = 'done';
        job.message = quotaMsg;
        emitJob();

        this._recordHistory(
          {
            id: jobId,
            ok: false,
            status: 'queued',
            queued: true,
            scheduledDate,
            blockedBy: 'daily_limit',
            source,
            path: repoDir,
            branch: resolvedBranch,
            remote: targetRemote,
            remoteUrl: resolvedRemoteUrl,
            repoWebUrl,
            commitHash,
            commitMessage: stagedFiles.length > 0 ? commitMessage : '(queued for scheduled upload)',
            fileCount: stagedFiles.length,
            alreadyUpToDate: false,
            error: `今日上传次数已达上限（${quotaBeforePush.used}/${quotaBeforePush.limit}），已暂存待 ${scheduledDate} 自动上传`,
            hint: quotaHint,
            durationMs,
          },
          token,
        );

        return {
          ok: false,
          queued: true,
          pushed: false,
          dryRun: false,
          alreadyUpToDate: false,
          blockedBy: 'daily_limit',
          scheduledDate,
          queuedItem,
          dailyQuota: this.getDailyQuotaStatus(),
          pendingCount: this._pendingQueue.length,
          jobId,
          path: repoDir,
          branch: resolvedBranch,
          remote: targetRemote,
          remoteUrl: sanitizeText(resolvedRemoteUrl, token),
          repoWebUrl,
          commitHash,
          commitFullHash,
          commitMessage: stagedFiles.length > 0 ? commitMessage : '',
          filesCommitted: stagedFiles,
          fileCount: stagedFiles.length,
          createdRepo,
          safety: safetyInfo,
          gitignore: gitignoreResult,
          steps: job.steps.map((s) => ({ ...s })),
          durationMs,
          error: `今日上传次数已达上限（${quotaBeforePush.used}/${quotaBeforePush.limit}），已暂存待 ${scheduledDate} 自动上传`,
          hint: quotaHint,
          message: quotaMsg,
        };
      }

      // ------------------------------------------------------------------
      // Step 11: pull_rebase (optional)
      // ------------------------------------------------------------------
      if (pullBeforePush) {
        const tPull = beginStep('pull_rebase', `拉取并变基 ${targetRemote}/${resolvedBranch}…`);
        const checkRemoteBranch = await this.runGit(
          repoDir,
          ['ls-remote', '--heads', targetRemote, `refs/heads/${resolvedBranch}`],
          { authUrl: resolvedRemoteUrl, authToken: token, timeoutMs: 30000 },
        );
        const remoteBranchExists = Boolean(checkRemoteBranch.ok && checkRemoteBranch.stdout.trim().length > 0);

        if (!remoteBranchExists) {
          completeStep('pull_rebase', 'skipped', `远程尚无 ${resolvedBranch} 分支，跳过 pull --rebase`, tPull);
        } else {
          const pullRes = await this.runGit(repoDir, ['pull', '--rebase', targetRemote, resolvedBranch], {
            authUrl: resolvedRemoteUrl,
            authToken: token,
          });
          if (!pullRes.ok) {
            completeStep('pull_rebase', 'failed', `pull --rebase 失败：${pullRes.stderr}`, tPull);
            return finishJobFailure({
              blockedBy: 'pull_rebase_failed',
              error: '拉取并变基远程分支失败，可能存在代码冲突',
              detail: pullRes.stderr,
              hint: '请先手动解决冲突并执行 git rebase --continue（或 git rebase --abort 取消）后重试。',
            });
          }
          // Refresh commitHash after rebase
          const newShort = await this.runGit(repoDir, ['rev-parse', '--short', 'HEAD'], { timeoutMs: 10000 });
          const newFull = await this.runGit(repoDir, ['rev-parse', 'HEAD'], { timeoutMs: 10000 });
          if (newShort.ok) commitHash = newShort.stdout.trim();
          if (newFull.ok) commitFullHash = newFull.stdout.trim();
          completeStep('pull_rebase', 'done', `已完成 ${targetRemote}/${resolvedBranch} 变基同步`, tPull);
        }
      }

      // ------------------------------------------------------------------
      // Step 12: push
      // ------------------------------------------------------------------
      const tPush = beginStep('push', `推送至 ${targetRemote}/${resolvedBranch}…`);
      const git = this._checkedGit(repoDir, resolvedRemoteUrl, token);
      const tip = await prepareTip(git, commitFullHash, this._getCurrentDate(), { daily: quotaBeforePush.enabled });
      const remoteHead = await this.runGit(repoDir, ['symbolic-ref', '-q', `refs/remotes/${targetRemote}/HEAD`]);
      const defaultBranchMatch = !remoteHead.ok || remoteHead.stdout.trim() === `refs/remotes/${targetRemote}/${resolvedBranch}` || resolvedBranch === 'gh-pages';
      let hint;
      try {
        hint = await this._pushTip(repoDir, targetRemote, resolvedBranch, resolvedRemoteUrl, token, tip, force);
      } catch (error) {
        completeStep('push', 'failed', `推送失败：${error.message}`, tPush);
        let hint = diagnosePushError(error.message);
        if (quotaBeforePush.enabled && quotaBeforePush.autoFlush && !force && !bypassDailyLimit &&
            /timed? ?out|timeout|connection|reset|resolve host|unreachable|network|curl \d+|502|503|504|超时/i.test(error.message)) {
          this._enqueuePendingUpload({ path: repoDir, branch: resolvedBranch, remote: targetRemote,
            remoteUrl: resolvedRemoteUrl, repoWebUrl, commitHash, commitFullHash, commitMessage, source,
            scheduledDate: this._getTodayKey(), lastError: error.message }, token);
          hint += ' 已加入待传队列，15 分钟后自动重试。';
        }
        return finishJobFailure({
          blockedBy: 'push_failed',
          error: `推送至 ${targetRemote}/${resolvedBranch} 失败`,
          detail: error.message,
          commitHash, hint,
        });
      }
      commitFullHash = tip.hash;
      if (tip.snapshotOf) commitHash = commitFullHash.slice(0, 7);

      completeStep('push', 'done', `已推送至 ${targetRemote}/${resolvedBranch}`, tPush);

      // ------------------------------------------------------------------
      // Step 13: record history, emit events, return result
      // ------------------------------------------------------------------
      this._removeQueuedItemExact(repoDir, resolvedBranch, targetRemote);
      const durationMs = Date.now() - pipelineStartMs;
      job.status = 'completed';
      job.phase = 'done';
      job.message = commitHash
        ? `已提交 (${commitHash}) 并推送至 ${targetRemote}/${resolvedBranch}`
        : `已推送至 ${targetRemote}/${resolvedBranch}`;
      emitJob();

      this._recordHistory(
        {
          id: jobId,
          ok: true,
          status: 'success',
          source,
          path: repoDir,
          branch: resolvedBranch,
          remote: targetRemote,
          remoteUrl: resolvedRemoteUrl,
          repoWebUrl,
          commitHash,
          commitFullHash, authorDate: tip.authorDate, snapshotOf: tip.snapshotOf, defaultBranchMatch, hint,
          repositoryDescription: params.repositoryDescription || '',
          commitMessage: tip.message || (stagedFiles.length > 0 ? commitMessage : '(existing commits pushed)'),
          fileCount: stagedFiles.length,
          alreadyUpToDate: false,
          durationMs,
        },
        token,
      );

      return {
        ok: true,
        dryRun: false,
        alreadyUpToDate: false,
        pushed: true,
        queued: false,
        dailyQuota: this.getDailyQuotaStatus(),
        jobId,
        path: repoDir,
        branch: resolvedBranch,
        remote: targetRemote,
        remoteUrl: sanitizeText(resolvedRemoteUrl, token),
        repoWebUrl,
        commitHash,
        commitFullHash,
        authorDate: tip.authorDate, snapshotOf: tip.snapshotOf, defaultBranchMatch, hint,
        commitMessage: tip.message || (stagedFiles.length > 0 ? commitMessage : ''),
        filesCommitted: stagedFiles,
        fileCount: stagedFiles.length,
        createdRepo,
        safety: safetyInfo,
        gitignore: gitignoreResult,
        steps: job.steps.map((s) => ({ ...s })),
        durationMs,
        message: job.message,
      };
    } catch (err) {
      const msg = sanitizeText(err?.message || String(err), token);
      return finishJobFailure({
        blockedBy: 'unexpected_error',
        error: `自动推送异常：${msg}`,
      });
    } finally {
      releaseUpload?.();
      this._activePaths.delete(lockKey);
      this._activeJob = null;
      this.emit('state', this.getState());
    }
  }
}
