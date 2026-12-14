const { fail, compareVersions } = require('./utils');

const unquote = value => typeof value === 'string' ? value.replace(/^"|"$/g, '') : value;

function addLocalDiminaPackage(project, projectName, relativeSdkPath, minimumIosVersion, xcodeUtils) {
  const { uuid: targetUuid, target } = xcodeUtils.getApplicationNativeTarget({ project, projectName });
  const objects = project.hash.project.objects;
  const projectObject = project.getFirstProject().firstProject;
  const packageSection = objects.XCLocalSwiftPackageReference || (objects.XCLocalSwiftPackageReference = {});
  let packageUuid = Object.keys(packageSection).find(key =>
    packageSection[key].isa === 'XCLocalSwiftPackageReference'
      && unquote(packageSection[key].relativePath) === relativeSdkPath);
  if (!packageUuid) {
    packageUuid = project.generateUuid();
    packageSection[packageUuid] = { isa: 'XCLocalSwiftPackageReference', relativePath: JSON.stringify(relativeSdkPath) };
    packageSection[`${packageUuid}_comment`] = 'Dimina local SDK';
  }
  const packageReferences = projectObject.packageReferences || (projectObject.packageReferences = []);
  if (!packageReferences.some(reference => reference.value === packageUuid)) {
    packageReferences.push({ value: packageUuid, comment: 'Dimina local SDK' });
  }

  const productSection = objects.XCSwiftPackageProductDependency || (objects.XCSwiftPackageProductDependency = {});
  const productReferences = target.packageProductDependencies || (target.packageProductDependencies = []);
  let productUuid;
  for (const reference of productReferences) {
    const product = productSection[reference.value];
    if (product && unquote(product.productName) === 'Dimina') {
      if (product.package !== packageUuid) fail('The app target already links a different Dimina Swift package.');
      productUuid = reference.value;
    }
  }
  if (!productUuid) {
    productUuid = project.generateUuid();
    productSection[productUuid] = { isa: 'XCSwiftPackageProductDependency', package: packageUuid, productName: 'Dimina' };
    productSection[`${productUuid}_comment`] = 'Dimina';
    productReferences.push({ value: productUuid, comment: 'Dimina' });
  }
  const frameworksPhase = target.buildPhases
    .map(reference => objects.PBXFrameworksBuildPhase?.[reference.value]).find(Boolean);
  if (!frameworksPhase) fail('The app target has no Frameworks build phase; link the SDK explicitly for this custom Xcode project.');
  const buildFileSection = objects.PBXBuildFile;
  if (!frameworksPhase.files.some(reference => buildFileSection[reference.value]?.productRef === productUuid)) {
    const buildFileUuid = project.generateUuid();
    buildFileSection[buildFileUuid] = { isa: 'PBXBuildFile', productRef: productUuid, productRef_comment: 'Dimina' };
    buildFileSection[`${buildFileUuid}_comment`] = 'Dimina in Frameworks';
    frameworksPhase.files.push({ value: buildFileUuid, comment: 'Dimina in Frameworks' });
  }

  const sourcePath = `${projectName}/DiminaHostAdapter.swift`;
  for (const reference of Object.values(objects.PBXFileReference)) {
    if (reference?.isa === 'PBXFileReference' && unquote(reference.path)?.endsWith('DiminaHostAdapter.swift')
        && unquote(reference.path) !== sourcePath) {
      fail('An existing DiminaHostAdapter.swift is linked from a different path. Resolve it before enabling Expo automation.');
    }
  }
  xcodeUtils.addBuildSourceFileToGroup({ project, filepath: sourcePath, groupName: projectName, targetUuid });

  const configurationList = objects.XCConfigurationList[target.buildConfigurationList];
  for (const { value: configurationUuid } of configurationList.buildConfigurations) {
    const settings = objects.XCBuildConfiguration[configurationUuid].buildSettings;
    const existingMinimum = unquote(settings.IPHONEOS_DEPLOYMENT_TARGET);
    if (existingMinimum && !/^\d+(?:\.\d+)*$/.test(existingMinimum)) {
      fail('A custom IPHONEOS_DEPLOYMENT_TARGET expression cannot be safely rewritten.');
    }
    if (!existingMinimum || compareVersions(existingMinimum, minimumIosVersion) < 0) {
      settings.IPHONEOS_DEPLOYMENT_TARGET = minimumIosVersion;
    }
    settings.SWIFT_VERSION = settings.SWIFT_VERSION || '5.0';
  }
  if (Number(project.hash.project.objectVersion) < 52) project.hash.project.objectVersion = 52;
  return project;
}

module.exports = { addLocalDiminaPackage };
