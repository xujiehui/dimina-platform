const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const upstream = require('../upstream.json');
const { patchIosMenuGeometry, patchIosPageNavigation, patchIosCapsule } = require('./ios-navigation-style.cjs');

const manifestFilename = 'dimina-wechat-ios.json';
const ownerFilename = '.dimina-wechat-ios-owner.json';
const nativeRoots = ['Package.swift', 'iOS/dimina', 'third_party/wamr', 'native', 'shared/jssdk'];
const patches = new Map([
  ['iOS/dimina/DiminaKit/Container/Api/UI/MenuAPI.swift', patchIosMenuGeometry],
  ['iOS/dimina/DiminaKit/Container/DMPPageController.swift', patchIosPageNavigation],
  ['iOS/dimina/DiminaKit/Navigator/DMPNavigator.swift', patchIosCapsule],
]);

function requireCondition(condition, message) {
  if (!condition) throw new Error(`[Dimina WeChat iOS] ${message}`);
}
function sha256(contents) { return createHash('sha256').update(contents).digest('hex'); }
function gitBlob(contents) { return createHash('sha1').update(`blob ${contents.length}\0`).update(contents).digest('hex'); }
function containsPath(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}
async function inspectPath(filename) {
  try { return await fs.lstat(filename); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
async function checkDirectories(directory, create = false) {
  let current = path.parse(directory).root;
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (create && !await inspectPath(current)) {
      try { await fs.mkdir(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const metadata = await fs.lstat(current);
    requireCondition(metadata.isDirectory() && !metadata.isSymbolicLink(), `Refusing symlinked or non-directory path: ${current}`);
  }
}
function runGit(source, argumentsList, encoding = 'utf8') {
  return execFileSync('git', ['-C', source, ...argumentsList], {
    encoding, timeout: 60_000, maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
}
async function readPlainFile(root, filename) {
  requireCondition(typeof filename === 'string' && !/[\\:\0\r\n]/.test(filename) &&
    !path.isAbsolute(filename) && filename.split('/').every(segment => segment && segment !== '.' && segment !== '..'),
  'Unsafe SDK resource path.');
  const fullPath = path.join(root, filename);
  await checkDirectories(path.dirname(fullPath));
  const metadata = await fs.lstat(fullPath);
  requireCondition(metadata.isFile() && !metadata.isSymbolicLink() && metadata.size <= 64 * 1024 * 1024,
    `Expected a bounded regular SDK resource: ${filename}`);
  return fs.readFile(fullPath);
}

async function prepareIosSdk({ sourcePath, destinationRoot } = {}) {
  requireCondition(typeof sourcePath === 'string' && path.isAbsolute(sourcePath) &&
    typeof destinationRoot === 'string' && path.isAbsolute(destinationRoot), 'Use absolute sourcePath and destinationRoot.');
  const source = path.resolve(sourcePath);
  const output = path.resolve(destinationRoot);
  await checkDirectories(source);
  requireCondition(!containsPath(source, output) && !containsPath(output, source), 'SDK source and output must not overlap.');
  requireCondition(!containsPath(path.resolve(__dirname, '..'), output), 'Do not generate SDK inputs inside the installed enhancement package.');
  requireCondition(runGit(source, ['rev-parse', 'HEAD']).trim() === upstream.commit &&
    await fs.realpath(runGit(source, ['rev-parse', '--show-toplevel']).trim()) === source,
  `Expected the root of the pinned SDK Git repository ${upstream.commit}. No SDK is downloaded automatically.`);
  const rootNames = runGit(source, ['ls-tree', '-z', '--name-only', upstream.commit]).split('\0');
  const licenses = rootNames.filter(filename => /^(LICENSE|NOTICE)([._-][^/]*)?$/.test(filename));
  requireCondition(licenses.includes('LICENSE'), 'The upstream license must be retained.');
  const archiveRoots = [...nativeRoots, ...licenses];
  const tree = runGit(source, ['ls-tree', '-r', '-z', upstream.commit, '--', ...archiveRoots]);
  const entries = tree.split('\0').filter(Boolean).map(entry => {
    const [header, filename] = entry.split('\t');
    const [mode, type, objectId] = header.split(' ');
    requireCondition(type === 'blob' && ['100644', '100755'].includes(mode) &&
      !/[\\:\0\r\n]/.test(filename) && !path.isAbsolute(filename) &&
      filename.split('/').every(segment => segment && segment !== '.' && segment !== '..'), `Unsupported SDK input: ${filename}`);
    return { filename, mode, objectId };
  });
  for (const root of archiveRoots) requireCondition(entries.some(entry => entry.filename === root || entry.filename.startsWith(`${root}/`)),
    `Incomplete Swift package source: ${root}`);
  for (const filename of ['native/wasm/dimina_wasm.cpp', 'native/wasm/include/dimina_wasm.h', 'native/canvas/rle32.h']) {
    requireCondition(entries.some(entry => entry.filename === filename), `Missing source referenced by the Swift package bridge: ${filename}`);
  }
  const replacements = new Map();
  for (const [filename, applyPatch] of patches) {
    requireCondition(entries.some(entry => entry.filename === filename), `Missing pinned iOS navigation source: ${filename}`);
    replacements.set(filename, Buffer.from(applyPatch(runGit(source, ['show', `${upstream.commit}:${filename}`]))));
  }
  for (const filename of ['config.json', 'main.zip']) {
    const resourceSource = `shared/jssdk/${filename}`;
    const resourceDestination = `iOS/dimina/Resources/JsSdk.bundle/${filename}`;
    requireCondition(entries.some(entry => entry.filename === resourceSource), 'Missing shared JSSDK resource.');
    replacements.set(resourceDestination, runGit(source, ['show', `${upstream.commit}:${resourceSource}`], null));
  }
  const preparation = {
    sourceTreeSha256: sha256(tree), scriptSha256: sha256(await fs.readFile(__filename)),
    patchSha256: sha256(await fs.readFile(path.join(__dirname, 'ios-navigation-style.cjs'))),
  };
  const identity = sha256(JSON.stringify(preparation));
  const target = path.join(output, `${upstream.commit}-ios-wechat-v1-${identity.slice(0, 16)}`);
  const owner = { schemaVersion: 1, owner: 'dimina-wechat-navigation.ios', identity };
  await checkDirectories(output, true);
  const existing = await inspectPath(target);
  const expectedFiles = new Map(entries.map(entry => [entry.filename, entry]));
  for (const filename of replacements.keys()) if (!expectedFiles.has(filename)) expectedFiles.set(filename, { filename, mode: '100644' });
  if (existing) {
    requireCondition(existing.isDirectory() && !existing.isSymbolicLink(), 'Refusing unsafe SDK output.');
    requireCondition(JSON.stringify(JSON.parse(await readPlainFile(target, ownerFilename))) === JSON.stringify(owner),
      'Refusing an unowned or mismatched SDK directory.');
  } else {
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, ownerFilename), `${JSON.stringify(owner)}\n`, { flag: 'wx' });
    execFileSync('tar', ['-xf', '-', '-C', target], {
      input: runGit(source, ['archive', '--format=tar', upstream.commit, '--', ...archiveRoots], null),
      timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const [filename, contents] of replacements) {
      await checkDirectories(path.dirname(path.join(target, filename)), true);
      await fs.writeFile(path.join(target, filename), contents);
    }
    // The unchanged base Expo plugin consumes this provenance declaration; the full
    // patch inventory remains in our separate manifest and is never replaced by it.
    await fs.writeFile(path.join(target, 'dimina-source.json'), `${JSON.stringify({ formatVersion: 1, commit: upstream.commit })}\n`, { flag: 'wx' });
  }
  const inputs = {};
  for (const [filename, entry] of expectedFiles) {
    const contents = await readPlainFile(target, filename);
    const replacement = replacements.get(filename);
    requireCondition(replacement ? contents.equals(replacement) : gitBlob(contents) === entry.objectId,
      `Prepared iOS SDK changed; refusing to overwrite: ${filename}`);
    const metadata = await fs.lstat(path.join(target, filename));
    requireCondition(process.platform === 'win32' || Boolean(metadata.mode & 0o111) === (entry.mode === '100755'),
      `SDK executable mode changed: ${filename}`);
    inputs[filename] = { sha256: sha256(contents), mode: entry.mode };
  }
  const allowedFiles = new Set([...expectedFiles.keys(), manifestFilename, ownerFilename, 'dimina-source.json']);
  const allowedDirectories = new Set(['.build']);
  for (const filename of allowedFiles) {
    const segments = filename.split('/');
    while (segments.length > 1) { segments.pop(); allowedDirectories.add(segments.join('/')); }
  }
  async function inspectDirectory(relativeDirectory = '') {
    for (const entry of await fs.readdir(path.join(target, relativeDirectory), { withFileTypes: true })) {
      const filename = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      requireCondition(!entry.isSymbolicLink(), `Refusing symlinked SDK input: ${filename}`);
      if (entry.isDirectory()) {
        requireCondition(allowedDirectories.has(filename), `Unexpected SDK directory: ${filename}`);
        if (filename !== '.build') await inspectDirectory(filename);
      } else requireCondition(entry.isFile() && allowedFiles.has(filename), `Unexpected SDK input: ${filename}`);
    }
  }
  await inspectDirectory();
  const sourceRecord = JSON.parse(await readPlainFile(target, 'dimina-source.json'));
  requireCondition(sourceRecord.formatVersion === 1 && sourceRecord.commit === upstream.commit, 'Prepared iOS source record changed.');
  const manifest = { schemaVersion: 1, kind: 'dimina-wechat-ios-sdk', navigationRevision: 'wechat-v1',
    upstream: { repository: upstream.repository, commit: upstream.commit }, preparation, inputs };
  if (existing) requireCondition(JSON.stringify(JSON.parse(await readPlainFile(target, manifestFilename))) === JSON.stringify(manifest),
    'Prepared iOS SDK manifest changed.');
  else await fs.writeFile(path.join(target, manifestFilename), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  return { sourceRoot: target, manifestPath: path.join(target, manifestFilename), upstreamCommit: upstream.commit, reused: Boolean(existing) };
}

module.exports = { prepareIosSdk };
