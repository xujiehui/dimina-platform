const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const upstream = require('../upstream.json');

test('a lower source compiler is accepted only for the included, pinned API 34 SDK', {
  skip: !process.env.DIMINA_GRADLE_EXECUTABLE && 'Set DIMINA_GRADLE_EXECUTABLE for the isolated source SDK contract check',
}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dimina-source-sdk-contract-'));
  try {
    const adapterBuild = await readFile(path.resolve(__dirname, '../android/build.gradle'), 'utf8');
    const start = adapterBuild.indexOf('ext.diminaMinimumKotlinCompilerVersion =');
    const end = adapterBuild.indexOf("apply from: file('verify-kotlin-toolchain.gradle')");
    assert.ok(start >= 0 && end > start);
    const sourceValidation = adapterBuild.slice(start, end);
    const sdkDirectory = path.join(directory, 'sdk/android');
    await mkdir(sdkDirectory, { recursive: true });
    await writeFile(path.join(sdkDirectory, 'settings.gradle'), "rootProject.name = 'pinned-sdk-source'\n");
    const manifest = {
      schemaVersion: 1, upstream: { commit: upstream.commit },
      versionLock: { compileSdk: { compatible: 34 }, versions: { kotlin: { compatible: '2.0.21' } } },
    };
    // Groovy reads the same upstream JSON as the adapter, not a restated compiler policy.
    await writeFile(path.join(directory, 'upstream.json'), JSON.stringify(upstream));
    await writeFile(path.join(directory, 'build.gradle'), `
      def upstream = new groovy.json.JsonSlurper().parse(file('upstream.json'))
      ${sourceValidation}
      tasks.register('probeSourceCompiler') {
        doLast { println('source-compiler=' + project.ext.diminaMinimumKotlinCompilerVersion) }
      }
    `);
    const cases = [
      { name: 'default binary', included: false, manifest: undefined, expected: '2.4.20' },
      { name: 'included fixed source', included: true, manifest, expected: '2.0.21' },
      { name: 'manifest without source substitution', included: false, manifest },
      { name: 'wrong upstream commit', included: true, manifest: { ...manifest, upstream: { commit: '0'.repeat(40) } } },
      { name: 'wrong compile API', included: true, manifest: { ...manifest, versionLock: { ...manifest.versionLock, compileSdk: { compatible: 35 } } } },
    ];
    for (const scenario of cases) {
      await writeFile(path.join(directory, 'settings.gradle'), "rootProject.name = 'source-compiler-contract'\n" +
        (scenario.included ? "includeBuild('sdk/android')\n" : ''));
      if (scenario.manifest) await writeFile(path.join(directory, 'sdk/dimina-api34-source.json'), JSON.stringify(scenario.manifest));
      const argumentsList = ['--offline', '--no-daemon', '--console=plain', 'probeSourceCompiler'];
      if (scenario.manifest) argumentsList.push('-PDiminaReactNative_sdkSourceManifest=sdk/dimina-api34-source.json');
      const result = spawnSync(process.env.DIMINA_GRADLE_EXECUTABLE, argumentsList, {
        cwd: directory, encoding: 'utf8', timeout: 120_000,
      });
      assert.ifError(result.error);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.status === 0, Boolean(scenario.expected), `${scenario.name}\n${output}`);
      if (scenario.expected) assert.ok(output.includes(`source-compiler=${scenario.expected}`), output);
      else assert.match(output, /Invalid API 34 SDK source manifest or included build/, output);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
