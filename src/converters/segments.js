import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import {
    PRESETS, MR_PRESETS, PET_PRESETS,
    autoSeed, grow, growConfidence, percentileThresholds,
} from '../utils/segmentation.js';

/**
 * Above this many voxels the segmentation runs on a half-resolution copy.
 *
 * Region growing needs the whole volume addressable at once, which a streaming converter does not.
 * A 501-slice CT is 131 M voxels: 251 MB to hold as int16 plus 125 MB of labels, on top of whatever
 * else the pipeline is doing. Halving each axis divides that by eight and costs nothing that matters
 * for an overlay - the label map keeps its position in world space because the spacing doubles with
 * it. Structures thinner than about 2 mm are the price, which is why full resolution is kept for
 * everything that fits.
 */
const MAX_VOXELS_FULL_RES = 64 * 1024 * 1024;

const DT_UINT8 = 2;

/** Everything worth trying on a CT, densest first so an overlap resolves to the more specific claim. */
const DEFAULT_PRESETS = [
    'metal', 'cortical', 'bone', 'calcium', 'vessels', 'blood',
    'brain', 'muscle', 'soft', 'fluid', 'fat', 'lung', 'air',
];

/**
 * Reads the pipeline's raw float32 volume into memory as int16.
 *
 * int16 rather than float32 because these are Hounsfield units - integers by construction after the
 * rescale - and it halves the largest allocation in the step.
 */
function loadVoxels(tempFilePath, dims, downsample) {
    const [nx, ny, nz] = dims;
    const source = fs.openSync(tempFilePath, 'r');

    try {
        if (downsample === 1) {
            const voxels = new Int16Array(nx * ny * nz);
            const slice = Buffer.alloc(nx * ny * 4);

            for (let z = 0; z < nz; z++) {
                fs.readSync(source, slice, 0, slice.length, z * slice.length);
                const floats = new Float32Array(slice.buffer, slice.byteOffset, nx * ny);
                voxels.set(floats, z * nx * ny);
            }

            return { voxels, dims: [nx, ny, nz] };
        }

        // Half resolution: the maximum of each 2x2x2 block, not the average. A mean would dilute a
        // thin bright structure - a rib, a vessel wall - below the band that is meant to catch it,
        // and losing those is exactly what makes a downsampled segmentation useless.
        const hx = Math.ceil(nx / 2), hy = Math.ceil(ny / 2), hz = Math.ceil(nz / 2);
        const voxels = new Int16Array(hx * hy * hz).fill(-32768);
        const slice = Buffer.alloc(nx * ny * 4);

        for (let z = 0; z < nz; z++) {
            fs.readSync(source, slice, 0, slice.length, z * slice.length);
            const floats = new Float32Array(slice.buffer, slice.byteOffset, nx * ny);
            const hz0 = z >> 1;

            for (let y = 0; y < ny; y++) {
                const row = y * nx;
                const hy0 = y >> 1;
                for (let x = 0; x < nx; x++) {
                    const index = (x >> 1) + hx * (hy0 + hy * hz0);
                    const value = floats[row + x];
                    if (value > voxels[index]) voxels[index] = value;
                }
            }
        }

        return { voxels, dims: [hx, hy, hz] };
    } finally {
        fs.closeSync(source);
    }
}

/**
 * Builds the label map's NIfTI header from the volume's own, so the two line up exactly.
 *
 * The geometry fields are copied rather than recomputed - re-deriving the spacing, the origin and the
 * two orientation matrices is the obvious way to end up with a segmentation that sits a voxel off its
 * volume, and nothing about the result would look wrong until someone measured with it.
 */
function labelHeader(volumeNiftiPath, downsample) {
    const raw = fs.readFileSync(volumeNiftiPath);

    // Only the first 348 bytes are wanted, so only the front of the stream is decompressed. That
    // needs Z_SYNC_FLUSH: handed a deliberately truncated gzip stream, the default finish flush
    // treats the missing tail as a corrupt file and throws.
    const buf = raw[0] === 0x1f && raw[1] === 0x8b
        ? zlib.gunzipSync(raw.subarray(0, 8192), { finishFlush: zlib.constants.Z_SYNC_FLUSH })
        : raw;

    const header = Buffer.from(buf.subarray(0, 348));

    header.writeInt16LE(DT_UINT8, 70);
    header.writeInt16LE(8, 72);
    header.writeFloatLE(1.0, 112);   // scl_slope - a label is an index, never scaled
    header.writeFloatLE(0.0, 116);
    header.writeFloatLE(0, 124);     // cal_max
    header.writeFloatLE(0, 128);     // cal_min
    header.write('seeded region growing'.padEnd(80, '\0'), 148, 80, 'ascii');

    if (downsample !== 1) {
        // Half the voxels along each axis, each twice the size, so the label map covers the same
        // physical space. srow carries the same scale, and must move with pixdim or the overlay
        // lands at half the size in anything that reads the affine.
        for (const offset of [80, 84, 88]) header.writeFloatLE(header.readFloatLE(offset) * 2, offset);
        header.writeFloatLE(header.readFloatLE(280) * 2, 280);
        header.writeFloatLE(header.readFloatLE(300) * 2, 300);
        header.writeFloatLE(header.readFloatLE(320) * 2, 320);
    }

    return header;
}

function writeLabelFile(header, dims, labels, outputPath) {
    const out = Buffer.from(header);
    out.writeInt16LE(dims[0], 42);
    out.writeInt16LE(dims[1], 44);
    out.writeInt16LE(dims[2], 46);

    const body = Buffer.concat([out, Buffer.alloc(4), Buffer.from(labels.buffer, labels.byteOffset, labels.length)]);
    fs.writeFileSync(outputPath, zlib.gzipSync(body, { level: 6 }));
    return fs.statSync(outputPath).size;
}

/**
 * Segments an uploaded series into one label file per tissue preset, plus a manifest describing them.
 *
 * Every preset is a Hounsfield band, so this only means anything on CT. On MR the same numbers would
 * still grow something - which is worse than growing nothing - so the whole step is skipped.
 */
export async function convertToSegments(volume, dirPath, volumeNiftiPath, modality = null) {
    const { rows, columns, depth } = volume.dimensions;
    const fullVoxels = rows * columns * depth;

    const outputDir = path.join(dirPath, 'seg');
    fs.mkdirSync(outputDir, { recursive: true });

    const manifest = {
        generated: new Date().toISOString(),
        method: 'seeded region growing (connected threshold)',
        modality: 'CT',
        resolution: 'full',
        segments: [],
        skipped: [],
    };

    // The tag if the caller has it, and the voxels as the fallback: only CT has air at -1000, so a
    // volume reaching well below zero is a CT whatever the header claims, and one that does not
    // cannot be read in Hounsfield units however it is labelled.
    const looksLikeCt = volume.stats.min <= -500;
    const kind = modality === 'PT' ? 'PET'
        : modality === 'MR' ? 'MR'
        : looksLikeCt ? 'CT'
        : modality === 'CT' ? 'CT'
        : 'MR';   // unknown and not Hounsfield: treat it as a relative-intensity image

    manifest.modality = kind;

    if (kind === 'CT' && !looksLikeCt) {
        manifest.skipped.push({
            reason: `tagged CT but the lowest value is ${volume.stats.min}, so these are not Hounsfield units`,
        });
        fs.writeFileSync(path.join(outputDir, 'segments.json'), JSON.stringify(manifest, null, 2));
        console.log('Segmentation skipped: tagged CT but not in Hounsfield units');
        return { count: 0, skipped: true };
    }

    const downsample = fullVoxels > MAX_VOXELS_FULL_RES ? 2 : 1;
    manifest.resolution = downsample === 1 ? 'full' : 'half';

    if (downsample !== 1) {
        // Said plainly in the manifest because the numbers are the part that misleads. Each half-res
        // voxel takes the maximum of the eight it replaces, which is what keeps a rib from vanishing -
        // and it also means any block merely touching dense tissue becomes dense tissue, so the
        // millilitres for bone and calcium read high. Good for looking at, not for measuring.
        manifest.caveat = 'half resolution: volumes of dense tissue are over-estimated because each ' +
                          'block takes the maximum of the voxels it replaces';
    }

    console.log(`Segmenting ${columns}x${rows}x${depth}` +
                (downsample === 1 ? '' : ' at half resolution (too large to hold at full)'));

    const { voxels, dims } = loadVoxels(volume.tempFilePath, [columns, rows, depth], downsample);
    const header = labelHeader(volumeNiftiPath, downsample);

    const [sx, sy, sz] = volume.spacing;
    const mlPerVoxel = (sx * sy * sz * downsample ** 3) / 1000;
    const total = dims[0] * dims[1] * dims[2];
    const cap = Math.floor(total * 0.6);

    // One file per tissue, and each grown on a clean map.
    //
    // Sharing one label map across the presets - which is what a single multi-label file wants, since
    // a voxel can only carry one number - starves everything after the first claimant: bone takes
    // 200..3000 HU, and calcium at 130..400 is then left with a sliver and reports seventeen voxels.
    // Independent files have no such constraint, so each preset sees the whole volume and the overlap
    // between bands is represented honestly, by the same voxel appearing in two segments.
    const labels = new Uint8Array(total);

    // Anything smaller than this is a speck of noise rather than a structure, and listing it as a
    // segment invites someone to load an empty-looking overlay and wonder what went wrong.
    const MIN_VOXELS = 500;

    // What to try, and how to grow it, depends on whether the numbers mean anything absolute.
    //
    //   CT  - Hounsfield bands, fixed, because water is 0 and air is -1000 on every scanner.
    //   PET - bands at the top of this study's own uptake distribution, which is close to how
    //         lesions are actually outlined; a fixed SUV cut would need dose and weight corrections
    //         that are no longer in the voxels by this point.
    //   MR  - a seed found from the histogram, then confidence-connected growth, which re-estimates
    //         its band from the region instead of assuming one. Nothing else transfers between
    //         sequences: the same tissue has no fixed value from one to the next.
    let plan;
    if (kind === 'CT') {
        plan = DEFAULT_PRESETS.map(name => ({
            name,
            describe: PRESETS[name].describe,
            note: PRESETS[name].note,
            band: PRESETS[name].range,
            adaptive: false,
        }));
    } else {
        const family = kind === 'PET' ? PET_PRESETS : MR_PRESETS;
        const wanted = family.flatMap(entry => entry.fractions ?? [entry.fraction]);
        const stats = percentileThresholds(voxels, wanted);

        manifest.background = Number(stats.background.toFixed(2));
        manifest.intensityRange = [Number(stats.min.toFixed(2)), Number(stats.max.toFixed(2))];

        plan = family.map(entry => {
            // PET bands run from their floor to the top of the range, which is what "the top 5% of
            // uptake" means. MR bands are closed at both ends, because there a band open to the
            // maximum is not "dark tissue" - it is dark tissue plus everything brighter.
            const band = entry.fractions
                ? [stats.thresholds[entry.fractions[0]], stats.thresholds[entry.fractions[1]]]
                : [stats.thresholds[entry.fraction], stats.max];

            return {
                name: entry.name,
                describe: entry.describe,
                note: entry.note,
                band,
                percentile: entry.fraction ?? entry.fractions[1],
                adaptive: kind === 'MR',

                // The adaptive band may tighten inside the percentile band but never widen past it.
                //
                // Letting it widen was tried twice and leaked twice: half the band width reached
                // below the background, and once an adaptive band touches air it grows through the
                // air and takes the whole volume. Confined this way, the confidence pass still earns
                // its place - it settles on the intensities the seed's own tissue actually occupies
                // and drops the outliers inside the band - and it cannot run away.
                bounds: entry.fractions ? [band[0], band[1]] : null,
            };
        });
    }

    for (const entry of plan) {
        const { name, band } = entry;
        labels.fill(0);

        const seed = autoSeed(voxels, dims, band, labels, 6, cap, () => {});
        if (!seed) {
            manifest.skipped.push({ name, reason: `nothing in ${band.map(v => Math.round(v)).join('..')}` });
            continue;
        }

        labels.fill(0);
        const result = entry.adaptive
            ? growConfidence(voxels, dims, seed, 1, labels,
                { connectivity: 6, maxVoxels: cap, bounds: entry.bounds })
            : grow(voxels, dims, seed, band, 1, labels, 6, cap);

        if (result.rejected || result.count < MIN_VOXELS) {
            manifest.skipped.push({
                name,
                reason: `only ${result.count ?? 0} voxels - too small to be the structure`,
            });
            continue;
        }

        const file = `${name}.nii.gz`;
        const bytes = writeLabelFile(header, dims, labels, path.join(outputDir, file));

        manifest.segments.push({
            name,
            describe: entry.describe,
            note: entry.note,
            file,
            range: (result.band ?? entry.band).map(v => Number(v.toFixed(2))),
            percentile: entry.percentile,
            adaptive: entry.adaptive,
            seed,
            voxels: result.count,
            millilitres: Number((result.count * mlPerVoxel).toFixed(1)),
            bounds: result.bounds,
            leaked: Boolean(result.overflowed),
            bytes,
        });

        console.log(`  ${name}: ${result.count.toLocaleString()} voxels, ` +
                    `${(result.count * mlPerVoxel).toFixed(0)} mL` +
                    (result.overflowed ? ' (STOPPED at the cap - leaked)' : ''));
    }

    fs.writeFileSync(path.join(outputDir, 'segments.json'), JSON.stringify(manifest, null, 2));

    const totalBytes = manifest.segments.reduce((sum, s) => sum + s.bytes, 0);
    console.log(`Segmentation: ${manifest.segments.length} of ${plan.length} ${kind} presets, ` +
                `${(totalBytes / 1048576).toFixed(1)} MB total`);

    return { count: manifest.segments.length, skipped: false };
}
