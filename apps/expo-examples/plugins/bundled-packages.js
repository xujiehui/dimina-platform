const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { lstat, readFile } = require('node:fs/promises');
const path = require('node:path');

async function readRegularFile(filename) {
  const status = await lstat(filename);
  assert.ok(status.isFile() && !status.isSymbolicLink(), `Expected a regular asset: ${filename}`);
  return readFile(filename);
}

async function readBundledPackages(projectRoot) {
  const directory = path.join(projectRoot, 'assets/mini-programs');
  const catalogBytes = await readRegularFile(path.join(directory, 'catalog.json'));
  const catalog = JSON.parse(catalogBytes.toString('utf8'));
  assert.ok(catalog.schemaVersion === 1 && catalog.owner === 'dimina-expo-examples', 'Run prepare:mini-programs to generate valid assets.');
  assert.ok(Array.isArray(catalog.entries) && catalog.entries.length > 0, 'No bundled mini programs.');
  const identifiers = new Set();
  const appIds = new Set();
  const files = [{ name: 'catalog.json', content: catalogBytes }];
  for (const entry of catalog.entries) {
    assert.match(entry.id, /^[a-z0-9-]+$/);
    assert.match(entry.appId, /^[A-Za-z0-9_-]+$/);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(entry.bytes) && entry.bytes > 0 && entry.bytes <= 128 * 1024 * 1024);
    assert.ok(!identifiers.has(entry.id) && !appIds.has(entry.appId), 'Duplicate mini program identity.');
    identifiers.add(entry.id);
    appIds.add(entry.appId);
    const content = await readRegularFile(path.join(directory, `${entry.id}.zip`));
    assert.equal(content.length, entry.bytes, `Wrong package length: ${entry.id}`);
    assert.equal(createHash('sha256').update(content).digest('hex'), entry.sha256, `Wrong package digest: ${entry.id}`);
    files.push({ name: `${entry.id}.zip`, content });
  }
  for (const name of ['LICENSE.templates.txt', 'UPSTREAM.json']) {
    files.push({ name, content: await readRegularFile(path.join(directory, name)) });
  }
  return { catalog, files };
}

module.exports = { readBundledPackages };
