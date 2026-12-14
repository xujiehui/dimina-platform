const assert = require('node:assert/strict');
const path = require('node:path');
const packageDirectory = path.resolve(__dirname, '..');
const codegenPackages = ['codegen-rn71', 'codegen-rn76', '@react-native/codegen'];
for (const packageName of codegenPackages) {
  const schemaCombiner = require(`${packageName}/lib/cli/combine/combine-js-to-schema`);
  const combineSchemas = typeof schemaCombiner === 'function' ? schemaCombiner : schemaCombiner.combineSchemas;
  const codegen = require(`${packageName}/lib/generators/RNCodegen`);
  const version = require(`${packageName}/package.json`).version;
  const schema = combineSchemas([
    path.join(packageDirectory, 'src/specs/NativeDimina.ts'),
  ], 'DiminaSpec');

  const nativeModule = schema.modules.NativeDimina;
  assert.equal(nativeModule.moduleName || nativeModule.moduleNames[0], 'Dimina');
  assert.equal((nativeModule.spec.methods || nativeModule.spec.properties).length, 8);

  const succeeded = codegen.generate({
    libraryName: 'DiminaSpec',
    schema,
    outputDirectory: path.join(packageDirectory, `build/codegen-${version}`),
    packageName: 'com.diminasuperapp.reactnative',
    assumeNonnull: true,
  }, {
    generators: ['modulesAndroid', 'modulesIOS'],
  });

  assert.equal(succeeded, true, `Official React Native Codegen ${version} failed`);
  console.log(`Codegen ${version}: generated Android Java/JNI and iOS ObjC++ contracts (8 methods).`);
}
