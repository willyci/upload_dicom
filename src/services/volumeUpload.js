import fs from 'fs';
import os from 'os';
import path from 'path';
import { convertToVti } from '../converters/vti.js';
import { convertToNrrd } from '../converters/nrrd.js';
import { convertToNifti } from '../converters/nifti.js';
import { convertToStl } from '../converters/stl.js';
import { convertToVtk } from '../converters/vtk.js';
import { convertToSegments } from '../converters/segments.js';
import { readVolumeFile } from '../utils/volumeReaders.js';
import { setProcessingStatus } from '../utils/progress.js';

/**
 * Processes an upload that is already a volume - NIfTI, NRRD, VTI or legacy VTK - rather than a
 * DICOM series to build one from.
 *
 * The whole job is to produce the same shape of dataset the DICOM path produces, because everything
 * downstream was written against that shape: the catalog, the viewers, the Quest app, the
 * segmentation. So the voxels are read out, written to the same raw float32 temp file the DICOM
 * builder produces, and handed to the very same converters.
 *
 * Two stages are deliberately absent. The per-slice JPEGs and the MPR stacks are built from DICOM
 * slices and their window settings; a volume file carries neither, and inventing a window to render
 * pictures nobody asked for would only add minutes to the upload.
 */
export async function processVolumeFile(volumePath, outputDir) {
    const errors = [];
    const warnings = [];
    const started = Date.now();
    const name = path.basename(volumePath);

    setProcessingStatus(`Reading ${name}...`);
    console.log(`Volume upload: reading ${name}`);

    const source = await readVolumeFile(volumePath);
    const { columns, rows, depth } = source.dimensions;

    // The converters stream voxels back out of a temp file rather than holding them, so the uploaded
    // volume is written out in that form and the in-memory copy released.
    const tempFilePath = path.join(os.tmpdir(), `dicom_vol_${Date.now()}.raw`);
    fs.writeFileSync(tempFilePath, Buffer.from(source.voxels.buffer, source.voxels.byteOffset, source.voxels.byteLength));

    const volume = {
        tempFilePath,
        dimensions: source.dimensions,
        spacing: source.spacing,
        origin: source.origin,

        // No DICOM headers, so no WindowCenter/WindowWidth. Everything that wants a window already
        // falls back to percentiles of the data when this is absent.
        window: null,
        stats: source.stats,
        notes: [],
        cleanup() {
            try { fs.unlinkSync(tempFilePath); } catch {}
        },
    };

    source.voxels = null;

    const geometry = {
        dimensions: `${columns} x ${rows} x ${depth}`,
        voxels: columns * rows * depth,
        spacingMm: volume.spacing.map(s => Number(s.toFixed(4))).join(' x '),
        valueRange: `${volume.stats.min} .. ${volume.stats.max}`,
        sourceFormat: source.sourceFormat,
    };

    console.log(`Volume upload: ${geometry.dimensions}, ${geometry.spacingMm} mm, ${geometry.valueRange}`);

    const outputs = {};
    const timings = {};

    const run = async (phase, outputPath, work) => {
        const at = Date.now();
        try {
            setProcessingStatus(`Creating ${phase.toUpperCase()} file...`);
            await work();
            outputs[phase] = true;
            timings[phase] = ((Date.now() - at) / 1000).toFixed(1) + 's';
            return outputPath;
        } catch (error) {
            outputs[phase] = false;
            timings[phase] = ((Date.now() - at) / 1000).toFixed(1) + 's';
            errors.push({
                phase,
                file: path.basename(outputPath),
                message: error.message,
                type: error.constructor?.name,
                ...geometry,
            });
            console.error(`[FAIL ${phase}] ${error.message}`);
            return null;
        }
    };

    try {
        const niftiPath = path.join(outputDir, 'volume.nii.gz');

        // NIfTI first, not in the usual order: it is the only output the headset loads, and the
        // segmentation step reads its header to place the label maps.
        await run('nifti', niftiPath, () => convertToNifti(volume, niftiPath));

        const vtiPath = path.join(outputDir, 'volume.vti');
        await run('vti', vtiPath, () => convertToVti(volume, vtiPath));

        const nrrdPath = path.join(outputDir, 'volume.nrrd');
        await run('nrrd', nrrdPath, () => convertToNrrd(volume, nrrdPath));

        const vtkPath = path.join(outputDir, 'volume.vtk');
        await run('vtk', vtkPath, () => convertToVtk(volume, vtkPath));

        const stlPath = path.join(outputDir, 'model.stl');
        await run('stl', stlPath, () => convertToStl(volume, stlPath));

        if (outputs.nifti) {
            const segDir = path.join(outputDir, 'seg');
            await run('segments', segDir,
                // No DICOM tag to read the modality from, so the converter decides from the voxels:
                // only CT reaches far below zero, which is what the Hounsfield presets need.
                () => convertToSegments(volume, outputDir, niftiPath, null));
        }

        if (volume.notes?.length) warnings.push(...volume.notes);
    } finally {
        volume.cleanup();
    }

    const summary = {
        source: `volume file (${source.sourceFormat})`,
        dicomFilesFound: 0,
        imagesConverted: 0,
        imagesFailed: 0,
        volume: geometry,
        outputs,
        outputsMissing: Object.entries(outputs).filter(([, ok]) => !ok).map(([name]) => name),
        timings: { ...timings, total: ((Date.now() - started) / 1000).toFixed(1) + 's' },
        skipped: ['jpg', 'mpr'],
        aiAnalysis: 'not available',
    };

    console.log(`[SUMMARY] volume upload ${geometry.dimensions}, ` +
        `outputs missing: ${summary.outputsMissing.join(', ') || 'none'}, ` +
        `${errors.length} error(s)`);

    // Marks the dataset as built from a volume file rather than a series. The catalog picks this up
    // with a stat rather than by reading the slice list, and the page uses it to leave out the file
    // browser, which would otherwise open on an empty grid.
    fs.writeFileSync(path.join(outputDir, 'volume_source.json'), JSON.stringify({
        sourceFormat: source.sourceFormat,
        originalName: name,
        dimensions: geometry.dimensions,
        spacingMm: geometry.spacingMm,
        valueRange: geometry.valueRange,
        createdAt: new Date().toISOString(),
    }, null, 2));

    // Nothing per-slice to list, but dicom_info.json is written by the caller regardless: the catalog
    // finds datasets by looking for it, so a dataset without one is invisible to the web list and to
    // the headset.
    const processedFiles = [];

    return { processedFiles, errors, warnings, summary, aiAnalysis: null };
}
