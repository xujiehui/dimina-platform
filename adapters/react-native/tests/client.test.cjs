'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDiminaClient } = require('../lib/client.js');

function createFakeNativeModule(overrides = {}) {
  const nativeCalls = [];
  const implementations = {
    initialize: async () => undefined,
    openMiniProgram: async () => true,
    hideMiniProgram: async () => true,
    closeMiniProgram: async () => true,
    destroyAllMiniPrograms: async () => undefined,
    installMiniProgram: async appId => JSON.stringify({ appId, versionCode: 1 }),
    uninstallMiniProgram: async () => undefined,
    getAppVersionInfo: async () => null,
    ...overrides,
  };
  const nativeModule = Object.fromEntries(
    Object.entries(implementations).map(([methodName, implementation]) => [
      methodName,
      (...methodArguments) => {
        nativeCalls.push({ methodName, methodArguments });
        return implementation(...methodArguments);
      },
    ]),
  );
  return { nativeModule, nativeCalls };
}

function createDeferredResult() {
  let resolveResult;
  let rejectResult;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolveResult = resolvePromise;
    rejectResult = rejectPromise;
  });
  return { promise, resolveResult, rejectResult };
}

test('initialize applies defaults and preserves explicitly disabled options', async () => {
  const { nativeModule, nativeCalls } = createFakeNativeModule();
  const client = createDiminaClient(nativeModule);

  assert.equal(await client.initialize(), undefined);
  await client.initialize({
    debugMode: false,
    showCapsule: false,
    showLaunchLoading: false,
    apiNamespaces: ['host.analytics'],
  });

  assert.deepEqual(nativeCalls, [
    {
      methodName: 'initialize',
      methodArguments: [{
        debugMode: false,
        showCapsule: true,
        showLaunchLoading: true,
        apiNamespaces: [],
      }],
    },
    {
      methodName: 'initialize',
      methodArguments: [{
        debugMode: false,
        showCapsule: false,
        showLaunchLoading: false,
        apiNamespaces: ['host.analytics'],
      }],
    },
  ]);
});

test('openMiniProgram forwards launch options and preserves a false native result', async () => {
  const { nativeModule, nativeCalls } = createFakeNativeModule({
    openMiniProgram: async () => false,
  });
  const client = createDiminaClient(nativeModule);
  const launchOptions = {
    appId: 'demo-app_1',
    name: 'Demo application',
    path: '/pages/detail?title=hello%20world&item=42',
    versionCode: 42,
    versionName: '2.4.0',
    updateManifestUrl: 'https://packages.example.com/demo/manifest.json',
    scene: 1037,
  };

  assert.equal(await client.openMiniProgram({ appId: 'demo-app_1' }), false);
  assert.equal(await client.openMiniProgram(launchOptions), false);
  assert.deepEqual(nativeCalls, [
    {
      methodName: 'openMiniProgram',
      methodArguments: [{
        appId: 'demo-app_1',
        name: 'demo-app_1',
        path: '',
        versionCode: 0,
        versionName: '',
        updateManifestUrl: '',
        scene: 1001,
      }],
    },
    { methodName: 'openMiniProgram', methodArguments: [launchOptions] },
  ]);
});

test('hide, close and destroy forward their contracts without changing false results', async () => {
  const { nativeModule, nativeCalls } = createFakeNativeModule({
    hideMiniProgram: async () => false,
    closeMiniProgram: async () => false,
  });
  const client = createDiminaClient(nativeModule);

  assert.equal(await client.hideMiniProgram('demo-app'), false);
  assert.equal(await client.closeMiniProgram('demo-app'), false);
  assert.equal(await client.destroyAllMiniPrograms(), undefined);
  assert.deepEqual(nativeCalls, [
    { methodName: 'hideMiniProgram', methodArguments: ['demo-app'] },
    { methodName: 'closeMiniProgram', methodArguments: ['demo-app'] },
    { methodName: 'destroyAllMiniPrograms', methodArguments: [] },
  ]);
});

test('all app-specific methods reject invalid app IDs before calling native code', async () => {
  const { nativeModule, nativeCalls } = createFakeNativeModule();
  const client = createDiminaClient(nativeModule);
  const operations = {
    openMiniProgram: appId => client.openMiniProgram({ appId }),
    hideMiniProgram: appId => client.hideMiniProgram(appId),
    closeMiniProgram: appId => client.closeMiniProgram(appId),
    installMiniProgram: appId => client.installMiniProgram(appId, '/tmp/demo.zip'),
    uninstallMiniProgram: appId => client.uninstallMiniProgram(appId),
    getAppVersionInfo: appId => client.getAppVersionInfo(appId),
  };

  for (const invalidAppId of ['', '../demo', 'demo/app', 'demo app', 42]) {
    for (const [methodName, invokeOperation] of Object.entries(operations)) {
      await assert.rejects(
        () => invokeOperation(invalidAppId),
        TypeError,
        `${methodName} must reject invalid appId ${JSON.stringify(invalidAppId)}`,
      );
    }
  }
  assert.deepEqual(nativeCalls, []);
});

test('invalid launch versions, URLs and package paths are rejected before native calls', async () => {
  const { nativeModule, nativeCalls } = createFakeNativeModule();
  const client = createDiminaClient(nativeModule);
  const invalidLaunchOptions = [
    { versionCode: 1.5 },
    { versionCode: -1 },
    { versionCode: 2_147_483_648 },
    { scene: 1001.5 },
    { updateManifestUrl: 'http://packages.example.com/manifest.json' },
    { updateManifestUrl: '/manifest.json' },
    { updateManifestUrl: 'https://' },
  ];
  for (const invalidOptions of invalidLaunchOptions) {
    await assert.rejects(
      () => client.openMiniProgram({ appId: 'demo-app', ...invalidOptions }),
      TypeError,
    );
  }
  for (const invalidPackagePath of [
    'https://packages.example.com/demo.zip',
    'file:///tmp/demo.zip',
    'demo.zip',
    '/tmp/demo\0.zip',
  ]) {
    await assert.rejects(
      () => client.installMiniProgram('demo-app', invalidPackagePath),
      TypeError,
    );
  }
  assert.deepEqual(nativeCalls, []);
});

test('installMiniProgram parses package metadata and forwards the absolute local path', async () => {
  const packageMetadata = {
    appId: 'demo-app',
    versionCode: 42,
    versionName: '2.4.0',
    package: { size: 2048, verified: true },
  };
  const { nativeModule, nativeCalls } = createFakeNativeModule({
    installMiniProgram: async () => JSON.stringify(packageMetadata),
  });
  const client = createDiminaClient(nativeModule);

  assert.deepEqual(
    await client.installMiniProgram('demo-app', '/tmp/demo-app.zip'),
    packageMetadata,
  );
  assert.deepEqual(nativeCalls, [
    { methodName: 'installMiniProgram', methodArguments: ['demo-app', '/tmp/demo-app.zip'] },
  ]);
});

test('installMiniProgram rejects mismatched, invalid or malformed native metadata', async () => {
  const invalidMetadataCases = [
    { serializedInfo: JSON.stringify({ appId: 'another-app', versionCode: 42 }), errorType: TypeError },
    { serializedInfo: JSON.stringify({ appId: 'demo-app', versionCode: 1.5 }), errorType: TypeError },
    { serializedInfo: 'null', errorType: TypeError },
    { serializedInfo: 'not JSON', errorType: SyntaxError },
  ];

  for (const { serializedInfo, errorType } of invalidMetadataCases) {
    const { nativeModule } = createFakeNativeModule({
      installMiniProgram: async () => serializedInfo,
    });
    const client = createDiminaClient(nativeModule);
    await assert.rejects(
      () => client.installMiniProgram('demo-app', '/tmp/demo.zip'),
      errorType,
    );
  }
});

test('getAppVersionInfo returns null for missing packages and parses existing metadata', async () => {
  const packageMetadata = { appId: 'demo-app', versionCode: 42, versionName: '2.4.0' };
  const { nativeModule, nativeCalls } = createFakeNativeModule({
    getAppVersionInfo: async appId => appId === 'missing-app' ? null : JSON.stringify(packageMetadata),
  });
  const client = createDiminaClient(nativeModule);

  assert.equal(await client.getAppVersionInfo('missing-app'), null);
  assert.deepEqual(await client.getAppVersionInfo('demo-app'), packageMetadata);
  assert.deepEqual(nativeCalls, [
    { methodName: 'getAppVersionInfo', methodArguments: ['missing-app'] },
    { methodName: 'getAppVersionInfo', methodArguments: ['demo-app'] },
  ]);
});

test('uninstallMiniProgram preserves user data by default and clears it only when requested', async () => {
  const { nativeModule, nativeCalls } = createFakeNativeModule();
  const client = createDiminaClient(nativeModule);

  assert.equal(await client.uninstallMiniProgram('demo-app'), undefined);
  assert.equal(await client.uninstallMiniProgram('demo-app', true), undefined);
  assert.deepEqual(nativeCalls, [
    { methodName: 'uninstallMiniProgram', methodArguments: ['demo-app', false] },
    { methodName: 'uninstallMiniProgram', methodArguments: ['demo-app', true] },
  ]);
});

test('all eight methods propagate the original SDK error without wrapping it', async () => {
  const sdkError = Object.assign(new Error('Native SDK operation failed'), { code: 'E_SDK_FAILURE' });
  const rejectWithSdkError = async () => { throw sdkError; };
  const { nativeModule, nativeCalls } = createFakeNativeModule({
    initialize: rejectWithSdkError,
    openMiniProgram: rejectWithSdkError,
    hideMiniProgram: rejectWithSdkError,
    closeMiniProgram: rejectWithSdkError,
    destroyAllMiniPrograms: rejectWithSdkError,
    installMiniProgram: rejectWithSdkError,
    uninstallMiniProgram: rejectWithSdkError,
    getAppVersionInfo: rejectWithSdkError,
  });
  const client = createDiminaClient(nativeModule);
  const operations = {
    initialize: () => client.initialize(),
    openMiniProgram: () => client.openMiniProgram({ appId: 'demo-app' }),
    hideMiniProgram: () => client.hideMiniProgram('demo-app'),
    closeMiniProgram: () => client.closeMiniProgram('demo-app'),
    destroyAllMiniPrograms: () => client.destroyAllMiniPrograms(),
    installMiniProgram: () => client.installMiniProgram('demo-app', '/tmp/demo.zip'),
    uninstallMiniProgram: () => client.uninstallMiniProgram('demo-app'),
    getAppVersionInfo: () => client.getAppVersionInfo('demo-app'),
  };

  for (const [methodName, invokeOperation] of Object.entries(operations)) {
    await assert.rejects(
      invokeOperation,
      receivedError => receivedError === sdkError,
      `${methodName} must preserve SDK error identity`,
    );
  }
  assert.deepEqual(nativeCalls.map(nativeCall => nativeCall.methodName), Object.keys(operations));
});

test('installMiniProgram waits for the native callback result instead of reporting early success', async () => {
  const packageMetadata = { appId: 'demo-app', versionCode: 42 };
  const sdkError = new Error('Installation callback reported failure');

  for (const callbackOutcome of ['resolve', 'reject']) {
    const nativeCallbackResult = createDeferredResult();
    const { nativeModule, nativeCalls } = createFakeNativeModule({
      installMiniProgram: () => nativeCallbackResult.promise,
    });
    const client = createDiminaClient(nativeModule);
    let installationSettled = false;
    const installationPromise = client.installMiniProgram('demo-app', '/tmp/demo.zip');
    const settlementObservation = installationPromise.then(
      () => { installationSettled = true; },
      () => { installationSettled = true; },
    );

    // Yield a full turn so an incorrectly eager success or rejection would be observable.
    await new Promise(resolveNextTurn => setImmediate(resolveNextTurn));
    assert.equal(installationSettled, false, `must remain pending before callback ${callbackOutcome}`);
    assert.deepEqual(nativeCalls, [
      { methodName: 'installMiniProgram', methodArguments: ['demo-app', '/tmp/demo.zip'] },
    ]);

    if (callbackOutcome === 'resolve') {
      nativeCallbackResult.resolveResult(JSON.stringify(packageMetadata));
      assert.deepEqual(await installationPromise, packageMetadata);
    } else {
      nativeCallbackResult.rejectResult(sdkError);
      await assert.rejects(installationPromise, receivedError => receivedError === sdkError);
    }
    await settlementObservation;
  }
});
