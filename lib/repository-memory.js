import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './tools.js';

// Repository memory is local profile state, not part of an uploaded project.
// Normalize transports to one identity and never retain URL credentials/query strings.
export function githubRepository(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/^\[[^\]]*\]\(([^\s)]+)\)$/, '$1');
  if (/[\s\x00-\x1f\x7f]/.test(text)) return null;
  let host, pathname;
  const scp = text.match(/^git@([^:]+):(.+)$/i);
  if (scp) [, host, pathname] = scp;
  else {
    try {
      const url = new URL(text);
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null;
      host = url.hostname;
      if (url.port && !((url.protocol === 'ssh:' && ['22', '443'].includes(url.port)))) return null;
      pathname = url.pathname;
    } catch { return null; }
  }
  if (!['github.com', 'ssh.github.com'].includes(host.toLowerCase())) return null;
  const match = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
    .match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match || ['.', '..'].includes(match[2])) return null;
  const fullName = `${match[1]}/${match[2]}`;
  return { id: fullName.toLowerCase(), fullName, repoWebUrl: `https://github.com/${fullName}`,
    remoteUrl: `https://github.com/${fullName}.git` };
}

export function repositoryPathKey(value) {
  let result = path.resolve(value);
  try { result = fs.realpathSync.native(result); } catch { /* retain moved/offline paths */ }
  return process.platform === 'win32' ? result.toLowerCase() : result;
}

function readSmallFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    if (!fs.fstatSync(fd).isFile()) return '';
    const buf = Buffer.alloc(32 * 1024);
    return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
  } catch { return ''; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function inferRepositoryDescription(repoPath) {
  try {
    const pkg = JSON.parse(readSmallFile(path.join(repoPath, 'package.json')));
    if (typeof pkg.description === 'string' && pkg.description.trim())
      return { description: pkg.description.trim(), descriptionSource: 'package.json' };
  } catch { /* README fallback */ }
  for (const file of ['README.md', 'readme.md', 'README.txt', '使用说明.md']) {
    const text = readSmallFile(path.join(repoPath, file));
    const blocks = text.split(/\r?\n\s*\r?\n/);
    const paragraph = blocks.find(block => {
      const s = block.trim();
      return s && !/^(#|```|~~~|[>|]|!\[|<|---|\*\*\*)/.test(s) && !/^\s*[-*+]\s/.test(s);
    });
    const heading = text.match(/^#\s+(.+)$/m)?.[1];
    if (paragraph || heading) return { description: (paragraph || heading)
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*`_]/g, '').replace(/\s+/g, ' ').trim(),
      descriptionSource: file };
  }
  return { description: '用途待补充：请先阅读项目 README，并核对本地目录和 GitHub 地址后再更新。',
    descriptionSource: 'placeholder' };
}

export class RepositoryMemory {
  constructor(stateDir, sanitize = value => String(value ?? '')) {
    this.file = path.join(stateDir, 'repositories.json');
    this.sanitize = value => redactSecrets(sanitize(String(value ?? '')))
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  }

  _read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.items) || data.items.some(item =>
        !item || githubRepository(item.repoWebUrl)?.id !== item.id ||
        typeof item.description !== 'string' || typeof item.name !== 'string' ||
        !Number.isFinite(Date.parse(item.lastUploadedAt)) ||
        !Array.isArray(item.localPaths) || item.localPaths.some(p => typeof p !== 'string' || !path.isAbsolute(p))))
        throw new Error('仓库记忆文件格式无效');
      return data;
    } catch (err) {
      if (err.code === 'ENOENT') return { version: 1, items: [] };
      throw new Error(`无法读取仓库记忆，请检查 repositories.json（不会覆盖原文件）：${err.message}`);
    }
  }

  _mutate(callback) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + 3000;
    let fd, temporary;
    const waitCell = new Int32Array(new SharedArrayBuffer(4));
    try {
      while (fd === undefined) {
        try { fd = fs.openSync(lock, 'wx', 0o600); }
        catch (err) {
          if (err.code !== 'EEXIST') throw err;
          try { if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.unlinkSync(lock); } catch {}
          if (Date.now() >= deadline) throw new Error('仓库记忆正在被另一进程更新，请稍后重试');
          Atomics.wait(waitCell, 0, 0, 20);
        }
      }
      const data = this._read();
      if (!callback(data)) return false;
      temporary = `${this.file}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temporary, this.file);
      return true;
    } finally {
      if (temporary) { try { fs.unlinkSync(temporary); } catch {} }
      if (fd !== undefined) { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch {} }
    }
  }

  importHistory(history) {
    const uploads = history.filter(item => item?.ok === true && item.status === 'success' &&
      !item.dryRun && !item.queued && !item.alreadyUpToDate && githubRepository(item.remoteUrl || item.repoWebUrl) &&
      typeof item.path === 'string' && path.isAbsolute(item.path) && Number.isFinite(Date.parse(item.timestamp)))
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if (!uploads.length) return false;
    const current = this._read().items;
    if (uploads.every(upload => {
      const repo = githubRepository(upload.remoteUrl || upload.repoWebUrl);
      const item = current.find(x => x.id === repo.id);
      return item && Date.parse(upload.timestamp) <= Date.parse(item.lastUploadedAt);
    })) return false;
    // Older history cannot restore a path intentionally removed from a saved mapping.
    return this._mutate(data => {
      let changed = false;
      for (const upload of uploads) {
        const repo = githubRepository(upload.remoteUrl || upload.repoWebUrl);
        let item = data.items.find(x => x.id === repo.id);
        if (item && Date.parse(upload.timestamp) <= Date.parse(item.lastUploadedAt)) continue;
        if (!item) {
          item = { ...repo, name: repo.fullName.split('/')[1], localPaths: [],
            firstUploadedAt: upload.timestamp, ...inferRepositoryDescription(upload.path) };
          data.items.push(item);
        }
        if (upload.repositoryDescription && !['user', 'provided'].includes(item.descriptionSource)) {
          item.description = upload.repositoryDescription;
          item.descriptionSource = 'provided';
        }
        item.description = this.sanitize(item.description).replace(/\s+/g, ' ').slice(0, 1200);
        if (!item.localPaths.some(p => repositoryPathKey(p) === repositoryPathKey(upload.path)))
          item.localPaths.push(path.resolve(upload.path));
        Object.assign(item, { lastUploadedAt: upload.timestamp, lastBranch: this.sanitize(upload.branch),
          lastCommitHash: this.sanitize(upload.commitFullHash || upload.commitHash),
          updatedAt: upload.timestamp });
        changed = true;
      }
      return changed;
    });
  }

  list({ query = '', path: repoPath = '' } = {}) {
    let items = this._read().items;
    if (repoPath) {
      const key = repositoryPathKey(repoPath);
      items = items.filter(item => item.localPaths.some(p => {
        const base = repositoryPathKey(p);
        const rel = path.relative(base, key);
        return !rel || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
      }));
    }
    const q = String(query).trim().toLocaleLowerCase();
    if (q) items = items.filter(item => [item.fullName, item.name, item.description, ...item.localPaths]
      .join('\n').toLocaleLowerCase().includes(q));
    return JSON.parse(JSON.stringify(items.sort((a, b) => String(b.lastUploadedAt).localeCompare(a.lastUploadedAt))));
  }

  match(repoPath, remoteUrl) {
    const repo = githubRepository(remoteUrl);
    const items = this.list();
    const key = repositoryPathKey(repoPath);
    const pathMatches = items.filter(x => x.localPaths.some(p => repositoryPathKey(p) === key));
    const repository = items.find(x => x.id === repo?.id) || null;
    const conflict = pathMatches.length > 0 && !pathMatches.some(x => x.id === repo?.id);
    return { status: conflict ? 'remote-mismatch' : repository ?
      (pathMatches.length ? 'matched' : 'known-remote') : 'unrecorded',
      repository, pathMatches,
      warning: conflict ? '本地目录的历史仓库与当前推送目标不一致；请先核对用途说明、目录和远程地址，不能猜测或自动改绑。' : '' };
  }

  update({ repoUrl, name, description, localPaths }) {
    const repo = githubRepository(repoUrl);
    if (!repo) throw new Error('请提供有效的 GitHub 仓库地址');
    if (description !== undefined && (typeof description !== 'string' || !description.trim() || description.length > 1200))
      throw new Error('用途说明必须为 1–1200 字的非空文本');
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 120))
      throw new Error('仓库别名必须为 1–120 字的非空文本');
    if (localPaths !== undefined && (!Array.isArray(localPaths) || localPaths.length > 100 ||
        localPaths.some(p => typeof p !== 'string' || !p.trim() || !path.isAbsolute(p) || /[\x00-\x1f]/.test(p))))
      throw new Error('本地目录必须是绝对路径数组（最多 100 个）；修改映射不会移动文件或修改 Git 远程');
    this._mutate(data => {
      const item = data.items.find(x => x.id === repo.id);
      if (!item) throw new Error('未找到已成功上传的仓库；不能把失败或排队记录标记为已上传');
      if (name !== undefined) item.name = this.sanitize(name).trim();
      if (description !== undefined) { item.description = this.sanitize(description).trim(); item.descriptionSource = 'user'; }
      if (localPaths !== undefined) item.localPaths = [...new Map(localPaths.map(p =>
        [repositoryPathKey(p), path.resolve(p)])).values()];
      item.updatedAt = new Date().toISOString();
      return true;
    });
    return this.list().find(x => x.id === repo.id);
  }
}
