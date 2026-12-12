// Runs every *.test.mjs file in this folder, one after another (they share
// local ports), and fails if any check fails.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const files = readdirSync(dir).filter(f => f.endsWith('.test.mjs')).sort();
let failed = 0;
let passed = 0;
for (const file of files) {
    const run = spawnSync(process.execPath, [file], { cwd: dir, encoding: 'utf8', timeout: 180000 });
    const oks = (run.stdout.match(/^ok:/gm) || []).length;
    passed += oks;
    if (run.status === 0) {
        console.log(`✓ ${file} (${oks} checks)`);
    } else {
        failed += 1;
        console.log(`✗ ${file}\n${run.stdout}\n${run.stderr}`);
    }
}
console.log(`\n${passed} checks passed in ${files.length} files${failed ? `, ${failed} file(s) failed` : ''}`);
process.exit(failed ? 1 : 0);
