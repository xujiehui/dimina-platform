const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const upstream = require('../upstream.json');

const gradleExecutable = process.env.DIMINA_GRADLE_EXECUTABLE;

test('Gradle rejects an incompatible or unknown Kotlin compiler before compilation', {
  skip: !gradleExecutable && 'Set DIMINA_GRADLE_EXECUTABLE to run the isolated Gradle compatibility check',
}, async () => {
  const projectDirectory = await mkdtemp(path.join(tmpdir(), 'dimina-kotlin-compatibility-'));
  try {
    for (const compilerVersion of ['2.2.0', upstream.android.minimumKotlinCompilerVersion]) {
      const artifactDirectory = path.join(
        projectDirectory, 'repository/org/jetbrains/kotlin/kotlin-compiler-embeddable', compilerVersion,
      );
      await mkdir(artifactDirectory, { recursive: true });
      await writeFile(path.join(artifactDirectory, `kotlin-compiler-embeddable-${compilerVersion}.pom`), `
        <project>
          <modelVersion>4.0.0</modelVersion>
          <groupId>org.jetbrains.kotlin</groupId>
          <artifactId>kotlin-compiler-embeddable</artifactId>
          <version>${compilerVersion}</version>
        </project>
      `);
    }
    await writeFile(path.join(projectDirectory, 'settings.gradle'), "rootProject.name = 'compatibility-probe'\n");
    const compatibilityScript = path.resolve(__dirname, '../android/verify-kotlin-toolchain.gradle');
    await writeFile(path.join(projectDirectory, 'build.gradle'), `
      repositories { maven { url = uri('repository') } }
      configurations { kotlinCompilerClasspath }
      ext.diminaMinimumKotlinCompilerVersion = '${upstream.android.minimumKotlinCompilerVersion}'
      if (findProperty('probeCompilerVersion')) {
        dependencies {
          kotlinCompilerClasspath('org.jetbrains.kotlin:kotlin-compiler-embeddable:' + property('probeCompilerVersion'))
        }
      }
      apply from: ${JSON.stringify(compatibilityScript)}
      tasks.register('probeCompiler') {
        doLast {
          configurations.kotlinCompilerClasspath.incoming.resolutionResult.allComponents
          println 'Compiler compatibility check passed'
        }
      }
    `);

    const cases = [
      { compilerVersion: '2.2.0', expectedSuccess: false, expectedOutput: /requires Kotlin compiler 2\.4\.20 or newer; resolved 2\.2\.0/ },
      { compilerVersion: upstream.android.minimumKotlinCompilerVersion, expectedSuccess: true, expectedOutput: /Compiler compatibility check passed/ },
      { compilerVersion: null, expectedSuccess: false, expectedOutput: /resolved unknown/ },
    ];
    for (const { compilerVersion, expectedSuccess, expectedOutput } of cases) {
      const argumentsList = ['--offline', '--no-daemon', '--console=plain', 'probeCompiler'];
      if (compilerVersion) argumentsList.push(`-PprobeCompilerVersion=${compilerVersion}`);
      const result = spawnSync(gradleExecutable, argumentsList, {
        cwd: projectDirectory,
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.ifError(result.error);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.status === 0, expectedSuccess, output);
      assert.match(output, expectedOutput);
    }
  } finally {
    await rm(projectDirectory, { recursive: true, force: true });
  }
});
