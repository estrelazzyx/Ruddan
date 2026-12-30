import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyMacPair } from '../../../scripts/mac-universal.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const files = ['ruddan', 'Ruddan.app.zip', 'Ruddan-build.json'];

function writeSums(folder) {
  const entries = files.map(name => digest(readFileSync(join(folder, name))) + '  ' + name);
  writeFileSync(join(folder, 'SHA256SUMS'), entries.join('\r\n') + '\r\n');
}

function pair(t, overrides = {}) {
  const dist = mkdtempSync(join(tmpdir(), 'Ruddan universal-'));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  for (const arch of ['arm64', 'x64']) {
    const folder = join(dist, 'darwin-' + arch);
    mkdirSync(folder);
    const engine = 'engine-' + arch;
    const desktop = 'desktop-' + arch;
    const info = {
      arch, version: 1, node: 'v24.24.0', inputs: digest('same project'),
      engine: digest(engine), desktop: digest(desktop),
      ...(arch === 'x64' ? overrides : {}),
    };
    writeFileSync(join(folder, files[0]), engine);
    writeFileSync(join(folder, files[1]), desktop);
    writeFileSync(join(folder, files[2]), JSON.stringify(info));
    writeSums(folder);
  }
  return dist;
}

test('universal preflight accepts different slices from matching inputs without creating output', t => {
  const dist = pair(t);
  const { arm, intel, output } = verifyMacPair(dist);
  assert.equal(arm, join(dist, 'darwin-arm64'));
  assert.equal(intel, join(dist, 'darwin-x64'));
  assert.equal(output, join(dist, 'darwin-universal'));
  assert.equal(existsSync(output), false);
  mkdirSync(output);
  assert.throws(() => verifyMacPair(dist), /已有/);
});

test('universal preflight rejects mismatched Node, source, architecture or metadata', t => {
  for (const overrides of [{ node: 'v24.8.0' }, { inputs: digest('different Web assets') }]) {
    assert.throws(() => verifyMacPair(pair(t, overrides)), /相同/);
  }
  for (const overrides of [{ arch: 'arm64' }, { version: 2 }, { node: null }, { inputs: '' }]) {
    assert.throws(() => verifyMacPair(pair(t, overrides)), /同一轮/);
  }
});

test('universal preflight rejects modified inputs, including files with regenerated checksum lists', t => {
  for (const file of files) {
    const dist = pair(t);
    const folder = join(dist, 'darwin-x64');
    appendFileSync(join(folder, file), 'changed');
    assert.throws(() => verifyMacPair(dist), /校验失败/);
    if (file !== files[2]) {
      writeSums(folder);
      assert.throws(() => verifyMacPair(dist), /同一轮/);
    }
  }
  const dist = pair(t);
  appendFileSync(join(dist, 'darwin-arm64', 'SHA256SUMS'), digest('conflict') + '  ruddan\n');
  assert.throws(() => verifyMacPair(dist), /校验失败/);
});
