const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn');
const { resolveNativeModule } = require('../lib/resolve-native-module.js');

test('legacy lookup works with an absent registry and with an empty TurboModule registry', () => {
  const nativeModule = { initialize: async () => undefined };
  assert.equal(resolveNativeModule(undefined, { Dimina: nativeModule }), nativeModule);
  assert.equal(resolveNativeModule({ get: () => null }, { Dimina: nativeModule }), nativeModule);
  assert.equal(resolveNativeModule({ get: () => undefined }, { Dimina: nativeModule }), nativeModule);
});

test('TurboModule takes priority and real native errors are not hidden by fallback', () => {
  const turboModule = { initialize: async () => undefined };
  const legacyModule = { initialize: async () => undefined };
  const registry = { get: moduleName => {
    assert.equal(moduleName, 'Dimina');
    return turboModule;
  } };
  assert.equal(resolveNativeModule(registry, { Dimina: legacyModule }), turboModule);
  const nativeError = new Error('Native module initialization failed');
  assert.throws(() => resolveNativeModule({ get: () => { throw nativeError; } }, {
    Dimina: legacyModule,
  }), receivedError => receivedError === nativeError);
  assert.throws(() => resolveNativeModule(undefined, {}), /rebuild the app/);
});

function loadPublishedEntry(reactNativeExports) {
  const packageManifest = require('../package.json');
  const entryPath = path.resolve(__dirname, '..', packageManifest['react-native']);
  const loadedFiles = new Map();
  function loadModule(filename) {
    if (loadedFiles.has(filename)) return loadedFiles.get(filename).exports;
    const source = readFileSync(filename, 'utf8');
    // Old Metro must not need import-type, optional chaining or nullish parsing.
    acorn.parse(source, { ecmaVersion: 2017, sourceType: 'script' });
    const nativeRequire = createRequire(filename);
    const moduleRecord = { exports: {} };
    loadedFiles.set(filename, moduleRecord);
    const factory = vm.runInNewContext(`(function(require, module, exports) { ${source}\n})`, {});
    factory(specifier => {
      if (specifier === 'react-native') return reactNativeExports;
      assert.ok(specifier.startsWith('.'), `Unexpected runtime dependency: ${specifier}`);
      assert.ok(!specifier.includes('specs/'), 'The legacy entry must not evaluate a Codegen spec');
      return loadModule(nativeRequire.resolve(specifier));
    }, moduleRecord, moduleRecord.exports);
    return moduleRecord.exports;
  }
  return loadModule(entryPath);
}

test('the packaged ES2017 entry executes the same API on both bridge architectures', async () => {
  for (const architecture of ['legacy', 'turbo']) {
    const receivedCalls = [];
    const nativeModule = {
      initialize: async options => { receivedCalls.push(options.debugMode); },
      openMiniProgram: async options => { receivedCalls.push(options.appId); return false; },
      getAppVersionInfo: async () => null,
    };
    const exports = loadPublishedEntry(architecture === 'legacy'
      ? { NativeModules: { Dimina: nativeModule } }
      : { NativeModules: {}, TurboModuleRegistry: { get: () => nativeModule } });
    await exports.Dimina.initialize();
    assert.equal(await exports.Dimina.openMiniProgram({ appId: 'demo' }), false);
    assert.equal(await exports.Dimina.getAppVersionInfo('demo'), null);
    assert.deepEqual(receivedCalls, [false, 'demo']);
  }
});

test('public declarations compile with TypeScript 3.8 without modern RN or React types', () => {
  const fixtureDirectory = mkdtempSync(path.join(tmpdir(), 'dimina-legacy-types-'));
  try {
    const entryPath = path.resolve(__dirname, '../lib/index');
    const fixturePath = path.join(fixtureDirectory, 'consumer.ts');
    mkdirSync(path.join(fixtureDirectory, 'types'));
    writeFileSync(fixturePath, `
      import Dimina, { InitializeOptions, OpenMiniProgramOptions, AppVersionInfo } from ${JSON.stringify(entryPath)};
      const initialization: InitializeOptions = { debugMode: false };
      const launch: OpenMiniProgramOptions = { appId: 'demo' };
      const version: Promise<AppVersionInfo | null> = Dimina.getAppVersionInfo('demo');
      Dimina.initialize(initialization);
      Dimina.openMiniProgram(launch);
    `);
    const result = spawnSync(process.execPath, [
      require.resolve('typescript-legacy/bin/tsc'), fixturePath, '--noEmit', '--strict',
      '--lib', 'ES2017', '--typeRoots', path.join(fixtureDirectory, 'types'),
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});
