const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { extractVersionFromMessages, extractVersionFromText, normalizeVersion } = require('./update-catalog.cjs');

const root = path.resolve(__dirname, '..');
const catalogUploadPaths = ['uploads/songlist.json', 'uploads/packlist.json'];

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function isValidCommit(ref, cwd) {
  if (!ref || /^0+$/.test(ref)) return false;
  try {
    execFileSync('git', ['cat-file', '-e', `${ref}^{commit}`], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function hasSecondParent(cwd) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'HEAD^2'], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function readCommitMessages(range, cwd) {
  return git(['log', '--format=%B%x00', range], cwd)
    .split('\0')
    .map(message => message.trim())
    .filter(Boolean);
}

function resolveViewerVersion({
  eventName,
  inputVersion,
  before,
  prTitle,
  prBaseSha,
  prHeadSha,
  cwd = root
} = {}) {
  if (eventName === 'workflow_dispatch') {
    if (typeof inputVersion === 'string' && inputVersion.trim()) {
      return {
        version: normalizeVersion(inputVersion),
        source: 'workflow_dispatch',
        songlistChanged: false
      };
    }
    return { version: undefined, source: 'none', songlistChanged: false };
  }

  if (eventName === 'push') {
    if (isValidCommit(before, cwd)) {
      const changed = git(['diff', '--name-only', before, 'HEAD', '--', ...catalogUploadPaths], cwd).trim();
      if (!changed) return { version: undefined, source: 'unchanged', songlistChanged: false };
      const version = extractVersionFromMessages(readCommitMessages(`${before}..HEAD`, cwd));
      return { version, source: version ? 'commit' : 'missing', songlistChanged: true };
    }
    const changed = git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD', '--', ...catalogUploadPaths], cwd).trim();
    if (!changed) return { version: undefined, source: 'unchanged', songlistChanged: false };
    const version = extractVersionFromText(git(['log', '-1', '--format=%B', 'HEAD'], cwd));
    return { version, source: version ? 'commit' : 'missing', songlistChanged: true };
  }

  if (eventName === 'pull_request') {
    let changed;
    let commitMessages;
    if (hasSecondParent(cwd)) {
      changed = git(['diff', '--name-only', 'HEAD^1', 'HEAD', '--', ...catalogUploadPaths], cwd).trim();
      commitMessages = readCommitMessages('HEAD^1..HEAD^2', cwd);
    } else if (isValidCommit(prBaseSha, cwd) && isValidCommit(prHeadSha, cwd)) {
      changed = git(['diff', '--name-only', prBaseSha, prHeadSha, '--', ...catalogUploadPaths], cwd).trim();
      commitMessages = readCommitMessages(`${prBaseSha}..${prHeadSha}`, cwd);
    } else {
      changed = git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD', '--', ...catalogUploadPaths], cwd).trim();
      commitMessages = [git(['log', '-1', '--format=%B', 'HEAD'], cwd).trim()].filter(Boolean);
    }
    if (!changed) return { version: undefined, source: 'unchanged', songlistChanged: false };
    const messages = typeof prTitle === 'string' && prTitle.trim()
      ? [prTitle, ...commitMessages]
      : commitMessages;
    const version = extractVersionFromMessages(messages);
    return { version, source: version ? 'pull_request' : 'missing', songlistChanged: true };
  }

  return { version: undefined, source: 'none', songlistChanged: false };
}

if (require.main === module) {
  try {
    const result = resolveViewerVersion({
      eventName: process.env.EVENT_NAME,
      inputVersion: process.env.INPUT_VERSION,
      before: process.env.BEFORE,
      prTitle: process.env.PR_TITLE,
      prBaseSha: process.env.PR_BASE_SHA,
      prHeadSha: process.env.PR_HEAD_SHA
    });
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${result.version || ''}\n`);
    }
    if (result.version) {
      console.log(`Resolved viewer version ${result.version} (${result.source}).`);
    } else if (result.songlistChanged) {
      console.log('::warning::Catalog upload files changed, but no Arcaea version (e.g. v7.3.10) was found in the commit message or pull request title. Keeping the existing viewer version; pass the version input in workflow_dispatch to update it.');
    } else {
      console.log(`Keeping existing viewer version (${result.source}).`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { catalogUploadPaths, resolveViewerVersion };
