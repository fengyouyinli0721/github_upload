---
name: dsh-github-autopush
description: Use after completing and validating code changes in a Git repository, or when the user asks whether an upload succeeded. Upload through the installed DSH GitHub AutoPush tool so Codex and DSH share one history.
---

# Codex and DSH shared GitHub uploads

When the user's standing instructions or current request call for uploading completed code, use the DSH AutoPush command below. It runs the same secret scan, commit, and push pipeline as DSH, labels the history entry `codex`, and writes it to the history DSH reads.

Resolve the installed command from the active DSH profile in PowerShell:

```powershell
$profileName = if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { 'desktop' }
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileDir = if ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { Join-Path $dshHome "profiles\$profileName" }
$uploader = Join-Path $profileDir 'node_modules\dsh-github-autopush\tools\codex-autopush.mjs'
```

If the installed command is missing and the current directory is the `dsh-github-autopush` source repository, use `tools\codex-autopush.mjs` from that repository. If neither exists, explain that the shared uploader is not installed and report any local Git status you can verify.

After the requested code changes pass their relevant checks, run:

```powershell
node $uploader --path '<repository path>'
```

Use the actual repository path. Add `--message '<short commit message>'` only when a suitable message is needed; the tool can generate one automatically. Use `--dry-run` only when the user asks for a preview. The command does not force-push and stops when its secret or large-file checks block the upload.

If the daily upload limit (default 1 push per day) has already been reached today, the tool commits locally and queues the repository for automatic upload on its planned date (possibly later than tomorrow) (`blockedBy: daily_limit`). Do not pass `--bypass-daily-limit` unless the user explicitly asks to push immediately despite the daily quota. To manually flush due queued uploads, run `node $uploader --flush-queue`.

Read the command output as the source of truth. In the final response, state clearly whether the result was uploaded, already matched GitHub, queued for the reported date due to the daily upload limit, or failed; include the commit hash, branch, repository, scheduled upload date if queued, and the plain-language cause and next step when available. Confirm that the output says the result was written to DSH history. Do not report a successful push from local commits alone.
