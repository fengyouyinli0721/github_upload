#!/usr/bin/env node
/**
 * Run the DSH GitHub AutoPush pipeline from Codex and mark the history source as "codex".
 * The engine uses the same DSH_HOME/github-autopush state as the DSH plugin.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GitAutoPushEngine } from '../lib/git-engine.js';

function usage() {
  console.log(`Codex 上传到 GitHub，并同步写入 DSH 上传记录。

用法:
  node tools/codex-autopush.mjs [--path <目录>] [--branch <分支>] [--remote <远程名>]
                               [--remote-url <地址>] [--message <提交说明>] [--dry-run]

参数:
  --path         要上传的本地仓库，默认当前目录
  --branch       目标分支，默认当前分支
  --remote       Git 远程名，默认 origin
  --remote-url   可选的远程仓库地址；不要在地址中放 Token 或密码
  --message      可选的提交说明
  --dry-run      只预演安全检查，不提交、不推送，也不记入上传历史
  --help         显示帮助`);
}

function parseArgs(argv) {
  const options = { path: process.cwd(), dryRun: false };
  const valueOptions = new Map([
    ['--path', 'path'],
    ['-p', 'path'],
    ['--branch', 'branch'],
    ['--remote', 'remote'],
    ['--remote-url', 'remoteUrl'],
    ['--message', 'message'],
    ['-m', 'message'],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    const key = valueOptions.get(arg);
    if (key) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`参数 ${arg} 后需要一个值`);
      options[key] = value;
      i += 1;
      continue;
    }
    throw new Error(`不认识的参数：${arg}`);
  }
  options.path = resolve(options.path);
  return options;
}

function wasPersisted(historyFile, id) {
  if (!id) return false;
  try {
    return readFileSync(historyFile, 'utf8').split(/\r?\n/).some((line) => {
      if (!line.trim()) return false;
      try {
        return JSON.parse(line).id === id;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`参数错误：${err.message}`);
  usage();
  process.exitCode = 2;
}

if (process.exitCode !== 2) {
  if (options.help) {
    usage();
  } else {
    const engine = new GitAutoPushEngine();
    try {
      const result = await engine.autoPush({ ...options, source: 'codex' });
      if (result.ok) {
        if (result.dryRun) {
          console.log('[Codex 上传预演] 检查通过；还没有提交或上传。');
        } else if (result.alreadyUpToDate) {
          console.log('[Codex 上传] 本地和 GitHub 已经一致，无需上传。');
        } else {
          console.log('[Codex 上传] 上传成功。');
        }
        if (result.commitHash) console.log(`提交：${result.commitHash}`);
        if (result.branch) console.log(`分支：${result.branch}`);
        const destination = result.repoWebUrl || result.remoteUrl || result.remote;
        if (destination) console.log(`仓库：${destination}`);
      } else {
        console.log('[Codex 上传] 上传没有完成。');
        if (result.error) console.log(`结果：${result.error}`);
        if (result.hint) console.log(`原因和建议：${result.hint}`);
        if (result.detail) console.log(`Git 详情：${String(result.detail).slice(0, 1200)}`);
        if (result.blockedBy === 'secrets') console.log('说明：检测到疑似密钥，插件已拦截上传以免泄漏。');
      }

      if (!result.dryRun && result.jobId) {
        const recorded = wasPersisted(join(engine.stateDir, 'history.jsonl'), result.jobId);
        console.log(recorded
          ? '记录：已写入 DSH「上传记录」，Codex 和 DSH 可查看同一结果。'
          : '记录：本次结果未能写入 DSH 历史，请检查 DSH 数据目录的写入权限。');
      }
      if (!result.ok) process.exitCode = 1;
    } catch (err) {
      console.error(`Codex 上传工具运行失败：${err?.message || err}`);
      process.exitCode = 1;
    } finally {
      engine.dispose();
    }
  }
}
