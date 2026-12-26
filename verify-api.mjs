import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRequest } from './api.mjs';
import catalog from './songlist.json' with { type: 'json' };
import songDifficulties from './song-difficulties.json' with { type: 'json' };
import catalogUpdater from './scripts/update-catalog.cjs';
import versionResolver from './scripts/resolve-viewer-version.cjs';

const endpoint = 'https://example.com/api/recommendations';
const cli = fileURLToPath(new URL('./aichan-recommend.js', import.meta.url));
const cliResult = point => JSON.parse(execFileSync(process.execPath, [cli, '--date', point], { encoding: 'utf8' }));
const before = '2026-11-18T04:59:59.999+09:00';
const after = '2026-11-18T05:00:00.000+09:00';
const viewer = readFileSync(new URL('./docs/index.html', import.meta.url), 'utf8');
const viewerCatalog = catalogUpdater.readViewerCatalog(viewer);
const { version: viewerVersion, songs: viewerSongs, metadata: viewerMetadata } = viewerCatalog;
assert.match(viewerVersion, catalogUpdater.versionPattern);
assert.ok(viewer.includes('id="viewer-version"'));
assert.ok(viewer.includes('id="viewer-notice"'));
const strippedViewer = viewer.replace(/<script type="application\/octet-stream" id="viewer-[^"]+">[0-9a-f]+<\/script>/g, '');
assert.equal(strippedViewer.includes('7.3.0'), false, 'Viewer HTML must not hardcode 7.3.0');
assert.equal(strippedViewer.includes(viewerVersion), false, `Viewer HTML must not hardcode ${viewerVersion}`);
const payloadMatch = viewer.match(/<script type="application\/octet-stream" id="viewer-payload">([0-9a-f]+)<\/script>/);
assert.ok(payloadMatch, 'Expected viewer payload block');
const payloadBytes = Buffer.from(payloadMatch[1], 'hex');
const payloadDecipher = createDecipheriv('aes-256-gcm', payloadBytes.subarray(0, 32), payloadBytes.subarray(32, 44));
payloadDecipher.setAuthTag(payloadBytes.subarray(-16));
const viewerPayload = Buffer.concat([payloadDecipher.update(payloadBytes.subarray(44, -16)), payloadDecipher.final()]).toString('utf8');
new Function('catalog', viewerPayload);
assert.equal(viewerPayload.includes('7.3.0'), false, 'Viewer payload must not hardcode 7.3.0');
assert.ok(viewerPayload.includes('catalog.version'));
assert.ok(viewerPayload.includes('viewer-version'));
assert.ok(viewerPayload.includes('viewer-notice'));
assert.equal(viewerPayload.split('"파트너 id 75 · skill_aichan · {version} 알고리즘과 곡 목록을 사용한 정적 재현입니다. 서버 시각 보정은 0으로 가정합니다. 게임 업데이트와 곡 등록 조건에 따라 실제 결과가 달라질 수 있습니다.":').length - 1, 3);
assert.equal(viewerPayload.split('"아이쨩 추천 곡 · Arcaea {version}":').length - 1, 3);
const loaderMatches = [...viewer.matchAll(/<script>([\s\S]*?)<\/script>/g)];
assert.equal(loaderMatches.length, 1, 'Expected one inline loader script');
const loaderHash = createHash('sha256').update(loaderMatches[0][1]).digest('base64');
const cspMatch = viewer.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
assert.ok(cspMatch && cspMatch[1].includes(`'sha256-${loaderHash}'`), 'CSP must match inline loader script hash');
assert.deepEqual(viewerSongs, catalog.songs);
assert.deepEqual(Object.keys(viewerMetadata).sort(), catalog.songs.map(song => song.id).sort());
const jackets = catalogUpdater.readSongJackets();
for (const { id, set, purchase } of catalog.songs) {
  assert.equal(viewerMetadata[id].jacket_hash, jackets.get(id), `Jacket hash for ${id}`);
  assert.equal(viewerMetadata[id].access, purchase === undefined ? undefined : purchase ? 'purchase' : 'free', `Access type for ${id}`);
  if (set) assert.equal(viewerMetadata[id].pack, catalog.packNames[set], `Pack name for ${id}`);
}
const labels = { 0: 'PST', 1: 'PRS', 2: 'FTR', 3: 'BYD', 4: 'ETR' };
const order = [0, 1, 2, 4, 3];
const expectedDifficulties = Object.fromEntries(catalog.songs.map(({ id }) => [id,
  [...viewerMetadata[id].difficulties].sort((a, b) => order.indexOf(a.ratingClass) - order.indexOf(b.ratingClass))
  .map(({ ratingClass, ratingClassAlias, rating, ratingPlus }) => ({
    difficulty: ratingClass === 3 && ratingClassAlias === 1 ? 'INS' : labels[ratingClass],
    level: `${rating}${ratingPlus ? '+' : ''}`
  }))
]));
assert.deepEqual(songDifficulties, expectedDifficulties);
const fixtures = [
  ['', before, cliResult(before)],
  ['', after, cliResult(after)],
  ['?date=2026-11-18', before, cliResult(after)],
  ['?seed=20775', before, cliResult(after)]
];

for (const [query, clock, expected] of fixtures) {
  const response = handleRequest(new Request(endpoint + query), Date.parse(clock));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/json\b/);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const json = await response.json();
  const songs = json.songs.map(({ difficulties, ...song }) => {
    assert.deepEqual(difficulties, expectedDifficulties[song.id]);
    return song;
  });
  assert.deepEqual({ ...json, songs }, expected);
}

for (const query of [
  '?date=2026-02-29', '?date=2026-11-31', '?date=2026-11-8', '?date=', '?date=2020-01-01',
  '?seed=', '?seed=2e5', '?seed=20775.0', '?seed=20399', '?seed=10000001',
  '?seed=20775&seed=20776', '?date=2026-11-18&date=2026-11-18', '?date=2026-11-18&seed=20775', '?day=1'
]) {
  const response = handleRequest(new Request(endpoint + query));
  assert.equal(response.status, 400, query);
  assert.equal(typeof (await response.json()).error, 'string');
}

const wrongMethod = handleRequest(new Request(endpoint, { method: 'POST' }));
assert.equal(wrongMethod.status, 405);
assert.equal(wrongMethod.headers.get('allow'), 'GET');
assert.equal(handleRequest(new Request('https://example.com/')).status, 404);

// Version normalization and message extraction
assert.equal(catalogUpdater.normalizeVersion('7.3.10'), '7.3.10');
assert.equal(catalogUpdater.normalizeVersion('v7.3.10'), '7.3.10');
assert.equal(catalogUpdater.normalizeVersion('V7.3.10C'), '7.3.10c');
assert.equal(catalogUpdater.normalizeVersion('7.4'), '7.4');
for (const invalid of ['', 'v2', '2026.12.24', '10.0.0.1', '7.3.10!']) {
  assert.throws(() => catalogUpdater.normalizeVersion(invalid), `Expected invalid version: ${invalid}`);
}
for (const [message, expected] of [
  ['v7.3.10 update', '7.3.10'],
  ['v7.3.10c 업데이트', '7.3.10c'],
  ['v7.3.10으로 업데이트', '7.3.10'],
  ['Arcaea 7.4.0 update', '7.4.0'],
  ['7.3.10 update', '7.3.10'],
  ['Merge pull request #5 from chogang/update\n\nv7.4.0 update', '7.4.0'],
  ['Update 7.4.0\n\nBased on Arcaea 7.3.0', '7.4.0'],
  ['Update generated song catalog', undefined],
  ['Fix 2026.12.24 date', undefined],
  ['Support v2 share card', undefined],
  ['10.0.0.1', undefined]
]) {
  assert.equal(catalogUpdater.extractVersionFromText(message), expected, JSON.stringify(message));
}
assert.equal(catalogUpdater.extractVersionFromMessages(['chore: misc', 'v7.4.2 update']), '7.4.2');
assert.equal(catalogUpdater.extractVersionFromMessages(['chore: misc', 'no version here']), undefined);

// Temp directory tests for updateViewerVersion, refreshJackets, and updateCatalog
const repoRoot = fileURLToPath(new URL('.', import.meta.url));
const updaterTemp = mkdtempSync(join(tmpdir(), 'aichan-updater-'));
try {
  mkdirSync(join(updaterTemp, 'docs'));
  for (const rel of ['docs/index.html', 'songlist.json', 'song-difficulties.json', 'song-jackets.json']) {
    cpSync(join(repoRoot, rel), join(updaterTemp, rel));
  }
  const sameVersion = catalogUpdater.updateViewerVersion(viewerVersion, false, updaterTemp);
  assert.deepEqual(sameVersion.files, []);

  const updatedVer = catalogUpdater.updateViewerVersion('v7.4.0', false, updaterTemp);
  assert.deepEqual(updatedVer.files, ['docs/index.html']);
  const afterVer = catalogUpdater.readViewerCatalog(readFileSync(join(updaterTemp, 'docs/index.html'), 'utf8'));
  assert.equal(afterVer.version, '7.4.0');
  assert.deepEqual(afterVer.songs, viewerSongs);
  assert.deepEqual(afterVer.metadata, viewerMetadata);

  const afterJackets = catalogUpdater.refreshJackets(false, updaterTemp);
  assert.equal(afterJackets.version, '7.4.0');
  assert.deepEqual(afterJackets.files, []);

  const uploadPath = join(repoRoot, 'uploads/songlist.json');
  const keepVer = catalogUpdater.updateCatalog(uploadPath, undefined, false, updaterTemp);
  assert.equal(keepVer.version, '7.4.0');
  assert.deepEqual(keepVer.files, []);

  const bumpVer = catalogUpdater.updateCatalog(uploadPath, undefined, false, updaterTemp, 'v7.4.1');
  assert.equal(bumpVer.version, '7.4.1');
  assert.deepEqual(bumpVer.files, ['docs/index.html']);
  assert.equal(catalogUpdater.readViewerCatalog(readFileSync(join(updaterTemp, 'docs/index.html'), 'utf8')).version, '7.4.1');
} finally {
  rmSync(updaterTemp, { recursive: true, force: true });
}

// Temp git repository tests for resolveViewerVersion
assert.deepEqual(versionResolver.resolveViewerVersion({ eventName: 'workflow_dispatch', inputVersion: 'v7.4.0' }), {
  version: '7.4.0', source: 'workflow_dispatch', songlistChanged: false
});
assert.deepEqual(versionResolver.resolveViewerVersion({ eventName: 'workflow_dispatch', inputVersion: '  ' }), {
  version: undefined, source: 'none', songlistChanged: false
});
assert.throws(() => versionResolver.resolveViewerVersion({ eventName: 'workflow_dispatch', inputVersion: 'invalid' }));
assert.deepEqual(versionResolver.resolveViewerVersion({ eventName: 'schedule' }), {
  version: undefined, source: 'none', songlistChanged: false
});

const gitTemp = mkdtempSync(join(tmpdir(), 'aichan-resolver-'));
try {
  const runGit = (...args) => execFileSync('git', args, { cwd: gitTemp, encoding: 'utf8' }).trim();
  runGit('init', '-b', 'main');
  runGit('config', 'user.name', 'Test');
  runGit('config', 'user.email', 'test@example.com');
  mkdirSync(join(gitTemp, 'uploads'));
  writeFileSync(join(gitTemp, 'uploads/songlist.json'), '{"songs":[]}\n');
  runGit('add', '.');
  runGit('commit', '-m', 'Initial commit');
  const baseSha = runGit('rev-parse', 'HEAD');

  writeFileSync(join(gitTemp, 'other.txt'), 'bump\n');
  runGit('add', '.');
  runGit('commit', '-m', 'Bump wrangler to 4.92.0');
  const nonCatalogSha = runGit('rev-parse', 'HEAD');
  assert.deepEqual(versionResolver.resolveViewerVersion({ eventName: 'push', before: baseSha, cwd: gitTemp }), {
    version: undefined, source: 'unchanged', songlistChanged: false
  });

  writeFileSync(join(gitTemp, 'uploads/songlist.json'), '{"songs":[1]}\n');
  runGit('add', '.');
  runGit('commit', '-m', 'v7.4.0 update');
  const catalogSha = runGit('rev-parse', 'HEAD');
  assert.deepEqual(versionResolver.resolveViewerVersion({ eventName: 'push', before: nonCatalogSha, cwd: gitTemp }), {
    version: '7.4.0', source: 'commit', songlistChanged: true
  });

  assert.deepEqual(versionResolver.resolveViewerVersion({
    eventName: 'pull_request',
    prTitle: 'v7.4.1 update',
    prBaseSha: nonCatalogSha,
    prHeadSha: catalogSha,
    cwd: gitTemp
  }), {
    version: '7.4.1', source: 'pull_request', songlistChanged: true
  });
} finally {
  rmSync(gitTemp, { recursive: true, force: true });
}

console.log('Verified CLI fields, viewer single version, metadata and difficulties, daily boundary, deterministic inputs, HTTP errors, version extraction, and git resolution.');
