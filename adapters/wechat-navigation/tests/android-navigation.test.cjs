const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const test = require('node:test');
const upstream = require('../upstream.json');
const { prepareAndroidSdk } = require('../scripts/prepare-android-sdk.cjs');
const { patchAndroidNavigationBar } = require('../scripts/android-navigation-style.cjs');

async function writeFixtureFile(root, filename, contents) {
  const destination = path.join(root, filename);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, contents);
}

async function createFixture(context, kind = 'api34') {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'dimina-navigation-sdk-')));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, 'source');
  const activityPath = 'android/dimina/src/main/kotlin/com/didi/dimina/ui/container/DiminaActivity.kt';
  const geometryPath = 'android/dimina/src/main/kotlin/com/didi/dimina/common/MenuButtonGeometry.kt';
  const compileSdk = kind === 'api34' ? 34 : 35;
  const files = {
    LICENSE: 'Fixture Apache-2.0 notice\n',
    'android/build.gradle.kts': '// root build\n',
    'android/settings.gradle.kts': `rootProject.name = "Dimina"\n${kind === 'upstream' ? 'include(":app")\ninclude(":map-amap")\n' : ''}include(":dimina")\ninclude(":engine_qjs")\n`,
    'android/gradle.properties': 'android.useAndroidX=true\n',
    'android/gradlew': '#!/bin/sh\nexit 0\n',
    'android/gradlew.bat': '@echo off\n',
    'android/gradle/libs.versions.toml': `kotlin = "${kind === 'api34' ? '2.0.21' : '2.4.20'}"\n`,
    'android/dimina/build.gradle.kts': `android { compileSdk = ${compileSdk} }\n`,
    'android/engine_qjs/build.gradle.kts': '// engine unchanged\n',
    'android/engine_qjs/src/main/cpp/qjs.cpp': 'int originalEngine() { return 1; }\n',
    'native/bridge/bridge.cpp': '// original bridge\n',
    'cmake/DependencyVersions.cmake': '# pinned JNI dependencies\n',
    'third_party/quickjs/LICENSE': 'Fixture native engine license\n',
    'shared/jssdk/config.json': '{}',
    'shared/jssdk/main.zip': 'fixture JS SDK bytes',
    [activityPath]: await fs.readFile(path.join(__dirname, 'fixtures/android-navigation.kt'), 'utf8'),
    [geometryPath]: 'object MenuButtonLayout {\n    const val TRAILING_SPACING_DP = 10\n    const val NAVIGATION_BAR_CONTENT_HEIGHT_DP = 64\n}\n',
    'android/dimina/src/test/java/com/didi/dimina/common/MenuButtonGeometryTest.kt':
      'assertEquals(399, rect.right)\nassertEquals(312, rect.left)\nassertEquals(64, rect.top)\n',
  };
  for (const [filename, contents] of Object.entries(files)) await writeFixtureFile(sourcePath, filename, contents);
  let prepare = prepareAndroidSdk;
  if (kind === 'api34') {
    const inputs = Object.fromEntries(Object.entries(files).map(([filename, contents]) =>
      [filename, { sha256: createHash('sha256').update(contents).digest('hex'), mode: '100644' }]));
    await writeFixtureFile(sourcePath, 'dimina-api34-source.json', JSON.stringify({
      schemaVersion: 1, upstream: { commit: upstream.commit }, inputs,
      versionLock: { upstreamCommit: upstream.commit, compileSdk: { compatible: 34 }, versions: { kotlin: { compatible: '2.0.21' } } },
    }));
  } else {
    const runGit = argumentsList => execFileSync('git', ['-C', sourcePath, ...argumentsList], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    runGit(['init', '-q']);
    runGit(['add', '.']);
    runGit(['-c', 'user.name=Navigation SDK test', '-c', 'user.email=navigation@example.invalid', 'commit', '-qm', 'Pin fixture']);
    const commit = runGit(['rev-parse', 'HEAD']);
    const toolRoot = path.join(directory, 'installed-navigation-package');
    for (const filename of ['prepare-android-sdk.cjs', 'android-navigation-style.cjs']) {
      await writeFixtureFile(toolRoot, `scripts/${filename}`, await fs.readFile(path.join(__dirname, '../scripts', filename)));
    }
    await writeFixtureFile(toolRoot, 'upstream.json', JSON.stringify({ ...upstream, commit }));
    prepare = require(path.join(toolRoot, 'scripts/prepare-android-sdk.cjs')).prepareAndroidSdk;
  }
  return { directory, sourcePath, files, activityPath, geometryPath, prepare,
    options: { sourcePath, destinationRoot: path.join(directory, 'outputs'), navigationStyle: 'wechat' } };
}

test('the navigation package owns styling without changing API 34 toolchain or source inputs', async context => {
  const fixture = await createFixture(context);
  const result = await fixture.prepare(fixture.options);
  assert.equal(result.compileSdk, 34);
  assert.equal(result.kotlinVersion, '2.0.21');
  assert.equal(result.reused, false);
  const activity = await fs.readFile(path.join(result.sourceRoot, fixture.activityPath), 'utf8');
  assert.match(activity, /fontSize = 17\.sp, fontWeight = FontWeight\.Medium/);
  assert.match(activity, /overflow = TextOverflow\.Ellipsis/);
  for (const callback of ['handleUserBackPress()', 'navigateHome()', 'onClick = onMoreClick', 'onClick = onCloseClick']) {
    assert.ok(activity.includes(callback));
  }
  assert.match(await fs.readFile(path.join(result.sourceRoot, fixture.geometryPath), 'utf8'), /NAVIGATION_BAR_CONTENT_HEIGHT_DP = 44/);
  for (const filename of ['LICENSE', 'android/dimina/build.gradle.kts', 'android/gradle/libs.versions.toml', 'native/bridge/bridge.cpp', 'shared/jssdk/main.zip']) {
    assert.equal(await fs.readFile(path.join(result.sourceRoot, filename), 'utf8'), fixture.files[filename]);
  }
  const manifest = JSON.parse(await fs.readFile(result.manifestPath, 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.kind, 'dimina-navigation-sdk');
  assert.equal(manifest.navigationStyle, 'wechat');
  assert.equal(manifest.navigationRevision, 'wechat-v1');
  assert.equal(manifest.upstream.commit, upstream.commit);
  assert.equal(manifest.base.kind, 'api34');
  assert.equal(manifest.base.compileSdk, 34);
  assert.equal(manifest.base.kotlinVersion, '2.0.21');
  assert.match(manifest.base.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(manifest.versionLock, {
    compileSdk: { compatible: 34 }, versions: { kotlin: { compatible: '2.0.21' } },
  });
  assert.deepEqual(Object.keys(manifest.inputs).sort(), Object.keys(fixture.files).sort());
  for (const [filename, expected] of Object.entries(manifest.inputs)) {
    const contents = await fs.readFile(path.join(result.sourceRoot, filename));
    assert.equal(expected.sha256, createHash('sha256').update(contents).digest('hex'));
  }
  assert.equal(await fs.readFile(path.join(fixture.sourcePath, fixture.activityPath), 'utf8'), fixture.files[fixture.activityPath]);
  assert.equal((await fixture.prepare(fixture.options)).reused, true);
  await writeFixtureFile(result.sourceRoot, 'android/dimina/build/generated/source.kt', '// generated build output');
  assert.equal((await fixture.prepare(fixture.options)).reused, true);
});

test('ordinary source preparation keeps the official compiler requirements and ignores dirty worktree changes', async context => {
  const fixture = await createFixture(context, 'upstream');
  await fs.writeFile(path.join(fixture.sourcePath, fixture.activityPath), '// uncommitted source must not be copied');
  await writeFixtureFile(fixture.sourcePath, 'android/dimina/src/main/kotlin/Injected.kt', '// untracked input');
  const result = await fixture.prepare(fixture.options);
  assert.equal(result.compileSdk, 35);
  assert.equal(result.kotlinVersion, upstream.android.minimumKotlinCompilerVersion);
  const manifest = JSON.parse(await fs.readFile(result.manifestPath, 'utf8'));
  assert.equal(manifest.base.kind, 'upstream');
  assert.equal(manifest.versionLock, undefined);
  assert.match(await fs.readFile(path.join(result.sourceRoot, fixture.activityPath), 'utf8'), /MiniProgramNavigationBar/);
  assert.doesNotMatch(await fs.readFile(path.join(result.androidRoot, 'settings.gradle.kts'), 'utf8'), /include\(":app"\)|include\(":map-amap"\)/);
  await assert.rejects(fs.access(path.join(result.sourceRoot, 'android/dimina/src/main/kotlin/Injected.kt')), { code: 'ENOENT' });
  assert.equal((await fixture.prepare(fixture.options)).reused, true);
});

test('changed SDK outputs, inventories, and injected source inputs fail closed instead of being repaired', async context => {
  const fixture = await createFixture(context);
  const result = await fixture.prepare(fixture.options);
  await fs.writeFile(path.join(result.sourceRoot, fixture.activityPath), '// user change');
  await assert.rejects(fixture.prepare(fixture.options), /input changed/);
  assert.equal(await fs.readFile(path.join(result.sourceRoot, fixture.activityPath), 'utf8'), '// user change');
  await fs.writeFile(path.join(result.sourceRoot, fixture.activityPath), patchAndroidNavigationBar(fixture.files[fixture.activityPath]));
  await writeFixtureFile(result.sourceRoot, 'android/dimina/src/main/kotlin/Injected.kt', '// unexpected');
  await assert.rejects(fixture.prepare(fixture.options), /Unexpected SDK input/);
});

test('API 34 source gate metadata cannot be removed or changed when reusing a prepared SDK', async context => {
  const fixture = await createFixture(context);
  const result = await fixture.prepare(fixture.options);
  const manifest = JSON.parse(await fs.readFile(result.manifestPath, 'utf8'));
  manifest.versionLock.versions.kotlin.compatible = '2.4.20';
  await fs.writeFile(result.manifestPath, JSON.stringify(manifest));
  await assert.rejects(fixture.prepare(fixture.options), /metadata does not match/);
  delete manifest.versionLock;
  await fs.writeFile(result.manifestPath, JSON.stringify(manifest));
  await assert.rejects(fixture.prepare(fixture.options), /metadata does not match/);
});

test('preparation requires opt-in and refuses overlaps, symlinks, unowned targets and modified base files', async context => {
  const fixture = await createFixture(context);
  await assert.rejects(fixture.prepare({ ...fixture.options, navigationStyle: undefined }), /Explicit navigationStyle/);
  await assert.rejects(fixture.prepare({ ...fixture.options, destinationRoot: fixture.sourcePath }), /overlap/);
  await fs.symlink(fixture.sourcePath, path.join(fixture.directory, 'source-link'));
  await assert.rejects(fixture.prepare({ ...fixture.options, sourcePath: path.join(fixture.directory, 'source-link') }), /symlink/);
  const result = await fixture.prepare(fixture.options);
  const ownerPath = path.join(result.sourceRoot, '.dimina-navigation-owner.json');
  await fs.unlink(ownerPath);
  await assert.rejects(fixture.prepare(fixture.options), /ENOENT/);
  await fs.writeFile(path.join(fixture.sourcePath, fixture.geometryPath), '// modified base');
  await assert.rejects(fixture.prepare({ ...fixture.options, destinationRoot: path.join(fixture.directory, 'another-output') }), /source changed/);
});

test('navigation patch refuses changed or duplicate anchors instead of applying approximate styling', async () => {
  const original = await fs.readFile(path.join(__dirname, 'fixtures/android-navigation.kt'), 'utf8');
  assert.throws(() => patchAndroidNavigationBar(original.replace('fontSize = 20.sp', 'fontSize = 21.sp')), /navigation title typography/);
  assert.throws(() => patchAndroidNavigationBar(`${original}\n${original}`), /title overflow import/);
});

test('the root Gradle verifier validates included source and hashes without changing host compiler policy', {
  skip: !process.env.DIMINA_GRADLE_EXECUTABLE && 'Set DIMINA_GRADLE_EXECUTABLE to run the real offline Gradle contract check',
}, async context => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'dimina-navigation-gradle-')));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const projectRoot = path.join(directory, 'host/android');
  const sourceRoot = path.join(directory, 'sdk');
  const files = {
    LICENSE: 'Fixture license',
    'android/settings.gradle.kts': 'rootProject.name = "navigation-sdk-fixture"\n',
    'android/dimina/build.gradle.kts': '// source policy fixture, not a native build',
    'android/dimina/src/main/kotlin/com/didi/dimina/ui/container/DiminaActivity.kt': '// activity',
    'android/dimina/src/main/kotlin/com/didi/dimina/common/MenuButtonGeometry.kt': '// geometry',
    'shared/jssdk/config.json': '{}',
    'shared/jssdk/main.zip': 'runtime fixture',
  };
  for (const [filename, contents] of Object.entries(files)) await writeFixtureFile(sourceRoot, filename, contents);
  const inputs = Object.fromEntries(Object.entries(files).map(([filename, contents]) =>
    [filename, { sha256: createHash('sha256').update(contents).digest('hex'), mode: '100644' }]));
  const verifierPath = path.resolve(__dirname, '../android/verify-navigation-sdk.gradle');
  await writeFixtureFile(projectRoot, 'build.gradle', `rootProject.ext.diminaMinimumKotlinCompilerVersion = 'host-owned-policy'
rootProject.apply from: ${JSON.stringify(verifierPath)}
tasks.register('probeNavigation') {
  doLast { println('navigation-compiler=' + rootProject.ext.diminaMinimumKotlinCompilerVersion) }
}
`);
  const scenarios = [
    { name: 'official source', include: true, kind: 'upstream', compileSdk: 35, kotlinVersion: '2.4.20', expected: true },
    { name: 'API34 source rebuild', include: true, kind: 'api34', compileSdk: 34, kotlinVersion: '2.0.21', expected: true },
    { name: 'manifest without source build', include: false, kind: 'api34', compileSdk: 34, kotlinVersion: '2.0.21' },
    { name: 'lowered official compiler', include: true, kind: 'upstream', compileSdk: 35, kotlinVersion: '2.0.21' },
    { name: 'missing API34 source gate', include: true, kind: 'api34', compileSdk: 34, kotlinVersion: '2.0.21', omitVersionLock: true },
    { name: 'unapproved commit', include: true, kind: 'upstream', compileSdk: 35, kotlinVersion: '2.4.20', wrongCommit: true },
    { name: 'modified native input', include: true, kind: 'api34', compileSdk: 34, kotlinVersion: '2.0.21', tamper: true },
  ];
  for (const scenario of scenarios) {
    await writeFixtureFile(projectRoot, 'settings.gradle', `rootProject.name = 'navigation-contract'\n${scenario.include ? `includeBuild(${JSON.stringify(path.join(sourceRoot, 'android'))})\n` : ''}`);
    const manifestPath = path.join(sourceRoot, 'dimina-navigation-source.json');
    await fs.writeFile(manifestPath, JSON.stringify({
      schemaVersion: 1, kind: 'dimina-navigation-sdk', navigationStyle: 'wechat', navigationRevision: 'wechat-v1',
      upstream: { commit: scenario.wrongCommit ? '0'.repeat(40) : upstream.commit }, inputs,
      base: { kind: scenario.kind, compileSdk: scenario.compileSdk, kotlinVersion: scenario.kotlinVersion, sha256: 'a'.repeat(64) },
      ...(scenario.kind === 'api34' && !scenario.omitVersionLock ? {
        versionLock: { compileSdk: { compatible: 34 }, versions: { kotlin: { compatible: '2.0.21' } } },
      } : {}),
    }));
    if (scenario.tamper) await fs.writeFile(path.join(sourceRoot, 'shared/jssdk/main.zip'), 'changed runtime');
    const result = spawnSync(process.env.DIMINA_GRADLE_EXECUTABLE, [
      '--offline', '--no-daemon', '--console=plain', 'probeNavigation', `-PDiminaWechatNavigation_manifest=${manifestPath}`,
    ], { cwd: projectRoot, encoding: 'utf8', timeout: 120_000 });
    assert.ifError(result.error);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status === 0, Boolean(scenario.expected), `${scenario.name}\n${output}`);
    if (scenario.expected) assert.match(output, /navigation-compiler=host-owned-policy/);
    else assert.match(output, /Invalid Dimina navigation SDK/);
  }
});
