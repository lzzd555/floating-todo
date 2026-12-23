import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function computeIosVersion(rawVer) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z]+)\.?(\d+))?$/.exec(String(rawVer).trim());
  if (!m) throw new Error(`Unsupported version format: ${rawVer}`);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const channel = (m[4] || '').toLowerCase();
  const num = m[5] !== undefined ? Number(m[5]) : 0;
  const suffix = !channel
    ? 99
    : channel.startsWith('alpha')
      ? 1 + Math.min(num, 28)
      : channel.startsWith('beta')
        ? 30 + Math.min(num, 29)
        : 60 + Math.min(num, 38);
  return {
    shortVer: `${major}.${minor}.${patch}`,
    buildVer: major * 1000000 + minor * 10000 + patch * 100 + suffix,
  };
}

test('all package, lockfile, Cargo, and Tauri manifests share the exact same version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const pkgLock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const tauriConf = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const cargoToml = readFileSync(new URL('../src-tauri/Cargo.toml', import.meta.url), 'utf8');
  const cargoLock = readFileSync(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8');

  const expected = pkg.version;
  assert.equal(pkgLock.version, expected);
  assert.equal(pkgLock.packages[''].version, expected);
  assert.equal(tauriConf.version, expected);
  assert.match(cargoToml, new RegExp(`^version = "${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"$`, 'm'));
  assert.match(
    cargoLock,
    new RegExp(`\\[\\[package\\]\\]\\nname = "floating-todo"\\nversion = "${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
  );
});

test('release.yml handles dotted prerelease tags (-rc.1) for iOS build numbers and GitHub prerelease/latest flags', () => {
  const releaseYml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(releaseYml, /prerelease:\s*\$\{\{\s*contains\(github\.ref_name,\s*'-'\)\s*\}\}/, 'tauri-action sets prerelease');
  assert.ok(releaseYml.includes('--prerelease --latest=false'), 'publish explicitly marks prerelease and protects Latest');
  assert.ok(releaseYml.includes('(?:-([a-zA-Z]+)\\.?(\\d+))?$'), 'iOS sync regex supports dotted prereleases like -rc.1');

  const alpha1 = computeIosVersion('0.5.0-alpha.1');
  const beta1 = computeIosVersion('0.5.0-beta.1');
  const rc1 = computeIosVersion('0.5.0-rc.1');
  const rc2 = computeIosVersion('0.5.0-rc.2');
  const stable = computeIosVersion('0.5.0');
  const legacyRc8 = computeIosVersion('0.4.2-rc8');

  assert.equal(rc1.shortVer, '0.5.0');
  assert.ok(legacyRc8.buildVer < alpha1.buildVer);
  assert.ok(alpha1.buildVer < beta1.buildVer);
  assert.ok(beta1.buildVer < rc1.buildVer);
  assert.ok(rc1.buildVer < rc2.buildVer);
  assert.ok(rc2.buildVer < stable.buildVer);

  // Release decoupling: Windows & Android depend only on Linux gates (not blocked by macOS runner queue)
  const testsYml = readFileSync(new URL('../.github/workflows/tests.yml', import.meta.url), 'utf8');
  assert.ok(testsYml.includes("inputs.scope != 'linux'"), 'tests.yml skips native-macos-ios when scope=linux');
  assert.ok(testsYml.includes("inputs.scope != 'macos-ios'"), 'tests.yml skips Linux jobs when scope=macos-ios');
  assert.match(releaseYml, /release-windows:\s*\n\s*needs:\s*\[tests-linux\]/);
  assert.match(releaseYml, /release-android:\s*\n\s*needs:\s*\[tests-linux\]/);
  assert.match(releaseYml, /release-macos:\s*\n\s*needs:\s*\[tests-linux,\s*tests-macos-ios\]/);
  assert.match(releaseYml, /release-ios:\s*\n\s*needs:\s*\[tests-linux,\s*tests-macos-ios\]/);
});
