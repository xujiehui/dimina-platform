const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const upstream = require('../upstream.json');
const { patchAndroidMenuGeometry, patchAndroidNavigationBar, patchAndroidMenuGeometryTest } = require('./android-navigation-style.cjs');

const manifestFilename = 'dimina-navigation-source.json';
const ownerFilename = '.dimina-navigation-owner.json';
const navigationRevision = 'wechat-v1';
const nativeRoots = [
  'android/build.gradle.kts', 'android/settings.gradle.kts', 'android/gradle.properties',
  'android/gradlew', 'android/gradlew.bat', 'android/gradle', 'android/dimina', 'android/engine_qjs',
  'cmake', 'native', 'third_party', 'shared/jssdk',
];
const generatedDirectories = [
  'android/.gradle', 'android/.kotlin', 'android/build',
  ...['dimina', 'engine_qjs'].flatMap(moduleName =>
    ['build', '.cxx', '.externalNativeBuild'].map(directory => `android/${moduleName}/${directory}`)),
  'android/dimina/src/androidTest/assets/generated',
];
const navigationPatches = new Map([
  ['android/dimina/src/main/kotlin/com/didi/dimina/common/MenuButtonGeometry.kt', patchAndroidMenuGeometry],
  ['android/dimina/src/main/kotlin/com/didi/dimina/ui/container/DiminaActivity.kt', patchAndroidNavigationBar],
  ['android/dimina/src/test/java/com/didi/dimina/common/MenuButtonGeometryTest.kt', patchAndroidMenuGeometryTest],
]);

function requireCondition(condition, message) {
  if (!condition) throw new Error(`[Dimina Android SDK] ${message}`);
}

function sha256(contents) { return createHash('sha256').update(contents).digest('hex'); }
function gitBlob(contents) { return createHash('sha1').update(`blob ${contents.length}\0`).update(contents).digest('hex'); }
function containsPath(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}
function isInputPath(filename) {
  return typeof filename === 'string' && !/[\\:\0\r\n]/.test(filename) && !path.isAbsolute(filename) &&
    filename.split('/').every(segment => segment && segment !== '.' && segment !== '..') &&
    (nativeRoots.some(root => filename === root || filename.startsWith(`${root}/`)) || /^(LICENSE|NOTICE)([._-][^/]*)?$/.test(filename));
}

async function inspectPath(filename) {
  try { return await fs.lstat(filename); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function checkDirectories(directory, create = false) {
  let current = path.parse(directory).root;
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (create && !await inspectPath(current)) {
      try { await fs.mkdir(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const metadata = await fs.lstat(current);
    requireCondition(metadata.isDirectory() && !metadata.isSymbolicLink(), `Refusing non-directory or symlink: ${current}`);
  }
}

async function readPlainFile(root, filename) {
  requireCondition(typeof filename === 'string' && !/[\\:\0\r\n]/.test(filename) &&
    filename.split('/').every(segment => segment && segment !== '.' && segment !== '..'), 'Invalid SDK input path.');
  const fullPath = path.join(root, filename);
  requireCondition(containsPath(root, fullPath), 'SDK input escaped its source directory.');
  await checkDirectories(path.dirname(fullPath));
  const metadata = await fs.lstat(fullPath);
  requireCondition(metadata.isFile() && !metadata.isSymbolicLink() && metadata.size <= 64 * 1024 * 1024,
    `Expected a bounded regular SDK file: ${filename}`);
  return fs.readFile(fullPath);
}

function runGit(sourceRoot, argumentsList, encoding = 'utf8') {
  return execFileSync('git', ['-C', sourceRoot, ...argumentsList], {
    encoding, timeout: 60_000, maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function readSourcePlan(sourceRoot) {
  const api34Record = await inspectPath(path.join(sourceRoot, 'dimina-api34-source.json'));
  if (api34Record) {
    const recordContents = await readPlainFile(sourceRoot, 'dimina-api34-source.json');
    const record = JSON.parse(recordContents);
    requireCondition(record.schemaVersion === 1 && record.upstream?.commit === upstream.commit &&
      record.versionLock?.upstreamCommit === upstream.commit && record.versionLock?.compileSdk?.compatible === 34 &&
      record.versionLock?.versions?.kotlin?.compatible === '2.0.21' && record.inputs && typeof record.inputs === 'object',
    'Invalid pinned API 34 compatibility source record.');
    const entries = Object.entries(record.inputs).map(([filename, input]) => {
      requireCondition(isInputPath(filename) && /^[a-f0-9]{64}$/.test(input?.sha256) &&
        ['100644', '100755'].includes(input.mode), `Invalid API 34 input: ${filename}`);
      return { filename, sha256: input.sha256, mode: input.mode };
    });
    return {
      entries, base: { kind: 'api34', compileSdk: 34, kotlinVersion: '2.0.21', sha256: sha256(recordContents) },
      read: filename => readPlainFile(sourceRoot, filename),
    };
  }
  requireCondition(runGit(sourceRoot, ['rev-parse', 'HEAD']).trim() === upstream.commit,
    `Source HEAD must match ${upstream.commit}. No SDK is downloaded automatically.`);
  requireCondition(await fs.realpath(runGit(sourceRoot, ['rev-parse', '--show-toplevel']).trim()) === sourceRoot,
    'The source must be the pinned SDK repository root.');
  const rootNames = runGit(sourceRoot, ['ls-tree', '-z', '--name-only', upstream.commit]).split('\0');
  const licenses = rootNames.filter(filename => /^(LICENSE|NOTICE)([._-][^/]*)?$/.test(filename));
  requireCondition(licenses.includes('LICENSE'), 'Pinned upstream LICENSE is missing.');
  const archiveRoots = [...nativeRoots, ...licenses];
  const tree = runGit(sourceRoot, ['ls-tree', '-r', '-z', upstream.commit, '--', ...archiveRoots]);
  const entries = tree.split('\0').filter(Boolean).map(entry => {
    const [header, filename] = entry.split('\t');
    const [mode, type, objectId] = header.split(' ');
    requireCondition(isInputPath(filename) && type === 'blob' && ['100644', '100755'].includes(mode),
      `Unsupported pinned SDK input: ${filename}`);
    return { filename, mode, objectId };
  });
  return {
    entries, archiveRoots,
    base: { kind: 'upstream', compileSdk: 35, kotlinVersion: upstream.android.minimumKotlinCompilerVersion, sha256: sha256(tree) },
    read: async filename => Buffer.from(runGit(sourceRoot, ['show', `${upstream.commit}:${filename}`], null)),
  };
}

async function inspectOutput(sourceRoot, expectedInputs) {
  const inputs = {};
  for (const [filename, expected] of Object.entries(expectedInputs)) {
    const contents = await readPlainFile(sourceRoot, filename);
    requireCondition(sha256(contents) === expected.sha256, `Prepared SDK input changed; refusing to overwrite: ${filename}`);
    const metadata = await fs.lstat(path.join(sourceRoot, filename));
    requireCondition(process.platform === 'win32' || Boolean(metadata.mode & 0o111) === (expected.mode === '100755'),
      `Prepared SDK executable mode changed: ${filename}`);
    inputs[filename] = expected;
  }
  const generatedAssets = Object.fromEntries(Object.entries(expectedInputs)
    .filter(([filename]) => filename.startsWith('shared/jssdk/'))
    .map(([filename, input]) => [filename.replace('shared/jssdk/', 'android/dimina/src/main/assets/jssdk/'), input]));
  const allowedFiles = new Set([...Object.keys(inputs), ...Object.keys(generatedAssets), ownerFilename, manifestFilename, 'android/local.properties']);
  const allowedDirectories = new Set(generatedDirectories);
  for (const filename of [...allowedFiles, ...generatedDirectories]) {
    const segments = filename.split('/');
    while (segments.length > 1) { segments.pop(); allowedDirectories.add(segments.join('/')); }
  }
  async function visit(relativeDirectory = '') {
    for (const entry of await fs.readdir(path.join(sourceRoot, relativeDirectory), { withFileTypes: true })) {
      const filename = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      requireCondition(!entry.isSymbolicLink(), `Refusing symlinked SDK input: ${filename}`);
      if (entry.isDirectory()) {
        requireCondition(allowedDirectories.has(filename), `Unexpected SDK input directory: ${filename}`);
        if (!generatedDirectories.includes(filename)) await visit(filename);
      } else {
        requireCondition(entry.isFile() && allowedFiles.has(filename), `Unexpected SDK input: ${filename}`);
        if (generatedAssets[filename]) requireCondition(sha256(await readPlainFile(sourceRoot, filename)) === generatedAssets[filename].sha256,
          `Generated JSSDK asset changed: ${filename}`);
      }
    }
  }
  await visit();
  return inputs;
}

async function prepareAndroidSdk({ sourcePath, destinationRoot, navigationStyle } = {}) {
  requireCondition(Number(process.versions.node.split('.')[0]) >= 18, 'Navigation SDK preparation requires Node 18+.');
  requireCondition(navigationStyle === 'wechat', 'Explicit navigationStyle: "wechat" is required. Default hosts keep the official SDK.');
  requireCondition(typeof sourcePath === 'string' && path.isAbsolute(sourcePath) &&
    typeof destinationRoot === 'string' && path.isAbsolute(destinationRoot), 'sourcePath and destinationRoot must be absolute paths.');
  const sourceRoot = path.resolve(sourcePath);
  const outputRoot = path.resolve(destinationRoot);
  await checkDirectories(sourceRoot);
  requireCondition(!containsPath(sourceRoot, outputRoot) && !containsPath(outputRoot, sourceRoot), 'Source and prepared output paths must not overlap.');
  const packageRoot = path.resolve(__dirname, '..');
  requireCondition(!containsPath(packageRoot, outputRoot), 'Do not generate the SDK inside the installed navigation package.');
  const plan = await readSourcePlan(sourceRoot);
  for (const requiredRoot of [...nativeRoots, 'LICENSE']) {
    requireCondition(plan.entries.some(entry => entry.filename === requiredRoot || entry.filename.startsWith(`${requiredRoot}/`)),
      `Incomplete native SDK source: ${requiredRoot}`);
  }
  const originals = new Map();
  for (const filename of [...navigationPatches.keys(), 'android/settings.gradle.kts']) {
    const entry = plan.entries.find(candidate => candidate.filename === filename);
    requireCondition(entry, `Missing pinned SDK input: ${filename}`);
    const contents = await plan.read(filename);
    requireCondition(entry.sha256 ? sha256(contents) === entry.sha256 : gitBlob(contents) === entry.objectId,
      `SDK source changed: ${filename}`);
    originals.set(filename, contents);
  }
  const patches = new Map([...navigationPatches].map(([filename, applyPatch]) =>
    [filename, Buffer.from(applyPatch(originals.get(filename).toString('utf8')))]));
  if (plan.base.kind === 'upstream') {
    const settings = originals.get('android/settings.gradle.kts').toString('utf8');
    for (const moduleName of ['app', 'map-amap']) requireCondition(settings.split(`include(":${moduleName}")\n`).length === 2,
      `Pinned Android settings changed: ${moduleName}`);
    patches.set('android/settings.gradle.kts', Buffer.from(settings.replace('include(":app")\n', '').replace('include(":map-amap")\n', '')));
  }
  const preparation = {
    scriptSha256: sha256(await fs.readFile(__filename)),
    navigationAdapterSha256: sha256(await fs.readFile(path.join(__dirname, 'android-navigation-style.cjs'))),
  };
  // Keep the existing bridge's API 34 source-build gate valid without changing that package.
  const versionLock = plan.base.kind === 'api34'
    ? { compileSdk: { compatible: 34 }, versions: { kotlin: { compatible: '2.0.21' } } }
    : undefined;
  const identity = sha256(JSON.stringify({ base: plan.base, preparation }));
  const target = path.join(outputRoot, `${upstream.commit}-${navigationRevision}-${identity.slice(0, 16)}`);
  const owner = { schemaVersion: 1, owner: 'dimina-wechat-navigation.prepare-android-sdk', identity };
  await checkDirectories(outputRoot, true);
  const existingTarget = await inspectPath(target);
  let inputs;
  if (existingTarget) {
    requireCondition(existingTarget.isDirectory() && !existingTarget.isSymbolicLink(), 'Refusing a symlinked or non-directory SDK output.');
    requireCondition(JSON.stringify(JSON.parse(await readPlainFile(target, ownerFilename))) === JSON.stringify(owner),
      'Refusing output without a matching navigation SDK owner marker.');
    const manifest = JSON.parse(await readPlainFile(target, manifestFilename));
    requireCondition(manifest.schemaVersion === 1 && manifest.kind === 'dimina-navigation-sdk' && manifest.navigationStyle === 'wechat' &&
      manifest.navigationRevision === navigationRevision && manifest.upstream?.commit === upstream.commit &&
      JSON.stringify(manifest.base) === JSON.stringify(plan.base) && JSON.stringify(manifest.preparation) === JSON.stringify(preparation) &&
      JSON.stringify(manifest.versionLock) === JSON.stringify(versionLock),
    'Prepared SDK metadata does not match its source and patch revision.');
    inputs = manifest.inputs;
    requireCondition(inputs && Object.keys(inputs).length === plan.entries.length, 'Prepared SDK input inventory changed.');
    for (const entry of plan.entries) {
      const expected = inputs[entry.filename];
      requireCondition(expected && expected.mode === entry.mode && /^[a-f0-9]{64}$/.test(expected.sha256), 'Invalid prepared SDK inventory.');
      const contents = patches.get(entry.filename) || (plan.archiveRoots
        ? await readPlainFile(target, entry.filename) : await plan.read(entry.filename));
      if (plan.archiveRoots && !patches.has(entry.filename)) requireCondition(gitBlob(contents) === entry.objectId,
        `Prepared SDK no longer matches its pinned Git object: ${entry.filename}`);
      requireCondition(sha256(contents) === expected.sha256, `Prepared SDK does not match pinned source: ${entry.filename}`);
    }
    await inspectOutput(target, inputs);
  } else {
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, ownerFilename), `${JSON.stringify(owner, null, 2)}\n`, { flag: 'wx' });
    // Retain an owned partial output on failure; never delete possible intervening user edits.
    if (plan.archiveRoots) {
      execFileSync('tar', ['-xf', '-', '-C', target], {
        input: runGit(sourceRoot, ['archive', '--format=tar', upstream.commit, '--', ...plan.archiveRoots], null),
        timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    inputs = {};
    for (const entry of plan.entries) {
      const original = plan.archiveRoots ? await readPlainFile(target, entry.filename) : await plan.read(entry.filename);
      requireCondition(entry.sha256 ? sha256(original) === entry.sha256 : gitBlob(original) === entry.objectId,
        `Pinned SDK source changed: ${entry.filename}`);
      const contents = patches.get(entry.filename) || original;
      const filename = path.join(target, entry.filename);
      await checkDirectories(path.dirname(filename), true);
      await fs.writeFile(filename, contents);
      await fs.chmod(filename, entry.mode === '100755' ? 0o755 : 0o644);
      inputs[entry.filename] = { sha256: sha256(contents), mode: entry.mode };
    }
    await inspectOutput(target, inputs);
    const manifest = {
      schemaVersion: 1, kind: 'dimina-navigation-sdk', navigationStyle, navigationRevision,
      upstream: { repository: upstream.repository, commit: upstream.commit }, base: plan.base, preparation,
      ...(versionLock ? { versionLock } : {}), inputs,
    };
    await fs.writeFile(path.join(target, manifestFilename), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  }
  return {
    sourceRoot: target, androidRoot: path.join(target, 'android'), manifestPath: path.join(target, manifestFilename),
    upstreamCommit: upstream.commit, compileSdk: plan.base.compileSdk, kotlinVersion: plan.base.kotlinVersion,
    reused: Boolean(existingTarget),
  };
}

module.exports = { prepareAndroidSdk };

if (require.main === module) {
  const argumentsList = process.argv.slice(2);
  if (argumentsList.length === 1 && ['--help', '-h'].includes(argumentsList[0])) {
    console.log('Usage: node scripts/prepare-android-sdk.cjs --source <absolute-pinned-sdk> --output-root <absolute-directory> --navigation-style wechat');
  } else {
    const options = {};
    const flags = { '--source': 'sourcePath', '--output-root': 'destinationRoot', '--navigation-style': 'navigationStyle' };
    try {
      for (let index = 0; index < argumentsList.length; index += 2) {
        const option = flags[argumentsList[index]];
        requireCondition(option && !options[option] && argumentsList[index + 1] && !argumentsList[index + 1].startsWith('--'), 'Invalid, duplicate or incomplete preparation option. Use --help.');
        options[option] = argumentsList[index + 1];
      }
      prepareAndroidSdk(options).then(result => console.log(JSON.stringify(result, null, 2)))
        .catch(error => { console.error(error.message); process.exitCode = 1; });
    } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
