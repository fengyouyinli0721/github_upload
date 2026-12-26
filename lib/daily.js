import fs from 'node:fs';
import path from 'node:path';

/**
 * Format a Date as local calendar day `YYYY-MM-DD`.
 *
 * @param {Date | number | string} [value]
 * @returns {string}
 */
export function toLocalDateKey(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Add days to a `YYYY-MM-DD` local calendar day key.
 *
 * @param {string} dateKey
 * @param {number} [days=1]
 * @returns {string}
 */
export function addDaysToDateKey(dateKey, days = 1) {
  const match = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const base = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date();
  base.setDate(base.getDate() + (Number.isFinite(days) ? Math.trunc(days) : 1));
  return toLocalDateKey(base);
}

// Git records both the timestamp and its offset. UTC ISO strings alone can
// put a local 00:01 upload on the previous day on the profile calendar.
export function commitClock(now) {
  const offset = -now.getTimezoneOffset();
  const pad = n => String(Math.floor(Math.abs(n))).padStart(2, '0');
  const zone = `${offset < 0 ? '-' : '+'}${pad(offset / 60)}${pad(offset % 60)}`;
  const when = `${Math.floor(now.getTime() / 1000)} ${zone}`;
  return { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
}

// Preserve the original commit and its author. A snapshot references exactly
// the approved tree, never the index, HEAD of another branch or working files.
export async function prepareTip(git, hash, now, { daily, fallback = false }) {
  const [date, tree] = (await git(['show', '-s', '--format=%aI%n%T', hash])).split(/\r?\n/);
  const authorDate = date.slice(0, 10);
  const today = toLocalDateKey(now);
  if (!fallback && (!daily || authorDate === today)) return { hash, authorDate };
  const message = `chore: daily code snapshot ${today} (${hash.slice(0, 7)})`;
  const tip = await git(['commit-tree', tree, '-p', hash, '-m', message], { env: commitClock(now) });
  return { hash: tip, authorDate: today, snapshotOf: hash, message };
}

// Serialize the quota check through the success record, including when DSH
// and the standalone scheduler wake up at the same time.
export function tryUploadLock(stateDir) {
  const file = path.join(stateDir, 'upload.lock');
  try {
    fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    try {
      const owner = Number(fs.readFileSync(file, 'utf8'));
      if (owner > 0) process.kill(owner, 0);
      else if (Date.now() - fs.statSync(file).mtimeMs > 30000) fs.unlinkSync(file);
    } catch (check) {
      if (check.code === 'ESRCH') {
        try { fs.unlinkSync(file); } catch { /* another worker cleaned up */ }
      }
    }
    return null;
  }
  return () => { try { fs.unlinkSync(file); } catch { /* already released */ } };
}

// These are delivery signals, not a claim to have read the GitHub profile.
export function dailyCalendar(history, today, length = 14) {
  const days = new Map();
  for (const entry of history) {
    if (!entry.timestamp || entry.dryRun) continue;
    const key = toLocalDateKey(entry.timestamp);
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(entry);
  }
  const oldest = [...days.keys()].sort()[0] || today;
  return Array.from({ length }, (_, i) => {
    const date = addDaysToDateKey(today, i - length + 1);
    const entries = days.get(date) || [];
    const pushes = entries.filter(x => x.ok && x.status === 'success' && !x.alreadyUpToDate);
    const failures = entries.filter(x => ['failed', 'blocked'].includes(x.status));
    const issue = failures[0]?.hint || failures[0]?.error || (failures.length ? '推送失败' : '');
    const good = pushes.find(x => x.authorDate === date && x.defaultBranchMatch !== false);
    let status = 'pending';
    let reason = '今天尚未上传';
    if (good) {
      status = 'success';
      reason = `${good.commitHash} · ${good.snapshotOf ? '当天快照' : '当天提交'}已上传`;
      if (issue) reason += `；当日也有失败：${issue}`;
    } else if (pushes.length) {
      const last = pushes[0];
      status = last.authorDate ? 'error' : 'unknown';
      reason = last.defaultBranchMatch === false ? '已推送到非默认分支，贡献待合并' :
        last.authorDate ? `已推送，但提交作者日期为 ${last.authorDate}` : '已推送，旧记录缺少作者日期';
    } else if (issue || (date < today && date >= oldest)) {
      status = 'error';
      reason = issue || '当日没有成功上传记录';
    } else if (entries.some(x => x.status === 'verifying')) {
      reason = '等待 Git 确认上传结果';
    } else if (date < oldest) {
      status = 'unknown';
      reason = '暂无历史记录';
    }
    return { date, status, reason, failures: failures.length };
  });
}
