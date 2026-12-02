/**
 * Reclaims the space held by volume.vtk across existing uploads.
 *
 * Legacy VTK was written uncompressed, so each one cost more than the NIfTI, NRRD and VTI beside
 * it put together while holding exactly the same voxels. The pipeline no longer writes them; this
 * clears the ones already on disk.
 *
 * Nothing irreplaceable is touched: only files named volume.vtk, and only inside an upload folder
 * that still has at least one other copy of the same volume. A dataset whose VTK is somehow its
 * only volume file is left alone and reported, rather than being quietly emptied.
 *
 *   node scripts/drop-legacy-vtk.mjs            # report only, deletes nothing
 *   node scripts/drop-legacy-vtk.mjs --delete   # actually remove them
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uploadsDir = process.env.UPLOADS_DIR || path.join(here, '..', 'public', 'uploads');
const doDelete = process.argv.includes('--delete');

if (!fs.existsSync(uploadsDir)) {
    console.error(`No uploads directory at ${uploadsDir}`);
    process.exit(1);
}

const SIBLINGS = ['volume.nii.gz', 'volume.nii', 'volume.nrrd', 'volume.vti'];
const mb = bytes => (bytes / 1048576).toFixed(1).padStart(7) + ' MB';

let freed = 0, removed = 0, skipped = 0;
const rows = [];

for (const entry of fs.readdirSync(uploadsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;

    const folder = path.join(uploadsDir, entry.name);
    const vtk = path.join(folder, 'volume.vtk');
    if (!fs.existsSync(vtk)) continue;

    const size = fs.statSync(vtk).size;
    const keeps = SIBLINGS.filter(n => fs.existsSync(path.join(folder, n)));

    if (keeps.length === 0) {
        rows.push(`  SKIP  ${mb(size)}  ${entry.name}  - no other volume file, keeping it`);
        skipped++;
        continue;
    }

    rows.push(`  ${doDelete ? 'DROP' : 'would'}  ${mb(size)}  ${entry.name}  (keeps ${keeps.join(', ')})`);
    freed += size;
    removed++;

    if (doDelete) fs.unlinkSync(vtk);
}

console.log(`uploads: ${uploadsDir}\n`);
console.log(rows.length ? rows.join('\n') : '  no volume.vtk files found');
console.log(`\n${doDelete ? 'removed' : 'would remove'} ${removed} file(s), ` +
    `${doDelete ? 'freeing' : 'freeing about'} ${(freed / 1048576).toFixed(0)} MB` +
    (skipped ? `; ${skipped} kept for safety` : ''));

if (!doDelete && removed) console.log('\nnothing was deleted - re-run with --delete to do it');
