// Runs the pipeline's segmentation step over datasets that were uploaded before it existed.
//
//   node scripts/segment-existing.mjs [dataset dir ...]
//
// With no arguments it does every folder under public/uploads. Each dataset's volume.nii.gz is read
// back into the shape the pipeline hands its converters - a raw float32 file plus the geometry - so
// this runs exactly the same code path a fresh upload would, rather than a second implementation of
// it. Nothing already in the folder is modified; the label maps go into a new seg/ subfolder.
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { convertToSegments } from '../src/converters/segments.js';
import { UPLOADS_DIR } from '../src/config.js';

const requested = process.argv.slice(2).filter(a => !a.startsWith('--'));

const datasets = requested.length > 0
    ? requested
    : fs.readdirSync(UPLOADS_DIR)
        .map(name => path.join(UPLOADS_DIR, name))
        .filter(dir => fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'volume.nii.gz')));

if (datasets.length === 0) {
    console.error('no datasets with a volume.nii.gz found');
    process.exit(1);
}

console.log(`${datasets.length} dataset(s)\n`);
const summary = [];

for (const dir of datasets) {
    const name = path.basename(dir);
    const niftiPath = path.join(dir, 'volume.nii.gz');
    const started = Date.now();

    console.log(`--- ${name}`);

    let tempFilePath = null;
    try {
        const buf = zlib.gunzipSync(fs.readFileSync(niftiPath));
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

        const dims = [view.getInt16(42, true), view.getInt16(44, true), view.getInt16(46, true)];
        const spacing = [view.getFloat32(80, true), view.getFloat32(84, true), view.getFloat32(88, true)];
        const datatype = view.getInt16(70, true);
        const offset = Math.floor(view.getFloat32(108, true));
        const count = dims[0] * dims[1] * dims[2];

        const bytes = buf.buffer.slice(buf.byteOffset + offset, buf.byteOffset + offset + count * (datatype === 4 ? 2 : 4));
        const source = datatype === 4 ? new Int16Array(bytes) : new Float32Array(bytes);

        // The converters read a raw float32 file, so write the voxels back out as one.
        let min = Infinity, max = -Infinity;
        const floats = new Float32Array(count);
        for (let i = 0; i < count; i++) {
            const value = source[i];
            floats[i] = value;
            if (value < min) min = value;
            if (value > max) max = value;
        }

        tempFilePath = path.join(os.tmpdir(), `segment_existing_${Date.now()}.raw`);
        fs.writeFileSync(tempFilePath, Buffer.from(floats.buffer));

        const volume = {
            tempFilePath,
            dimensions: { columns: dims[0], rows: dims[1], depth: dims[2] },
            spacing,
            origin: [0, 0, 0],
            stats: { min, max, allIntegral: true },
        };

        // The modality decides which preset family applies. A fresh upload gets it from the DICOM
        // the pipeline is holding; here it comes back out of the info file written alongside.
        let modality = null;
        try {
            const info = JSON.parse(fs.readFileSync(path.join(dir, 'dicom_info.json'), 'utf8'));
            modality = (info.files || []).map(f => f?.dicomInfo?.Modality).find(Boolean) ?? null;
        } catch {
            // No info file: the converter falls back to reading the voxels.
        }

        const result = await convertToSegments(volume, dir, niftiPath, modality);
        const seconds = (Date.now() - started) / 1000;

        summary.push({
            name,
            dims: dims.join('x'),
            range: `${min}..${max}`,
            modality: modality || 'unknown',
            segments: result.skipped ? 'skipped' : String(result.count),
            seconds: seconds.toFixed(1),
        });
    } catch (error) {
        console.error(`  FAILED: ${error.message}`);
        summary.push({ name, dims: '-', range: '-', segments: 'failed', seconds: '-' });
    } finally {
        if (tempFilePath) { try { fs.unlinkSync(tempFilePath); } catch {} }
    }

    console.log('');
}

console.log('=== summary ===');
for (const row of summary) {
    console.log(`  ${row.name.padEnd(34)} ${(row.modality || '-').padEnd(4)} ${row.dims.padEnd(14)} ` +
                `${row.range.padEnd(14)} ${String(row.segments).padEnd(10)} ${row.seconds}s`);
}
