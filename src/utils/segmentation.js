// Seeded region growing: the engine behind both the segmentation script and the pipeline step.
//
// Shared on purpose. The presets are clinical numbers and the growth has several invariants that were
// arrived at by testing against real scans - a seed must sit inside a structure, the automatic search
// has to grow candidates rather than guess at one, the region must stop at a voxel cap. Two copies of
// that would be two sets of results, and the one nobody ran would be the one that was wrong.

/** Hounsfield bands for the presets. Conventional CT figures, not tuned to any one scanner. */
/**
 * Hounsfield bands, in the order that makes sense to run them: densest first, because where two
 * bands overlap the earlier label keeps the voxel, and the denser tissue is the more specific claim.
 *
 * These are the conventional figures, not calibrated to any one scanner - a band is a starting point
 * to be adjusted with --range once you see what a given series actually does. `note` is what the
 * method cannot do for that tissue, printed when the preset runs, because a segmentation that is
 * quietly wrong is worse than one you were warned about.
 */
export const PRESETS = {
    metal: {
        range: [2500, 32767], describe: 'metal / implants',
        note: 'nothing here on a scan without hardware - that is the expected result, not a failure',
    },
    cortical: {
        range: [600, 3000], describe: 'cortical bone',
        note: 'the dense outer shell only; the marrow inside it is soft tissue and is left out',
    },
    bone: {
        range: [200, 3000], describe: 'bone (cortical and trabecular)',
        note: 'one connected skeleton, so ribs arrive attached to the spine; metal comes with it',
    },
    calcium: {
        range: [130, 400], describe: 'calcification',
        note: 'the 130 HU floor is the calcium-scoring convention; it also catches contrast and bone edges',
    },
    vessels: {
        range: [150, 500], describe: 'contrast-enhanced vessels',
        note: 'needs a contrast phase. Without it, blood sits at 40-60 HU and is indistinguishable ' +
              'from muscle - and this band overlaps trabecular bone, so on a plain scan it returns ' +
              'the skeleton rather than nothing, which is the easier mistake to miss',
    },
    blood: {
        range: [40, 80], describe: 'blood / clot (unenhanced)',
        note: 'overlaps muscle and most organs almost exactly - expect it to grow well beyond blood',
    },
    brain: {
        range: [20, 45], describe: 'brain (grey and white matter)',
        note: 'head CT only, and the skull must not be in the band or the region escapes the cranium',
    },
    muscle: {
        range: [30, 70], describe: 'muscle',
        note: 'muscles touch each other and touch the organs, so one seed takes a whole compartment',
    },
    soft: {
        range: [10, 90], describe: 'soft tissue (muscle and organs)',
        note: 'organs are not separable from each other by density; this is one connected mass',
    },
    fluid: {
        range: [-15, 20], describe: 'fluid (water, CSF, simple cysts)',
        note: 'a cyst or a ventricle segments well; free fluid merges with whatever it touches',
    },
    fat: {
        range: [-190, -30], describe: 'fat',
        note: 'the subcutaneous layer is one connected shell, so a seed in it returns the whole shell ' +
              'rather than one depot - and the table mattress is foam, which sits in the same band ' +
              'and touches the skin, so expect it in the result',
    },
    lung: {
        range: [-900, -400], describe: 'lung',
        note: 'one lung per seed - the two are joined only through the trachea, whose lumen is below ' +
              'this band. Seed each side separately',
    },
    air: {
        range: [-1024, -900], describe: 'air (outside the patient, and bowel gas)',
        note: 'the air around the patient is one region and fills the scan; bowel gas needs its own seed',
    },

    // Everything of the patient that is not air: skin, fat, muscle, organs, bone together.
    //
    // Expect the scanner table in the result. The patient lies on it, both are well above -350 HU,
    // and they touch - so to a region grower they are one object, and no choice of seed separates
    // them. Splitting them needs a morphological step this script does not have. Useful as an
    // "everything but air" mask; not a body mask.
    body: {
        range: [-350, 3000], describe: 'body (will include the table)',
        note: 'the patient touches the table and both are in the band, so they come back as one object',
    },
};

/**
 * Connected-threshold region growing from one seed.
 *
 * Breadth-first over an explicit stack rather than recursion: a region in a 131-million-voxel
 * volume is millions of voxels deep, and the call stack would be gone long before the region was.
 */
export function grow(volume, dims, start, [lo, hi], label, labels, connectivity, maxVoxels) {
    const [nx, ny, nz] = dims;
    const [sx, sy, sz] = start;

    const seedIndex = sx + nx * (sy + ny * sz);
    const seedValue = volume[seedIndex];

    if (seedValue < lo || seedValue > hi)
        return { count: 0, seedValue, rejected: true };

    // Face neighbours only by default. Corner connectivity lets a region cross a diagonal single
    // voxel gap, which on a CT is usually noise rather than anatomy, and is how a bone segmentation
    // ends up leaking into the table the patient is lying on.
    const steps = connectivity === 26
        ? []
        : [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

    if (connectivity === 26)
        for (let dz = -1; dz <= 1; dz++)
            for (let dy = -1; dy <= 1; dy++)
                for (let dx = -1; dx <= 1; dx++)
                    if (dx || dy || dz) steps.push([dx, dy, dz]);

    let stack = new Int32Array(1 << 20);
    let top = 0;
    const push = index => {
        if (top === stack.length) {
            const bigger = new Int32Array(stack.length * 2);
            bigger.set(stack);
            stack = bigger;
        }
        stack[top++] = index;
    };

    labels[seedIndex] = label;
    push(seedIndex);

    let count = 0;
    const bounds = [sx, sy, sz, sx, sy, sz];

    while (top > 0) {
        const index = stack[--top];
        count++;

        if (count >= maxVoxels)
            return { count, seedValue, overflowed: true, bounds };

        const z = (index / (nx * ny)) | 0;
        const rest = index - z * nx * ny;
        const y = (rest / nx) | 0;
        const x = rest - y * nx;

        if (x < bounds[0]) bounds[0] = x;
        if (y < bounds[1]) bounds[1] = y;
        if (z < bounds[2]) bounds[2] = z;
        if (x > bounds[3]) bounds[3] = x;
        if (y > bounds[4]) bounds[4] = y;
        if (z > bounds[5]) bounds[5] = z;

        for (const [dx, dy, dz] of steps) {
            const nxx = x + dx, nyy = y + dy, nzz = z + dz;
            if (nxx < 0 || nyy < 0 || nzz < 0 || nxx >= nx || nyy >= ny || nzz >= nz)
                continue;

            const neighbour = nxx + nx * (nyy + ny * nzz);

            // Already claimed - by this region or by an earlier one. Earlier labels win, which keeps
            // the result deterministic and stops two seeds fighting over a shared boundary.
            if (labels[neighbour] !== 0)
                continue;

            const value = volume[neighbour];
            if (value < lo || value > hi)
                continue;

            labels[neighbour] = label;
            push(neighbour);
        }
    }

    return { count, seedValue, bounds };
}

/**
 * Picks a seed without an operator, by growing rather than by guessing.
 *
 * Choosing the most central in-range voxel seems reasonable and is not: the middle of a body CT is
 * mediastinum and bowel, so a lung seed lands in a pocket of bowel gas and grows a third of a
 * millilitre; the middle of a head is skull base, so a bone seed grows a lump of petrous bone and
 * never reaches the vault. Both look like plausible seeds and neither is the structure wanted.
 *
 * So this samples candidates across the volume, grows each one, and keeps whichever produced the
 * largest region - which is the definition of the structure being looked for. It is cheap because a
 * candidate already swallowed by an earlier region is skipped, so each connected component is grown
 * exactly once however many candidates land inside it.
 */
export function autoSeed(volume, dims, preset, scratch, connectivity, maxVoxels, log = console.log) {
    const [nx, ny, nz] = dims;
    // Either a named Hounsfield preset or an explicit [lo, hi] - MR and PET bands are computed from
    // the volume's own distribution and have no name to look up.
    const [lo, hi] = Array.isArray(preset) ? preset : PRESETS[preset].range;

    // A seed has to sit *inside* a structure, not merely be in range: the densest voxel in a body CT
    // is usually a surgical clip or a fleck of calcification with nothing attached to it, and a seed
    // there grows about a millilitre.
    //
    // One voxel of margin, not two. Two demands a structure five voxels thick, which a skull vault at
    // millimetre spacing is not - so every vault voxel was rejected, the only seeds left were in the
    // thick bone at the base, and the segmentation came back as barely half the skull.
    const solid = (x, y, z) => {
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
            const value = volume[(x + dx) + nx * ((y + dy) + ny * (z + dz))];
            if (value < lo || value > hi)
                return false;
        }
        return true;
    };

    let best = null;
    let bestCount = 0;
    let grown = 0;

    // Every sixth voxel along each axis. Fine enough to land on a structure a few voxels thick, which
    // is what the relaxed solidity test now admits.
    const step = 6;

    // Held well off the edges, because a scan's border holds the table, the padding value and the
    // edge of the reconstruction circle. A body seed placed there grew from the corner of the image
    // through the table and into the patient, and reported it as the body.
    const inset = axis => Math.max(2, Math.floor(axis * 0.05));
    const [mx, my, mz] = [inset(nx), inset(ny), inset(nz)];

    for (let z = mz; z < nz - mz; z += step) {
        for (let y = my; y < ny - my; y += step) {
            for (let x = mx; x < nx - mx; x += step) {
                const index = x + nx * (y + ny * z);
                if (scratch[index] !== 0)
                    continue;               // already part of a region grown from an earlier candidate

                const value = volume[index];
                if (value < lo || value > hi || !solid(x, y, z))
                    continue;

                const result = grow(volume, dims, [x, y, z], [lo, hi], 255, scratch, connectivity, maxVoxels);
                grown++;

                if (result.count > bestCount) {
                    bestCount = result.count;
                    best = [x, y, z];
                }
            }
        }
    }

    log(`  tried ${grown} candidate region(s); largest was ${bestCount.toLocaleString()} voxels`);
    scratch.fill(0);
    return best;
}

/**
 * Grows one region per preset into a single label map, in the order given.
 *
 * Where two bands overlap the earlier label keeps the voxel, so callers pass the densest tissue
 * first. Presets that find nothing are skipped rather than allowed to emit an empty label, and the
 * label numbers close up behind them - what each number means is in the returned list, never assumed.
 */
export function segmentAll({ voxels, dims, names, connectivity = 6, maxVoxels, log = () => {} }) {
    const total = dims[0] * dims[1] * dims[2];
    const labels = new Uint8Array(total);
    const cap = maxVoxels ?? Math.floor(total * 0.6);
    const found = [];

    for (const name of names) {
        const preset = PRESETS[name];
        if (!preset) {
            log(`  unknown preset '${name}' - skipped`);
            continue;
        }

        const seed = autoSeed(voxels, dims, name, labels, connectivity, cap, log);
        if (!seed) {
            log(`  ${name}: nothing in ${preset.range.join('..')} HU`);
            continue;
        }

        found.push({ name, preset, seed });
    }

    // The searches used the label map as scratch; from here it holds the real result.
    labels.fill(0);
    const results = [];

    for (let i = 0; i < found.length; i++) {
        const { name, preset, seed } = found[i];
        const label = results.length + 1;
        const result = grow(voxels, dims, seed, preset.range, label, labels, connectivity, cap);

        if (result.rejected || result.count === 0) {
            log(`  ${name}: seed rejected`);
            continue;
        }

        results.push({
            label,
            name,
            describe: preset.describe,
            note: preset.note,
            range: preset.range,
            seed,
            voxels: result.count,
            bounds: result.bounds,
            overflowed: Boolean(result.overflowed),
        });

        log(`  ${name}: label ${label}, ${result.count.toLocaleString()} voxels` +
            (result.overflowed ? ' (STOPPED at the cap - leaked)' : ''));
    }

    return { labels, results };
}


// ------------------------------------------------------- modalities without a calibrated scale

/**
 * Splits foreground from background by Otsu's method, on a histogram of the volume.
 *
 * MR and PET have no absolute scale - the same tissue reads differently on another sequence, scanner
 * or reconstruction - so a threshold has to come from the data in front of you. Otsu picks the split
 * that best separates the two populations by variance, which on these images is "patient" against
 * "air and noise", and needs nothing told to it about units.
 */
function otsuSplit(histogram, total) {
    let sum = 0;
    for (let i = 0; i < histogram.length; i++) sum += i * histogram[i];

    let sumBackground = 0, weightBackground = 0, best = 0, bestVariance = -1;

    for (let i = 0; i < histogram.length; i++) {
        weightBackground += histogram[i];
        if (weightBackground === 0) continue;

        const weightForeground = total - weightBackground;
        if (weightForeground === 0) break;

        sumBackground += i * histogram[i];
        const meanBackground = sumBackground / weightBackground;
        const meanForeground = (sum - sumBackground) / weightForeground;
        const variance = weightBackground * weightForeground *
            (meanBackground - meanForeground) * (meanBackground - meanForeground);

        if (variance > bestVariance) {
            bestVariance = variance;
            best = i;
        }
    }

    return best;
}

/**
 * Intensity thresholds at the given fractions of the volume's own distribution.
 *
 * Measured over the foreground only. Including the air would put every percentile down in the noise:
 * on a brain MR two thirds of the box is background, so the "90th percentile" of everything is still
 * dimmer than any tissue.
 */
export function percentileThresholds(voxels, fractions) {
    const BINS = 4096;
    let min = Infinity, max = -Infinity;

    for (let i = 0; i < voxels.length; i++) {
        const value = voxels[i];
        if (value < min) min = value;
        if (value > max) max = value;
    }

    const scale = (BINS - 1) / Math.max(1e-6, max - min);
    const histogram = new Float64Array(BINS);
    for (let i = 0; i < voxels.length; i++)
        histogram[Math.floor((voxels[i] - min) * scale)]++;

    const background = otsuSplit(histogram, voxels.length);

    let foreground = 0;
    for (let i = background + 1; i < BINS; i++) foreground += histogram[i];

    const thresholds = {};
    let seen = 0;
    let next = 0;
    const wanted = [...fractions].sort((a, b) => a - b);

    for (let i = background + 1; i < BINS && next < wanted.length; i++) {
        seen += histogram[i];
        while (next < wanted.length && seen >= foreground * wanted[next]) {
            thresholds[wanted[next]] = min + i / scale;
            next++;
        }
    }

    for (const fraction of wanted)
        if (thresholds[fraction] === undefined) thresholds[fraction] = max;

    return { min, max, background: min + background / scale, foreground, thresholds };
}

/**
 * Confidence-connected growing: the band is re-estimated from the region instead of being given.
 *
 * Start from the statistics of a small box around the seed, take everything within k standard
 * deviations of that mean, then recompute the mean and deviation over everything captured and go
 * again. A few rounds and the band has settled on whatever the tissue actually measures in this
 * particular image - which is the only way to segment MR, where the same tissue has no fixed value
 * between one sequence and the next.
 */
export function growConfidence(voxels, dims, seed, label, labels, options = {}) {
    const { k = 2.5, iterations = 4, connectivity = 6, maxVoxels, radius = 1, bounds = null } = options;
    const [nx, ny, nz] = dims;
    const [sx, sy, sz] = seed;

    // Seed statistics from a small box, not from the single voxel: one voxel has no deviation to
    // speak of, so the first band would be a point and nothing would grow. Kept to one voxel of
    // radius, because a wider box straddles the edge of a thin structure and returns the statistics
    // of the boundary rather than of the tissue - which starts the whole run far too wide.
    let sum = 0, sumSquares = 0, count = 0;
    for (let z = Math.max(0, sz - radius); z <= Math.min(nz - 1, sz + radius); z++)
        for (let y = Math.max(0, sy - radius); y <= Math.min(ny - 1, sy + radius); y++)
            for (let x = Math.max(0, sx - radius); x <= Math.min(nx - 1, sx + radius); x++) {
                const value = voxels[x + nx * (y + ny * z)];
                sum += value;
                sumSquares += value * value;
                count++;
            }

    let mean = sum / count;
    let deviation = Math.sqrt(Math.max(0, sumSquares / count - mean * mean));
    const seedValue = voxels[sx + nx * (sy + ny * sz)];

    let best = null;
    let bestLabels = null;
    let band = null;

    for (let iteration = 0; iteration < iterations; iteration++) {
        const spread = Math.max(deviation, Math.abs(mean) * 0.01, 1) * k;
        band = [mean - spread, mean + spread];

        // Held inside the range the seed was chosen from. Without this the band wanders: one pass
        // over-grows, the next recomputes its statistics from that larger region, and within two
        // iterations a "dark tissue" band has swallowed the background and everything touching it.
        if (bounds) {
            band = [Math.max(band[0], bounds[0]), Math.min(band[1], bounds[1])];
        }

        // The seed itself must stay inside, or grow() rejects it and the run collapses to nothing
        // after a perfectly good earlier pass.
        band = [Math.min(band[0], seedValue), Math.max(band[1], seedValue)];

        // Each pass regrows from scratch: grow() refuses voxels that already carry a label, so the
        // previous iteration's region would otherwise freeze the result in place.
        labels.fill(0);
        const result = grow(voxels, dims, seed, band, label, labels, connectivity, maxVoxels);

        if (result.rejected || result.count === 0)
            break;

        // Keep every successful pass. An iteration that over-grows and then fails must not throw
        // away the region the one before it found.
        best = { ...result, band, mean, deviation, iterations: iteration + 1 };
        bestLabels = null;   // the labels buffer already holds this pass

        let regionSum = 0, regionSquares = 0, regionCount = 0;
        for (let i = 0; i < labels.length; i++) {
            if (labels[i] !== label) continue;
            const value = voxels[i];
            regionSum += value;
            regionSquares += value * value;
            regionCount++;
        }

        const newMean = regionSum / regionCount;
        const newDeviation = Math.sqrt(Math.max(0, regionSquares / regionCount - newMean * newMean));

        // Settled: another pass would return the same region.
        if (Math.abs(newMean - mean) < 1e-3 && Math.abs(newDeviation - deviation) < 1e-3)
            break;

        mean = newMean;
        deviation = newDeviation;
    }

    // If the last pass failed, the labels buffer holds its wreckage rather than the good region, so
    // the winning band is regrown before returning.
    if (best && bestLabels === null) {
        labels.fill(0);
        const final = grow(voxels, dims, seed, best.band, label, labels, connectivity, maxVoxels);
        best = { ...best, count: final.count, bounds: final.bounds, overflowed: final.overflowed };
    }

    return best ?? { count: 0, seedValue, rejected: true, band };
}

/**
 * MR: three bands off the volume's own histogram, grown with confidence-connected.
 *
 * Named by brightness rather than by tissue on purpose. What is bright depends entirely on the
 * sequence - fat is bright on T1 and dark on a fat-saturated T2, fluid is the other way round - so
 * calling a band "fat" would be a guess dressed up as a measurement.
 */
export const MR_PRESETS = [
    {
        name: 'bright', fractions: [0.85, 1.0],
        describe: 'brightest tissue',
        note: 'what this is depends on the sequence - fat and marrow on T1, fluid on T2',
    },
    {
        name: 'mid', fractions: [0.45, 0.70],
        describe: 'mid-intensity tissue',
        note: 'usually the bulk of the soft tissue, whichever sequence this is',
    },
    {
        name: 'dark', fractions: [0.05, 0.25],
        describe: 'darkest tissue above background',
        note: 'cortical bone, air and fast flow all read dark; the band cannot tell them apart',
    },
];

/**
 * PET: bands at the top of the uptake distribution.
 *
 * Thresholding relative to the brightest uptake is close to how lesions are actually outlined, so
 * unlike MR these names mean something. They are still relative: a fixed SUV cut would need the
 * decay, dose and weight corrections that are not in the voxels by the time they reach here.
 */
export const PET_PRESETS = [
    {
        name: 'hot', fraction: 0.99,
        describe: 'highest uptake (top 1%)',
        note: 'the brightest focus, which on a normal study is brain, bladder or heart rather than disease',
    },
    {
        name: 'high', fraction: 0.95,
        describe: 'high uptake (top 5%)',
        note: 'relative to this study only - not an SUV cut, which needs dose and weight corrections',
    },
    {
        name: 'moderate', fraction: 0.85,
        describe: 'moderate uptake (top 15%)',
        note: 'broad enough to include normal organ uptake',
    },
];
