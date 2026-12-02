import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve('.');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const releaseDir = path.join(rootDir, 'release');

execFileSync(process.execPath, [path.join(rootDir, 'scripts', 'build.mjs'), '--target=all', '--release'], {
  cwd: rootDir,
  stdio: 'inherit',
});

fs.mkdirSync(releaseDir, { recursive: true });

const pyScript = `
import os, sys, zipfile
src_dir, out_zip = sys.argv[1], sys.argv[2]
if os.path.exists(out_zip):
    os.remove(out_zip)
with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root, dirs, files in os.walk(src_dir):
        dirs.sort()
        for fn in sorted(files):
            if fn.endswith('.map'):
                continue
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, src_dir).replace('\\\\', '/')
            zf.write(full, rel)
print(f'Packaged {out_zip} ({os.path.getsize(out_zip)} bytes)')
`;

for (const browser of ['chrome', 'firefox']) {
  const srcDir = path.join(rootDir, 'dist', browser);
  const outZip = path.join(releaseDir, `TrackerPath-v${pkg.version}-${browser}.zip`);
  execFileSync('python', ['-c', pyScript, srcDir, outZip], {
    cwd: rootDir,
    stdio: 'inherit',
  });
}
