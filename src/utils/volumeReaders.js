import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

/**
 * Readers for the volume formats this server also writes, so an upload can start from a finished
 * volume instead of from a DICOM series.
 *
 * Grown out of scripts/compare-volumes.mjs, which parsed these same four formats to prove the
 * converters were lossless. Those versions returned voxels alone, which was all a comparison needed;
 * writing a volume back out needs the geometry too, and getting that wrong is not subtle - a wrong
 * spacing makes anatomy the wrong *shape*, which is glaring the moment it is seen at life size in a
 * headset.
 */

/** Only this project's own axis-aligned output is accepted; see the note in checkAxisAligned. */
const SUPPORTED_EXTENSIONS = ['.nii.gz', '.nii', '.nrrd', '.vti', '.vtk'];

export function isVolumeFile(name) {
    const lower = name.toLowerCase();
    return SUPPORTED_EXTENSIONS.some(ext => lower.endsWith(ext));
}

/** The volume file in an upload, if there is exactly one worth taking. */
export function findVolumeFile(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    const candidates = [];
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            const nested = findVolumeFile(full);
            if (nested) candidates.push(nested);
        } else if (isVolumeFile(entry.name)) {
            candidates.push(full);
        }
    }

    if (candidates.length === 0) return null;

    // A .nii.gz wins over a .vti of the same data: it is what the headset loads, so taking it avoids
    // a decode and re-encode that could only lose something.
    const byPreference = ['.nii.gz', '.nii', '.nrrd', '.vti', '.vtk'];
    candidates.sort((a, b) =>
        byPreference.findIndex(e => a.toLowerCase().endsWith(e)) -
        byPreference.findIndex(e => b.toLowerCase().endsWith(e)));

    return candidates[0];
}

/**
 * Refuses a volume whose axes are not aligned to the world.
 *
 * NRRD's `space directions` and VTI's direction matrix can describe an oblique volume - acquired at
 * an angle and never resampled. The NIfTI this server writes carries spacing on the diagonal and
 * nothing else, so an oblique input would be written out as though it were square, and every
 * measurement taken from it afterwards would be wrong by that angle. Refusing says so; writing it
 * anyway would not.
 */
function checkAxisAligned(directions, label) {
    if (!directions) return;

    for (let axis = 0; axis < 3; axis++) {
        const row = directions[axis];
        if (!row) continue;

        for (let other = 0; other < 3; other++) {
            if (other === axis) continue;
            if (Math.abs(row[other]) > 1e-6 * Math.max(1, Math.abs(row[axis]))) {
                throw new Error(
                    `${label} is oblique (its axes are rotated relative to the world). This server ` +
                    'only handles axis-aligned volumes - resample it first, with something like ' +
                    '3D Slicer\'s "Resample Scalar Volume".');
            }
        }
    }
}

function statsOf(voxels) {
    let min = Infinity, max = -Infinity, allIntegral = true;

    for (let i = 0; i < voxels.length; i++) {
        const value = voxels[i];
        if (value < min) min = value;
        if (value > max) max = value;
        if (allIntegral && (value | 0) !== value) allIntegral = false;
    }

    if (!Number.isFinite(min)) { min = 0; max = 0; }
    return { min, max, allIntegral };
}

// ------------------------------------------------------------------------------------------ NIfTI

function readNifti(file) {
    const raw = fs.readFileSync(file);
    const buf = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

    if (view.getInt32(0, true) !== 348)
        throw new Error(`${path.basename(file)} is not a NIfTI-1 file (bad header size)`);

    const datatype = view.getInt16(70, true);
    const bitpix = view.getInt16(72, true);
    const offset = Math.floor(view.getFloat32(108, true));
    const dims = [view.getInt16(42, true), view.getInt16(44, true), view.getInt16(46, true)];
    const spacing = [view.getFloat32(80, true), view.getFloat32(84, true), view.getFloat32(88, true)];
    const origin = [view.getFloat32(268, true), view.getFloat32(272, true), view.getFloat32(276, true)];
    const count = dims[0] * dims[1] * dims[2];

    const bytes = buf.buffer.slice(buf.byteOffset + offset, buf.byteOffset + offset + count * bitpix / 8);
    let voxels;
    if (datatype === 4) voxels = new Int16Array(bytes);
    else if (datatype === 16) voxels = new Float32Array(bytes);
    else if (datatype === 512) voxels = new Uint16Array(bytes);
    else if (datatype === 2) voxels = new Uint8Array(bytes);
    else throw new Error(`${path.basename(file)}: NIfTI datatype ${datatype} is not supported`);

    // scl_slope/scl_inter would rescale the stored values. This server writes identity and the Quest
    // app's reader ignores them, so a file carrying a real scaling has to be applied here or its
    // values would mean something different everywhere downstream.
    const slope = view.getFloat32(112, true) || 1;
    const intercept = view.getFloat32(116, true) || 0;

    return { voxels, dims, spacing, origin, slope, intercept };
}

// ------------------------------------------------------------------------------------------- NRRD

function readNrrd(file) {
    const buf = fs.readFileSync(file);
    const split = buf.indexOf('\n\n');
    if (split < 0) throw new Error(`${path.basename(file)}: no NRRD header found`);

    const header = buf.subarray(0, split).toString('latin1');
    const field = name => (header.match(new RegExp(`^${name}: (.*)$`, 'mi')) || [])[1]?.trim();

    const type = (field('type') || '').toLowerCase();
    const encoding = (field('encoding') || '').toLowerCase();
    const sizes = (field('sizes') || '').split(/\s+/).map(Number);

    if (sizes.length < 3 || sizes.some(n => !Number.isFinite(n) || n <= 0))
        throw new Error(`${path.basename(file)}: unreadable NRRD sizes "${field('sizes')}"`);

    const TYPES = {
        short: Int16Array, int16: Int16Array, 'signed short': Int16Array,
        ushort: Uint16Array, uint16: Uint16Array, 'unsigned short': Uint16Array,
        float: Float32Array, 'float32': Float32Array,
        uchar: Uint8Array, uint8: Uint8Array, 'unsigned char': Uint8Array,
    };
    const Type = TYPES[type];
    if (!Type) throw new Error(`${path.basename(file)}: NRRD type "${type}" is not supported`);

    let data = buf.subarray(split + 2);
    if (encoding === 'gzip' || encoding === 'gz') data = zlib.gunzipSync(data);
    else if (encoding !== 'raw') throw new Error(`${path.basename(file)}: NRRD encoding "${encoding}" is not supported`);

    // "space directions: (0.7,0,0) (0,0.7,0) (0,0,1.25)" - the vector length along each axis is the
    // spacing, and anything off the diagonal means the volume is oblique.
    const directionsField = field('space directions');
    let spacing = [1, 1, 1];
    let directions = null;

    if (directionsField) {
        const vectors = [...directionsField.matchAll(/\(([^)]*)\)/g)]
            .map(m => m[1].split(',').map(Number));
        if (vectors.length >= 3) {
            directions = vectors;
            spacing = vectors.slice(0, 3).map((v, i) => Math.abs(v[i]) || Math.hypot(...v) || 1);
        }
    } else if (field('spacings')) {
        spacing = field('spacings').split(/\s+/).map(Number).slice(0, 3);
    }

    checkAxisAligned(directions, path.basename(file));

    const originField = field('space origin');
    const origin = originField
        ? (originField.match(/\(([^)]*)\)/)?.[1] || '').split(',').map(Number)
        : [0, 0, 0];

    const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    return {
        voxels: new Type(bytes),
        dims: sizes.slice(0, 3),
        spacing,
        origin: origin.length === 3 ? origin : [0, 0, 0],
    };
}

// ------------------------------------------------------------------------------------- legacy VTK

function readVtk(file) {
    const buf = fs.readFileSync(file);
    const marker = buf.indexOf('LOOKUP_TABLE default\n');
    if (marker < 0) throw new Error(`${path.basename(file)}: not a legacy VTK scalar volume`);

    const header = buf.subarray(0, marker).toString('latin1');
    const grab = re => (header.match(re) || [])[1];

    const dims = (grab(/^DIMENSIONS\s+(.+)$/m) || '').split(/\s+/).map(Number).slice(0, 3);
    const spacing = (grab(/^(?:SPACING|ASPECT_RATIO)\s+(.+)$/m) || '1 1 1').split(/\s+/).map(Number).slice(0, 3);
    const origin = (grab(/^ORIGIN\s+(.+)$/m) || '0 0 0').split(/\s+/).map(Number).slice(0, 3);
    const scalarType = (grab(/^SCALARS \w+ (\w+)/m) || '').toLowerCase();

    if (dims.length < 3 || dims.some(n => !Number.isFinite(n) || n <= 0))
        throw new Error(`${path.basename(file)}: unreadable VTK DIMENSIONS`);

    const TYPES = { short: Int16Array, unsigned_short: Uint16Array, float: Float32Array, unsigned_char: Uint8Array };
    const Type = TYPES[scalarType];
    if (!Type) throw new Error(`${path.basename(file)}: VTK scalar type "${scalarType}" is not supported`);

    const data = buf.subarray(marker + 'LOOKUP_TABLE default\n'.length);
    const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    let voxels = new Type(bytes);

    // Legacy VTK stores binary data big-endian by specification - but this project writes it
    // little-endian, as plenty of tools do, and nothing in the header reliably says which. Guessing
    // by rule would misread one or the other, so both are tried and the plausible one kept: real
    // anatomy occupies a narrow part of the type's range, while a wrongly swapped read smears across
    // nearly all of it. The gap is not marginal, it is usually an order of magnitude.
    if (Type.BYTES_PER_ELEMENT === 2) {
        const swapped = new Type(bytes.slice(0));
        const view = new DataView(swapped.buffer);
        for (let i = 0; i < swapped.length; i++)
            view.setUint16(i * 2, view.getUint16(i * 2, true), false);

        const span = arr => {
            let lo = Infinity, hi = -Infinity;
            for (let i = 0; i < arr.length; i += 97) {
                const v = arr[i];
                if (v < lo) lo = v;
                if (v > hi) hi = v;
            }
            return hi - lo;
        };

        if (span(swapped) < span(voxels)) voxels = swapped;
    }

    return { voxels, dims, spacing, origin };
}

// -------------------------------------------------------------------------------------------- VTI

async function readVti(file) {
    // vtk.js touches this DOM global on its appended-data path; it is otherwise happy headless.
    globalThis.Node ??= { ELEMENT_NODE: 1 };
    const { default: vtkXMLImageDataReader } = await import('@kitware/vtk.js/IO/XML/XMLImageDataReader.js');

    const buf = fs.readFileSync(file);
    const reader = vtkXMLImageDataReader.newInstance();
    reader.parseAsArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));

    const image = reader.getOutputData();
    if (!image) throw new Error(`${path.basename(file)}: vtk.js could not parse this VTI`);

    const scalars = image.getPointData().getScalars();
    if (!scalars) throw new Error(`${path.basename(file)}: VTI has no point scalars`);

    checkAxisAligned(image.getDirection && image.getDirection()
        ? [image.getDirection().slice(0, 3), image.getDirection().slice(3, 6), image.getDirection().slice(6, 9)]
        : null, path.basename(file));

    return {
        voxels: scalars.getData(),
        dims: image.getDimensions().slice(0, 3),
        spacing: image.getSpacing().slice(0, 3),
        origin: image.getOrigin().slice(0, 3),
    };
}

// ------------------------------------------------------------------------------------------ entry

/**
 * Reads any supported volume file into the shape the pipeline's converters expect.
 *
 * Returns the voxels as float32 plus the geometry, matching what buildVolumeData produces from a
 * DICOM series - so everything downstream stays one code path.
 */
export async function readVolumeFile(file) {
    const lower = file.toLowerCase();
    let result;

    if (lower.endsWith('.nii') || lower.endsWith('.nii.gz')) result = readNifti(file);
    else if (lower.endsWith('.nrrd')) result = readNrrd(file);
    else if (lower.endsWith('.vtk')) result = readVtk(file);
    else if (lower.endsWith('.vti')) result = await readVti(file);
    else throw new Error(`${path.basename(file)}: not a volume format this server reads`);

    const { dims, spacing, origin } = result;
    const expected = dims[0] * dims[1] * dims[2];

    if (result.voxels.length < expected) {
        throw new Error(
            `${path.basename(file)}: header says ${dims.join('x')} = ${expected} voxels but only ` +
            `${result.voxels.length} are present - the file looks truncated`);
    }

    // One float32 array, because that is what the pipeline's temp volume file holds and what every
    // converter streams back out of it.
    const voxels = new Float32Array(expected);
    const slope = result.slope ?? 1;
    const intercept = result.intercept ?? 0;

    for (let i = 0; i < expected; i++)
        voxels[i] = result.voxels[i] * slope + intercept;

    return {
        voxels,
        dimensions: { columns: dims[0], rows: dims[1], depth: dims[2] },
        spacing: spacing.map(s => Number.isFinite(s) && s > 0 ? s : 1),
        origin: origin.map(o => Number.isFinite(o) ? o : 0),
        stats: statsOf(voxels),
        sourceFormat: path.extname(lower) === '.gz' ? '.nii.gz' : path.extname(lower),
    };
}
