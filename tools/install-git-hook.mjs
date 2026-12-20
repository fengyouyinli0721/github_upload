#!/usr/bin/env node
/**
 * Install, inspect, or uninstall the global Git pre-push hook for dsh-github-autopush.
 *
 * Usage:
 *   node tools/install-git-hook.mjs            # install and enable global core.hooksPath
 *   node tools/install-git-hook.mjs --status   # inspect current hook status
 *   node tools/install-git-hook.mjs --uninstall
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOOK_SCRIPT = path.join(PACKAGE_ROOT, 'tools', 'git-pre-push-hook.mjs');
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const HOOKS_DIR = path.join(DSH_HOME, 'github-autopush', 'git-hooks');
const PRE_PUSH_SHIM = path.join(HOOKS_DIR, 'pre-push');

function toPosixPath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function getGlobalHooksPath() {
  try {
    return execFileSync('git', ['config', '--global', '--get', 'core.hooksPath'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

function setGlobalHooksPath(dirPath) {
  execFileSync('git', ['config', '--global', 'core.hooksPath', toPosixPath(dirPath)], {
    stdio: 'inherit',
    windowsHide: true,
  });
}

function unsetGlobalHooksPath() {
  try {
    execFileSync('git', ['config', '--global', '--unset', 'core.hooksPath'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // already unset
  }
}

function buildShimContent() {
  const nodeExe = toPosixPath(process.execPath);
  const scriptPath = toPosixPath(HOOK_SCRIPT);
  return [
    '#!/bin/sh',
    '# Managed by dsh-github-autopush (global daily upload limit pre-push hook)',
    `NODE_BIN="${nodeExe}"`,
    'if [ ! -x "$NODE_BIN" ] && command -v node >/dev/null 2>&1; then',
    '  NODE_BIN="$(command -v node)"',
    'fi',
    `exec "$NODE_BIN" "${scriptPath}" "$@"`,
    '',
  ].join('\n');
}

function showStatus() {
  const current = getGlobalHooksPath();
  const expected = toPosixPath(HOOKS_DIR);
  const shimExists = fs.existsSync(PRE_PUSH_SHIM);
  const active = Boolean(current && current.toLowerCase() === expected.toLowerCase() && shimExists);
  console.log(JSON.stringify({
    ok: true,
    active,
    coreHooksPath: current || null,
    expectedHooksPath: expected,
    shimPath: PRE_PUSH_SHIM,
    shimExists,
    hookScript: HOOK_SCRIPT,
  }, null, 2));
}

function install() {
  const existing = getGlobalHooksPath();
  const expected = toPosixPath(HOOKS_DIR);
  if (existing && existing.toLowerCase() !== expected.toLowerCase()) {
    console.error(`检测到已有全局 core.hooksPath：${existing}`);
    console.error('为避免覆盖你现有的全局 Git 钩子，本次未自动修改。如需替换，请先取消原有设置或传入 --force。');
    if (!process.argv.includes('--force')) {
      process.exit(1);
    }
  }
  fs.mkdirSync(HOOKS_DIR, { recursive: true });
  fs.writeFileSync(PRE_PUSH_SHIM, buildShimContent(), { encoding: 'utf8', mode: 0o755 });
  setGlobalHooksPath(HOOKS_DIR);
  console.log(`[dsh-github-autopush] 已安装并启用全局 Git pre-push 钩子：${PRE_PUSH_SHIM}`);
  console.log(`[dsh-github-autopush] git config --global core.hooksPath = ${expected}`);
}

function uninstall() {
  const existing = getGlobalHooksPath();
  const expected = toPosixPath(HOOKS_DIR);
  if (existing && existing.toLowerCase() === expected.toLowerCase()) {
    unsetGlobalHooksPath();
  }
  try {
    fs.rmSync(PRE_PUSH_SHIM, { force: true });
  } catch {
    // ignore
  }
  console.log('[dsh-github-autopush] 已卸载全局 Git pre-push 钩子。');
}

if (process.argv.includes('--status')) {
  showStatus();
} else if (process.argv.includes('--uninstall')) {
  uninstall();
} else {
  install();
}
