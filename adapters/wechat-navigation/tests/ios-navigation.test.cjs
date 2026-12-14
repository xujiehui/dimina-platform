const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const test = require('node:test');
const { patchIosMenuGeometry, patchIosPageNavigation, patchIosCapsule } = require('../scripts/ios-navigation-style.cjs');

const geometrySource = `import Foundation
enum DMPMenuButtonLayout {
    static let capsuleSize = CGSize(width: 87, height: 32)
    static let trailingSpacing: CGFloat = 10
    static let navigationBarContentHeight: CGFloat = 44
    static let titleTrailingGap: CGFloat = 13
    static func verticalInset(isLandscape: Bool) -> CGFloat {
        (navigationBarContentHeight - capsuleSize.height) / 2 + (isLandscape ? 2 : -2)
    }
    static var titleTrailingInset: CGFloat { trailingSpacing + capsuleSize.width + titleTrailingGap }
    static func rect(windowWidth: CGFloat, statusBarHeight: CGFloat, safeAreaTop: CGFloat, isLandscape: Bool = false) -> CGRect {
        let top = max(statusBarHeight, safeAreaTop) + verticalInset(isLandscape: isLandscape)
        let right = max(windowWidth - trailingSpacing, capsuleSize.width)
        return CGRect(x: right - capsuleSize.width, y: top, width: capsuleSize.width, height: capsuleSize.height)
    }
}
`;
const pageSource = `titleLabel.font = .systemFont(ofSize: 17, weight: .semibold)
titleLabel.lineBreakMode = .byTruncatingTail
titleLabel.leadingAnchor.constraint(greaterThanOrEqualTo: backButton.trailingAnchor, constant: 8),
loadingIndicator.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
let usesCustomNavigation = config.navigationStyle == "custom"
backButton.addTarget(self, action: #selector(customBackButtonTapped), for: .touchUpInside)
`;
const capsuleSource = `capsuleView?.layer.shadowOpacity = fill.cgColor.alpha == 1 ? 0.08 : 0
        let rule = whiteForeground ? UIColor.white.withAlphaComponent(0.3)
            : UIColor(red: 229 / 255, green: 229 / 255, blue: 229 / 255, alpha: 1)
        capsuleView?.layer.borderColor = rule.cgColor
        capsuleSeparatorView?.backgroundColor = rule
        capsuleView.layer.borderColor = UIColor(
            red: 229 / 255, green: 229 / 255, blue: 229 / 255, alpha: 1
        ).cgColor
capsuleView.layer.shadowOpacity = fillColor.cgColor.alpha == 1 ? 0.08 : 0
        separatorView.backgroundColor = UIColor(
            red: 233 / 255, green: 233 / 255, blue: 233 / 255, alpha: 1
        )
let centers: [(CGFloat, CGFloat)] = [(5, 2), (11, 3.2), (17, 2)]
cgContext.setLineWidth(2.4)
cgContext.strokeEllipse(in: CGRect(x: 3.2, y: 3.2, width: 15.6, height: 15.6))
x: center.x - 3.1,
                y: center.y - 3.1,
                width: 6.2,
                height: 6.2
activePageController()?.showMiniProgramMenuFromCapsule()
activePageController()?.closeMiniProgramFromCapsule()
`;

async function writeFile(root, filename, contents) {
  await fs.mkdir(path.dirname(path.join(root, filename)), { recursive: true });
  await fs.writeFile(path.join(root, filename), contents);
}

test('iOS navigation patches preserve safe areas, custom navigation and native callbacks', () => {
  const geometry = patchIosMenuGeometry(geometrySource);
  assert.match(geometry, /trailingSpacing: CGFloat = 7/);
  assert.match(geometry, /isLandscape \? 2 : -2/);
  assert.match(geometry, /max\(statusBarHeight, safeAreaTop\)/);
  const page = patchIosPageNavigation(pageSource);
  assert.match(page, /weight: \.medium/);
  assert.match(page, /numberOfLines = 1/);
  assert.match(page, /\.byTruncatingTail/);
  assert.match(page, /config.navigationStyle == "custom"/);
  assert.match(page, /#selector\(customBackButtonTapped\)/);
  assert.match(page, /loadingIndicator.leadingAnchor.constraint\(\s*greaterThanOrEqualTo: contentView.leadingAnchor,\s*constant: DMPMenuButtonLayout.titleTrailingInset/,
    'Keep the entire loading/title group outside the back and home button slot.');
  const capsule = patchIosCapsule(capsuleSource);
  assert.match(capsule, /showMiniProgramMenuFromCapsule\(\)/);
  assert.match(capsule, /closeMiniProgramFromCapsule\(\)/);
  assert.match(capsule, /withAlphaComponent\(0.16\)/);
  assert.match(capsule, /withAlphaComponent\(0.20\)/);
  assert.throws(() => patchIosCapsule(capsuleSource.replace('cgContext.setLineWidth(2.4)', 'cgContext.setLineWidth(2.6)')), /refusing an approximate patch/);
  assert.throws(() => patchIosPageNavigation(pageSource + pageSource), /refusing an approximate patch/);
});

test('iOS SDK preparation exports pinned objects, fills runtime resources and detects output tampering', async context => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'dimina-standalone-ios-')));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source');
  const sourceFiles = {
    LICENSE: 'Fixture Apache-2.0 license\n',
    'Package.swift': '// swift-tools-version: 6.0\nlet package = Package(name: "Dimina")',
    'iOS/dimina/DiminaKit/Container/Api/UI/MenuAPI.swift': geometrySource,
    'iOS/dimina/DiminaKit/Container/DMPPageController.swift': pageSource,
    'iOS/dimina/DiminaKit/Navigator/DMPNavigator.swift': capsuleSource,
    'iOS/dimina/Resources/JsSdk.bundle/.gitkeep': '',
    'third_party/wamr/Package.swift': '// native Swift package fixture',
    'native/wasm/dimina_wasm.cpp': '// shared native source referenced by SwiftPM',
    'native/wasm/include/dimina_wasm.h': '// shared public bridge header',
    'native/canvas/rle32.h': '// shared canvas codec',
    'shared/jssdk/config.json': '{}', 'shared/jssdk/main.zip': 'runtime bytes',
  };
  for (const [filename, contents] of Object.entries(sourceFiles)) await writeFile(source, filename, contents);
  const runGit = argumentsList => execFileSync('git', ['-C', source, ...argumentsList], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  runGit(['init', '-q']);
  runGit(['add', '.']);
  runGit(['-c', 'user.name=SDK test', '-c', 'user.email=sdk@example.invalid', 'commit', '-qm', 'Pin iOS fixture']);
  const commit = runGit(['rev-parse', 'HEAD']);
  const tools = path.join(directory, 'installed-package');
  for (const filename of ['prepare-ios-sdk.cjs', 'ios-navigation-style.cjs']) {
    await writeFile(tools, `scripts/${filename}`, await fs.readFile(path.join(__dirname, '../scripts', filename)));
  }
  await writeFile(tools, 'upstream.json', JSON.stringify({ repository: 'fixture', commit }));
  const { prepareIosSdk } = require(path.join(tools, 'scripts/prepare-ios-sdk.cjs'));
  const options = { sourcePath: source, destinationRoot: path.join(directory, 'output') };
  await fs.writeFile(path.join(source, 'shared/jssdk/main.zip'), 'uncommitted runtime');
  const result = await prepareIosSdk(options);
  assert.equal(result.reused, false);
  assert.equal(await fs.readFile(path.join(result.sourceRoot, 'iOS/dimina/Resources/JsSdk.bundle/main.zip'), 'utf8'), 'runtime bytes');
  for (const filename of ['native/wasm/dimina_wasm.cpp', 'native/wasm/include/dimina_wasm.h', 'native/canvas/rle32.h']) {
    assert.equal(await fs.readFile(path.join(result.sourceRoot, filename), 'utf8'), sourceFiles[filename],
      'The isolated Swift package must retain shared native sources referenced by its bridge target.');
  }
  assert.equal((await prepareIosSdk(options)).reused, true);
  const navigator = path.join(result.sourceRoot, 'iOS/dimina/DiminaKit/Navigator/DMPNavigator.swift');
  await fs.writeFile(navigator, 'user edit');
  await assert.rejects(prepareIosSdk(options), /refusing to overwrite/);
  assert.equal(await fs.readFile(navigator, 'utf8'), 'user edit');
  await assert.rejects(prepareIosSdk({ ...options, destinationRoot: source }), /overlap/);
  await fs.symlink(source, path.join(directory, 'linked-source'));
  await assert.rejects(prepareIosSdk({ ...options, sourcePath: path.join(directory, 'linked-source') }), /symlink/);
});

test('Swift geometry reports the rendered capsule with portrait, landscape and safe-area offsets', {
  skip: !process.env.DIMINA_SWIFT_EXECUTABLE && 'Set DIMINA_SWIFT_EXECUTABLE for executable Swift geometry verification',
}, async context => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'dimina-ios-geometry-')));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'geometry.swift');
  await fs.writeFile(filename, `import CoreGraphics
${patchIosMenuGeometry(geometrySource)}
let portrait = DMPMenuButtonLayout.rect(windowWidth: 390, statusBarHeight: 47, safeAreaTop: 59)
assert(portrait.minX == 296 && portrait.minY == 63 && portrait.maxX == 383)
let landscape = DMPMenuButtonLayout.rect(windowWidth: 844, statusBarHeight: 0, safeAreaTop: 0, isLandscape: true)
assert(landscape.minY == 8 && landscape.width == 87 && landscape.height == 32)
assert(DMPMenuButtonLayout.titleTrailingInset == 96)
print("Swift navigation geometry passed")
`);
  const result = spawnSync(process.env.DIMINA_SWIFT_EXECUTABLE, [filename], { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Swift navigation geometry passed/);
});
