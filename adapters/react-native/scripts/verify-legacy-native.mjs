import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const reactNativeDirectory = process.argv[2];
const androidPlatformJar = process.argv[3];
if (!reactNativeDirectory || !isAbsolute(reactNativeDirectory)) {
  throw new Error('Usage: node scripts/verify-legacy-native.mjs /absolute/path/to/react-native [android.jar]');
}
const packageDirectory = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(await readFile(join(reactNativeDirectory, 'package.json'), 'utf8'));
const fixtureDirectory = await mkdtemp(join(tmpdir(), 'dimina-native-compatibility-'));
try {
  if (process.platform === 'darwin') {
    const headersDirectory = join(fixtureDirectory, 'headers/React');
    await mkdir(headersDirectory, { recursive: true });
    const baseHeadersDirectory = join(reactNativeDirectory, 'React/Base');
    for (const filename of await readdir(baseHeadersDirectory)) {
      if (filename.endsWith('.h')) await symlink(join(baseHeadersDirectory, filename), join(headersDirectory, filename));
    }
    const simulatorSdk = execFileSync('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], { encoding: 'utf8' }).trim();
    for (const filename of ['RNDimina.mm', 'RNDiminaHost.m']) {
      execFileSync('xcrun', [
        '--sdk', 'iphonesimulator', 'clang++', '-x', 'objective-c++', '-std=c++17',
        '-fobjc-arc', '-fblocks', '-fsyntax-only', '-DRCT_NEW_ARCH_ENABLED=0',
        '-target', 'x86_64-apple-ios14.0-simulator', '-isysroot', simulatorSdk,
        '-I', join(fixtureDirectory, 'headers'), join(packageDirectory, 'ios/bridge', filename),
      ], { stdio: 'inherit' });
    }
    console.log(`RN ${version}: legacy ObjC++ bridge compiled against the official RN headers (syntax/type checking only).`);
  }

  if (androidPlatformJar) {
    if (!isAbsolute(androidPlatformJar)) throw new Error('android.jar must be an absolute path');
    const reactNativeArchive = join(reactNativeDirectory, `android/com/facebook/react/react-native/${version}/react-native-${version}.aar`);
    const reactNativeClasses = join(fixtureDirectory, 'react-native-classes.jar');
    await writeFile(reactNativeClasses, execFileSync('unzip', ['-p', reactNativeArchive, 'classes.jar'], {
      maxBuffer: 16 * 1024 * 1024,
    }));
    const outputDirectory = join(fixtureDirectory, 'classes');
    await mkdir(outputDirectory);
    execFileSync('javac', [
      '-classpath', [reactNativeClasses, androidPlatformJar].join(delimiter),
      '-d', outputDirectory,
      join(packageDirectory, 'android/src/oldarch/java/com/diminasuperapp/reactnative/NativeDiminaSpec.java'),
    ], { stdio: 'inherit' });
    console.log(`RN ${version}: legacy Java base contract compiled against the official AAR.`);
  }
  console.log('This check does not build the Dimina SDK, link a host app or run on a device.');
} finally {
  await rm(fixtureDirectory, { recursive: true, force: true });
}
