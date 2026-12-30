import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Build the installer from the signed copy. No user folders or running services
// are needed and no existing image is overwritten by hdiutil.
export function createMacImage(app, output) {
  const temp = mkdtempSync(join(dirname(output), '.mac-image-'));
  try {
    const volume = join(temp, 'volume');
    const target = join(volume, 'Ruddan.app');
    mkdirSync(volume);
    execFileSync('/usr/bin/ditto', [app, target]);
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', target]);
    symlinkSync('/Applications', join(volume, 'Applications'));
    execFileSync('/usr/bin/hdiutil', [
      'create', '-quiet', '-volname', 'Ruddan', '-format', 'UDZO', '-imagekey', 'zlib-level=5',
      '-fs', 'HFS+', '-srcfolder', volume, output,
    ], { stdio: 'inherit' });
    execFileSync('/usr/bin/hdiutil', ['verify', '-quiet', output], { stdio: 'inherit' });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
