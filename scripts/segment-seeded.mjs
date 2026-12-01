// Classical seed-driven segmentation: connected-threshold region growing over an existing volume.
//
//   node scripts/segment-seeded.mjs <dataset dir> [options]
//
// Reads the volume.nii.gz that the normal pipeline already produced and writes a *separate* label
// map beside it. Nothing the pipeline wrote is touched or rewritten, so a segmentation run can be
// repeated with different parameters as often as you like without disturbing a working dataset.
//
// The method is the classical one - the same idea as 3D Slicer's "Grow from seeds": start at a voxel
// the operator nominates, and absorb every neighbour whose value falls inside a band, repeating
// outwards until nothing new joins. What it gives you is the *connected* part of a Hounsfield range,
// which is what separates one bone from the bone next to it, or the lungs from the air around the
// patient - something a plain threshold cannot do.
//
// Options:
//   --seed x,y,z          Seed voxel, repeatable; each seed becomes its own label (1, 2, 3, ...)
//   --auto <preset,...>   Place seeds automatically, one label per preset. --list shows them all
//   --list                Print the preset table and exit
//   --range lo,hi         Hounsfield band to grow through (default: from the preset, or the seed)
//   --tolerance N         Band as seed value +/- N, when --range is not given (default 150)
//   --connectivity 6|26   Neighbourhood (default 6: faces only, less leakage)
//   --max-voxels N        Stop a runaway region (default 60% of the volume)
//   --out <name>          Output filename (default segmentation.nii.gz)
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

// The engine lives in the server's own utils so the script and the upload pipeline share one
// implementation - and one set of results.
import { PRESETS, grow, autoSeed } from '../src/utils/segmentation.js';

const args = process.argv.slice(2);
const datasetDir = args.find(a => !a.startsWith('--'));

if (!datasetDir && !process.argv.includes('--list')) {
    console.error('usage: node scripts/segment-seeded.mjs <dataset dir> [--auto <preset,...>] [--seed x,y,z] ...');
    console.error('       node scripts/segment-seeded.mjs --list     (the presets and what each one cannot do)');
    process.exit(1);
}

function option(name, fallback = null) {
    const index = args.indexOf('--' + name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

function options(name) {
    const found = [];
    for (let i = 0; i < args.length; i++)
        if (args[i] === '--' + name && args[i + 1]) found.push(args[i + 1]);
    return found;
}

const DT_UINT8 = 2;


// ---------------------------------------------------------------------------------------- reading

function readVolume(file) {
    const raw = fs.readFileSync(file);
    const buf = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

    if (view.getInt32(0, true) !== 348)
        throw new Error(`${file}: not a NIfTI-1 header`);

    const datatype = view.getInt16(70, true);
    const bitpix = view.getInt16(72, true);
    const offset = Math.floor(view.getFloat32(108, true));
    const dims = [view.getInt16(42, true), view.getInt16(44, true), view.getInt16(46, true)];
    const spacing = [view.getFloat32(80, true), view.getFloat32(84, true), view.getFloat32(88, true)];
    const count = dims[0] * dims[1] * dims[2];

    const bytes = buf.buffer.slice(buf.byteOffset + offset, buf.byteOffset + offset + count * bitpix / 8);
    let voxels;
    if (datatype === 4) voxels = new Int16Array(bytes);
    else if (datatype === 16) voxels = new Float32Array(bytes);
    else if (datatype === 512) voxels = new Uint16Array(bytes);
    else throw new Error(`${file}: unsupported datatype ${datatype}`);

    // The first 348 bytes are kept verbatim and reused for the label map, so every geometry field -
    // spacing, origin, the qform and sform matrices - is identical by construction. A segmentation
    // that does not sit exactly on its volume is worse than none at all, and re-deriving those
    // fields is the obvious way to get it subtly wrong.
    return { voxels, dims, spacing, datatype, header: Buffer.from(buf.subarray(0, 348)) };
}

// ---------------------------------------------------------------------------------------- growing


// ------------------------------------------------------------------------------------- auto seeds


// ------------------------------------------------------------------------------------------- main

if (args.includes('--list')) {
    console.log('Hounsfield presets, densest first:\n');
    for (const [name, preset] of Object.entries(PRESETS)) {
        const band = `${preset.range[0]}..${preset.range[1]}`.padEnd(14);
        console.log(`  ${name.padEnd(10)} ${band} ${preset.describe}`);
        console.log(`  ${' '.repeat(10)} ${' '.repeat(14)} ${preset.note}\n`);
    }
    console.log('Several at once, each becoming its own label:');
    console.log('  node scripts/segment-seeded.mjs <dir> --auto metal,bone,fat');
    console.log('Where bands overlap the earlier label keeps the voxel, so list the denser tissue first.');
    process.exit(0);
}

const volumePath = path.join(datasetDir, 'volume.nii.gz');
if (!fs.existsSync(volumePath)) {
    console.error(`no volume.nii.gz in ${datasetDir}`);
    process.exit(1);
}

console.log(`reading ${volumePath}`);
const { voxels, dims, spacing, header } = readVolume(volumePath);
const total = dims[0] * dims[1] * dims[2];
console.log(`  ${dims.join(' x ')} voxels, spacing ${spacing.map(s => s.toFixed(3)).join(' x ')} mm`);

const connectivity = parseInt(option('connectivity', '6'), 10);
const tolerance = parseInt(option('tolerance', '150'), 10);
const maxVoxels = parseInt(option('max-voxels', String(Math.floor(total * 0.6))), 10);

const requested = (option('auto') || '').split(',').map(name => name.trim()).filter(Boolean);
for (const name of requested) {
    if (!PRESETS[name]) {
        console.error(`unknown preset '${name}' - run with --list to see them all`);
        process.exit(1);
    }
}

// Every preset here is a Hounsfield figure, and Hounsfield units only exist on CT. MR intensities
// are arbitrary and differ between sequences, so a band like "fat is -190..-30" is meaningless
// there - it would still grow something, which is the dangerous part.
if (requested.length > 0) {
    let min = Infinity;
    for (let i = 0; i < voxels.length; i += 997)
        if (voxels[i] < min) min = voxels[i];

    if (min > -500) {
        console.warn(`  WARNING: lowest sampled value is ${min}, so this is probably not CT. The ` +
                     'presets are Hounsfield bands and will not mean anything here - use --seed with ' +
                     '--tolerance instead.');
    }
}

// Doubles as scratch for the automatic seed search, which grows candidate regions into it and wipes
// it before the real run.
const labels = new Uint8Array(total);
const started = Date.now();

/** Every seed to grow, in label order: where it starts, what band, and what to call it. */
const plan = [];

const manualBand = option('range')
    ? option('range').split(',').map(Number)
    : null;

for (const text of options('seed')) {
    const parts = text.split(',').map(n => parseInt(n, 10));
    if (parts.length !== 3 || parts.some(n => !Number.isInteger(n))) {
        console.error(`bad --seed '${text}', expected x,y,z`);
        process.exit(1);
    }
    plan.push({ seed: parts, band: manualBand, describe: 'seed ' + text });
}

for (const name of requested) {
    const preset = PRESETS[name];
    console.log(`looking for a ${preset.describe} seed...`);
    console.log(`  note: ${preset.note}`);

    const found = autoSeed(voxels, dims, name, labels, connectivity, maxVoxels);
    if (!found) {
        console.warn(`  nothing in the ${preset.range.join('..')} HU band - skipping ${name}`);
        continue;
    }

    const value = voxels[found[0] + dims[0] * (found[1] + dims[1] * found[2])];
    console.log(`  seed at ${found.join(',')} (${value} HU)`);
    plan.push({ seed: found, band: manualBand ?? preset.range, describe: name });
}

if (plan.length === 0) {
    console.error('nothing to grow from: pass --auto <preset,...> or --seed x,y,z (--list shows presets)');
    process.exit(1);
}

// The searches above used this as scratch; from here it holds the real result.
labels.fill(0);
let labelled = 0;

for (let i = 0; i < plan.length; i++) {
    const { seed, describe } = plan[i];
    const [sx, sy, sz] = seed;

    if (sx < 0 || sy < 0 || sz < 0 || sx >= dims[0] || sy >= dims[1] || sz >= dims[2]) {
        console.error(`  seed ${seed.join(',')} is outside the volume`);
        continue;
    }

    const seedValue = voxels[sx + dims[0] * (sy + dims[1] * sz)];
    const band = plan[i].band ?? [seedValue - tolerance, seedValue + tolerance];

    console.log(`label ${i + 1} (${describe}): growing from ${seed.join(',')} through ` +
                `${band[0]}..${band[1]} HU (${connectivity}-connected)`);

    const result = grow(voxels, dims, seed, band, i + 1, labels, connectivity, maxVoxels);

    if (result.rejected) {
        console.error(`  seed value ${result.seedValue} HU is outside the band - nothing grown`);
        continue;
    }

    labelled += result.count;
    const [bx0, by0, bz0, bx1, by1, bz1] = result.bounds;
    const mm = (result.count * spacing[0] * spacing[1] * spacing[2]) / 1000;

    console.log(`  ${result.count.toLocaleString()} voxels (${(result.count / total * 100).toFixed(2)}% of the ` +
                `volume, ${mm.toFixed(1)} mL), bounds x ${bx0}..${bx1}, y ${by0}..${by1}, z ${bz0}..${bz1}`);

    if (result.count === 0)
        console.warn('  nothing grew - the seed is isolated at this band');

    if (result.overflowed)
        console.warn('  STOPPED at the voxel cap - the region leaked. Narrow the band, or use ' +
                     '--connectivity 6 if it was 26.');
}

// ------------------------------------------------------------------------------------------ write

// The source header verbatim, with only what describes the *data* changed. Everything positional is
// left exactly as the volume had it.
const out = Buffer.from(header);
out.writeInt16LE(DT_UINT8, 70);   // datatype
out.writeInt16LE(8, 72);          // bitpix
out.writeFloatLE(1.0, 112);       // scl_slope - label values are indices, never scaled
out.writeFloatLE(0.0, 116);       // scl_inter
out.writeFloatLE(0, 124);         // cal_max
out.writeFloatLE(0, 128);         // cal_min
out.write('seeded region growing'.padEnd(80, '\0'), 148, 80, 'ascii');

const outName = option('out', 'segmentation.nii.gz');
const outPath = path.join(datasetDir, outName);

if (path.resolve(outPath) === path.resolve(volumePath)) {
    console.error('refusing to write over volume.nii.gz');
    process.exit(1);
}

const body = Buffer.concat([out, Buffer.alloc(4), Buffer.from(labels.buffer, labels.byteOffset, labels.length)]);
fs.writeFileSync(outPath, zlib.gzipSync(body, { level: 6 }));

const seconds = (Date.now() - started) / 1000;
console.log(`\nwrote ${outPath}`);
console.log(`  labels: ${plan.map((p, i) => `${i + 1}=${p.describe}`).join(', ')}`);
console.log(`  ${labelled.toLocaleString()} voxels labelled, ` +
            `${(fs.statSync(outPath).size / 1048576).toFixed(1)} MB, ${seconds.toFixed(1)}s`);
console.log(`  volume.nii.gz untouched (${(fs.statSync(volumePath).size / 1048576).toFixed(1)} MB)`);
