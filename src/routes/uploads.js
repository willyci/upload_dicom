import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import unzipper from 'unzipper';
import { UPLOADS_DIR, UPLOAD_LIMITS } from '../config.js';
import { PUBLIC_DIR } from '../config.js';
import {
    roleOf, isAdmin, requireAdminPassword,
    uploaderToken, ensureUploaderToken, hashToken, clearAdminSession,
} from '../middleware/auth.js';
import { readOwner, writeOwner, expiresIn } from '../utils/ownership.js';
import { processDirectory } from '../services/processor.js';
import { removePathBeforeUploads } from '../utils/paths.js';
import { findDicomFiles, isDicomFile } from '../utils/dicomFiles.js';
import { isVolumeFile, findVolumeFile } from '../utils/volumeReaders.js';
import { processVolumeFile } from '../services/volumeUpload.js';
import { getProcessingStatus } from '../utils/progress.js';

const upload = multer({
    dest: UPLOADS_DIR,
    limits: { fileSize: UPLOAD_LIMITS.maxFileBytes, files: UPLOAD_LIMITS.maxFiles },
});

const router = express.Router();

// Validate ZIP magic bytes (PK\x03\x04)
function isValidZip(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(4);
        fs.readSync(fd, buf, 0, 4, 0);
        fs.closeSync(fd);
        return buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04;
    } catch {
        return false;
    }
}

/**
 * Scan the uploads tree and (re)write index.json — the catalog every viewer reads, including the
 * Quest app, which has no other way to discover a dataset.
 *
 * Returns the folder list. Called both by /list-uploads and at the end of an upload, so a new
 * dataset appears without anyone having to open the web listing first.
 */
export async function buildUploadsIndex() {
    if (!fs.existsSync(UPLOADS_DIR)) {
        return [];
    }

    async function findJsonFiles(dir) {
        const jsonFiles = [];
        const items = await fs.promises.readdir(dir, { withFileTypes: true });

        for (const item of items) {
            const fullPath = path.join(dir, item.name);

            if (item.isDirectory()) {
                const nestedFiles = await findJsonFiles(fullPath);
                jsonFiles.push(...nestedFiles);
            } else if (item.name === 'dicom_info.json') {
                const mprInfoPath = path.join(path.dirname(fullPath), 'mpr', 'mpr_info.json');
                const volumeSrcPath = path.join(path.dirname(fullPath), 'volume_source.json');
                jsonFiles.push({
                    jsonPath: fullPath,
                    mprInfoPath: fs.existsSync(mprInfoPath) ? mprInfoPath : null,
                    volumeSrcPath: fs.existsSync(volumeSrcPath) ? volumeSrcPath : null
                });
            }
        }

        return jsonFiles;
    }

    const jsonFiles = await findJsonFiles(UPLOADS_DIR);

    const folders = jsonFiles.map((filePath, index) => {
        const folder = path.dirname(filePath.jsonPath);
        const ownership = readOwner(folder);

        // Existence-checked, and the candidates are tried in order. This used to be blind string
        // substitution, which advertised files that might not exist - and a missing niftiPath is
        // expensive rather than merely wrong: the Quest app reads a null as "no NIfTI" and falls
        // back to downloading the DICOM series one slice at a time.
        const sibling = (...names) => {
            for (const name of names) {
                const candidate = path.join(folder, name);
                if (fs.existsSync(candidate))
                    return removePathBeforeUploads(candidate.replace(/\\/g, '/'));
            }
            return null;
        };

        return {
            index: index + 1,
            path: removePathBeforeUploads(filePath.jsonPath.replace(/\\/g, '/')),
            vtiPath: sibling('volume.vti'),
            nrrdPath: sibling('volume.nrrd'),
            // Newer uploads are gzipped; older ones on disk are not, and both must keep working.
            niftiPath: sibling('volume.nii.gz', 'volume.nii'),
            stlPath: sibling('model.stl'),
            vtkLegacyPath: sibling('volume.vtk'),
            mprPath: filePath.mprInfoPath ? removePathBeforeUploads(filePath.mprInfoPath.replace(/\\/g, '/')) : null,

            // Uploads that arrived as a finished volume have no slices behind them, so there is
            // nothing for the file browser to show. The format the user actually uploaded is worth
            // keeping visible too - every sibling file beside it is a conversion of it.
            ...(filePath.volumeSrcPath ? (() => {
                try {
                    const src = JSON.parse(fs.readFileSync(filePath.volumeSrcPath, 'utf8'));
                    return { hasSlices: false, sourceFormat: src.sourceFormat || 'volume' };
                } catch {
                    return { hasSlices: false, sourceFormat: 'volume' };
                }
            })() : { hasSlices: true, sourceFormat: 'dicom' }),

            // Who owns it, and how long an anonymous upload has left. The page draws its delete
            // buttons from these; the delete route checks the same tag again for itself, because
            // a button that is merely absent stops nobody.
            owner: ownership.owner,
            expiresInMs: expiresIn(ownership),
        };
    });

    await fs.promises.writeFile(
        path.join(UPLOADS_DIR, 'index.json'),
        JSON.stringify({ folders }, null, 2)
    );

    return folders;
}

const uploadMiddleware = upload.array('files', UPLOAD_LIMITS.maxFiles);

const handleUpload = (req, res, next) => {
    uploadMiddleware(req, res, (err) => {
        if (err instanceof multer.MulterError) {
            // Multer's own wording is close to useless here: exceeding the file count reports
            // itself as "Unexpected field", which sounds like a form-encoding bug rather than a
            // limit that was deliberately set.
            const explain = {
                LIMIT_FILE_SIZE: `A file is larger than the ${Math.round(UPLOAD_LIMITS.maxFileBytes / 1073741824)} GB limit.`,
                LIMIT_FILE_COUNT: `Too many files in one upload. The limit is ${UPLOAD_LIMITS.maxFiles}.`,
                LIMIT_UNEXPECTED_FILE: `Too many files in one upload. The limit is ${UPLOAD_LIMITS.maxFiles} ` +
                    'per request - put the series in a ZIP and upload that instead.',
                LIMIT_PART_COUNT: 'Too many parts in the upload.',
                LIMIT_FIELD_COUNT: 'Too many form fields in the upload.',
            };

            console.error(`[FAIL upload] ${err.code}: ${err.message}`);
            return res.status(400).json({
                success: false,
                message: explain[err.code] || `Upload error: ${err.message}`,
                code: err.code,
                phase: 'upload',
                limits: UPLOAD_LIMITS,
                hint: 'The server stops reading the request as soon as a limit is hit, so a large ' +
                    'upload can surface as a lost connection or a 502 from the proxy rather than ' +
                    'this message. Check the file count before retrying.',
            });
        } else if (err) {
            return res.status(500).json({ 
                success: false, 
                message: `Unknown upload error: ${err.message}` 
            });
        }
        next();
    });
};

router.post('/upload', handleUpload, async (req, res, next) => {
    // Large DICOM sets can take minutes to process — disable response timeout
    req.setTimeout(0);
    res.setTimeout(0);

    const tempFiles = []; // track temp files for cleanup

    // Problems from the upload itself - skipped entries, non-DICOM files - as opposed to the ones
    // the processor reports. Merged into one list in the response.
    const uploadWarnings = [];
    try {
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: 'No files uploaded' });
        }

        // Track temp files for cleanup
        for (const f of req.files) {
            tempFiles.push(f.path);
        }

        const timestamp = Date.now();
        // Build folder name from first file's original name. The name is client-supplied, so strip
        // anything that could climb out of the uploads directory or confuse a path.
        const firstName = req.files[0].originalname
            .replace(/\.zip$/i, '')
            .replace(/\.dcm$/i, '')
            .replace(/[^\w.\-]+/g, '_')
            .replace(/^\.+/, '')
            || 'upload';
        const suffix = req.files.length > 1 ? `_and_${req.files.length - 1}_more` : '';
        const folderName = `${timestamp}_${firstName}${suffix}`;
        const extractPath = path.join(UPLOADS_DIR, folderName);

        // Recorded at upload time, from the session the request carries. An admin uploading from the
        // normal page is an anonymous upload and will be swept in 48 hours - the password is what
        // marks data as kept, not who is sitting at the keyboard.
        const uploader = roleOf(req);

        // Anonymous uploads are tied to the browser that made them, so a visitor can clear up after
        // themselves without being able to delete a stranger's work. An admin needs no token - the
        // session is their claim.
        const uploaderHash = uploader === 'admin' ? null : hashToken(ensureUploaderToken(req, res));

        // Tagged the moment the folder exists, before any file lands in it. An upload interrupted
        // halfway would otherwise leave an untagged folder, which readOwner treats as the admin's -
        // safe, but it would quietly accumulate anonymous uploads nobody can clear.
        fs.mkdirSync(extractPath, { recursive: true });
        writeOwner(extractPath, uploader, timestamp, uploaderHash);

        await fs.promises.mkdir(extractPath, { recursive: true });

        const skipped = [];

        // Process each uploaded file
        for (const file of req.files) {
            if (isValidZip(file.path)) {
                // Extract ZIP preserving relative paths
                await new Promise((resolve, reject) => {
                    const unzipStream = unzipper.Parse();
                    let fileCount = 0;
                    let totalSize = 0;
                    // Limit total extracted size (e.g., 512MB) and file count to prevent OOM
                    const MAX_EXTRACTED_SIZE = UPLOAD_LIMITS.maxExtractedBytes;
                    const MAX_FILE_COUNT = UPLOAD_LIMITS.maxZipEntries;
                    let aborted = false;

                    fs.createReadStream(file.path)
                        .pipe(unzipStream)
                        .on('entry', async (entry) => {
                            if (aborted) {
                                entry.autodrain();
                                return;
                            }

                            // Skip directories and hidden/macOS metadata files
                            if (entry.type !== 'File' || entry.path.startsWith('__MACOSX')) {
                                entry.autodrain();
                                return;
                            }

                            fileCount++;
                            // entry.vars.uncompressedSize might be available, otherwise we count bytes written
                            // Note: uncompressedSize can be 0 or undefined in some zip formats until read
                            // We will start by assuming optimistic check if available, 
                            // but strictly we should check bytes written if we want to be safe against zip bombs.
                            // For simplicity/speed on standard zips, we check declared size if present.
                            const estimatedSize = entry.vars.uncompressedSize || 0;
                            
                            if (fileCount > MAX_FILE_COUNT) {
                                aborted = true;
                                unzipStream.destroy();
                                reject(new Error(`Too many files in ZIP. Limit is ${MAX_FILE_COUNT}.`));
                                return;
                            }
                            
                            if (totalSize + estimatedSize > MAX_EXTRACTED_SIZE) {
                                aborted = true;
                                unzipStream.destroy();
                                reject(new Error(`Total extracted size exceeds limit of ${MAX_EXTRACTED_SIZE / (1024*1024)}MB.`));
                                return;
                            }

                            // Preserve relative path structure, but never outside the upload's own
                            // folder: entry names come from the archive, and "../../x" would
                            // otherwise write wherever it liked (zip-slip).
                            const relativePath = entry.path;
                            const writePath = path.resolve(extractPath, relativePath);

                            if (writePath !== extractPath && !writePath.startsWith(extractPath + path.sep)) {
                                console.warn(`Skipping ZIP entry that escapes the upload folder: ${relativePath}`);
                                uploadWarnings.push({
                                    phase: 'unzip',
                                    file: relativePath,
                                    message: 'Skipped - the entry path points outside the upload folder',
                                });
                                entry.autodrain();
                                return;
                            }

                            // Ensure parent directory exists
                            await fs.promises.mkdir(path.dirname(writePath), { recursive: true });
                            
                            const writeStream = fs.createWriteStream(writePath);
                            let entrySize = 0;
                            
                            entry.on('data', (chunk) => {
                                entrySize += chunk.length;
                                totalSize += chunk.length;
                                if (!aborted && totalSize > MAX_EXTRACTED_SIZE) {
                                    aborted = true;
                                    writeStream.destroy();
                                    unzipStream.destroy();
                                    reject(new Error(`Total extracted size exceeds limit of ${MAX_EXTRACTED_SIZE / (1024*1024)}MB.`));
                                }
                            });

                            entry.pipe(writeStream);
                        })
                        .on('finish', () => {
                            if (!aborted) resolve();
                        })
                        .on('error', (err) => {
                            if (!aborted) reject(err);
                        });
                });
            } else if (isDicomFile(file.path, file.originalname)) {
                // A .dcm file, or an extensionless one whose bytes say DICOM. Judged on
                // originalname for the extension and on file.path for the magic bytes, because
                // multer stores the upload under a generated name with no extension of its own.
                const destPath = path.join(extractPath, file.originalname);
                await fs.promises.rename(file.path, destPath);
                // Remove from temp cleanup list since it was moved
                const idx = tempFiles.indexOf(file.path);
                if (idx !== -1) tempFiles.splice(idx, 1);
            } else if (isVolumeFile(file.originalname)) {
                // A finished volume - NIfTI, NRRD, VTI or legacy VTK - rather than a series to
                // build one from. Kept under its own name so the reader can tell the format.
                const destPath = path.join(extractPath, file.originalname);
                await fs.promises.rename(file.path, destPath);
                const volIdx = tempFiles.indexOf(file.path);
                if (volIdx !== -1) tempFiles.splice(volIdx, 1);
            } else {
                // Skip non-ZIP, non-DICOM, non-volume files
                skipped.push(file.originalname);
            }
        }

        // Recursively find every DICOM file, extensionless ones included
        const dcmFiles = await findDicomFiles(extractPath);

        // A volume file is only looked for when there is no series: a folder holding both is a DICOM
        // study someone happened to leave a conversion in, and the series is the better source.
        const volumeFile = dcmFiles.length === 0 ? findVolumeFile(extractPath) : null;

        if (dcmFiles.length === 0 && !volumeFile) {
            await fs.promises.rm(extractPath, { recursive: true, force: true });
            // Clean up temp files
            for (const tmp of tempFiles) {
                try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
            }
            const msg = skipped.length > 0
                ? `No DICOM or volume files found. Skipped: ${skipped.join(', ')}`
                : 'No DICOM series and no volume file (.nii, .nii.gz, .nrrd, .vti, .vtk) in the upload';
            return res.status(400).json({ success: false, message: msg });
        }

        let processedFiles, errors, warnings, summary, aiAnalysis;

        if (volumeFile) {
            // Already a volume: no slices to parse, no DICOM headers to read, so the per-slice JPEG
            // and MPR stages have nothing to work from and are skipped.
            ({ processedFiles, errors, warnings, summary, aiAnalysis } =
                await processVolumeFile(volumeFile, extractPath + '/'));
        } else {
            ({ processedFiles, errors, warnings, summary, aiAnalysis } =
                await processDirectory(extractPath + '/'));
        }

        // Create JSON file — include AI analysis at top level
        const jsonOutput = { files: processedFiles };
        if (aiAnalysis) jsonOutput.aiAnalysis = aiAnalysis;
        const jsonData = JSON.stringify(jsonOutput, null, 2);
        const jsonPath = path.join(extractPath + '/', 'dicom_info.json');
        await fs.promises.writeFile(jsonPath, jsonData);

        // Refresh the catalog now rather than waiting for someone to load the web listing, which
        // is the only thing that used to write it - until then the new dataset was invisible to
        // the Quest app.
        try {
            await buildUploadsIndex();
        } catch (indexError) {
            console.error('Failed to update index.json:', indexError);
            errors.push({
                phase: 'catalog',
                file: 'index.json',
                message: indexError.message,
                type: indexError.constructor?.name,
                hint: 'The dataset processed, but the catalog the viewers and the headset read was ' +
                    'not refreshed. Open the Uploads list to rebuild it.',
            });
        }

        // Clean up temp files
        for (const tmp of tempFiles) {
            try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        }

        for (const name of skipped) {
            uploadWarnings.push({
                phase: 'upload',
                file: name,
                message: 'Skipped - not a ZIP and not recognisable as DICOM',
            });
        }

        const allWarnings = [...uploadWarnings, ...(warnings || [])];

        const response = {
            success: true,
            folder: folderName,
            processedFiles: processedFiles,
            // Always present, even when empty, so the browser never has to guess whether the server
            // simply forgot to report.
            errors,
            warnings: allWarnings,
            summary,
            jsonPath: removePathBeforeUploads(jsonPath),
            vtiPaths: processedFiles.map(file => file.vtiPath),
            nrrdPaths: processedFiles.map(file => file.nrrdPath),
            niftiPaths: processedFiles.map(file => file.niftiPath),
            stlPaths: processedFiles.map(file => file.stlPath),
            vtkLegacyPaths: processedFiles.map(file => file.vtkLegacyPath),
            mprPaths: processedFiles.map(file => file.mprPath)
        };

        if (skipped.length > 0) {
            response.skipped = skipped;
        }

        res.json(response);
    } catch (error) {
        // Clean up temp files on error
        for (const tmp of tempFiles) {
            try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        }
        console.error('Upload error:', error);
        res.status(500).json({
            success: false,
            message: error.message,
            // The bare message alone was rarely enough to act on: a TypeError from deep in a
            // converter reads as gibberish without knowing where it came from.
            type: error.constructor?.name,
            code: error.code,
            phase: 'upload',
            stack: (error.stack || '').split('\n').slice(1, 5)
                .map(line => line.trim().replace(/^at\s+/, ''))
                .filter(line => !line.includes('node:internal')),
            warnings: uploadWarnings,
        });
    }
});

router.delete('/delete-upload', express.json(), async (req, res) => {
    try {
        const { folderPath } = req.body;

        if (!folderPath) {
            return res.status(400).json({ success: false, message: 'Folder path is required' });
        }

        const folderName = folderPath.endsWith('.json')
            ? path.basename(path.dirname(folderPath))
            : path.basename(folderPath);

        const absolutePath = path.join(UPLOADS_DIR, folderName);

        // Security check
        if (!absolutePath.startsWith(UPLOADS_DIR)) {
            return res.status(403).json({ success: false, message: 'Invalid path' });
        }

        try {
            await fs.promises.access(absolutePath);
        } catch {
            return res.status(404).json({ success: false, message: 'Folder not found' });
        }

        // The check that actually separates the two roles. It is here, on the route, rather than on
        // which page drew a button: a delete arrives as one HTTP request and may never have come
        // from either page.
        const meta = readOwner(absolutePath);
        const mine = Boolean(meta.uploaderHash) && meta.uploaderHash === hashToken(uploaderToken(req));

        if (!isAdmin(req) && !mine) {
            console.warn(`[auth] refused delete of ${folderName} (${meta.owner}) from ${req.ip}`);
            return res.status(403).json({
                success: false,
                message: meta.owner === 'admin'
                    ? 'This dataset belongs to the admin. Sign in at /admin to delete it.'
                    : 'Only the browser that uploaded this dataset can delete it.',
            });
        }

        await fs.promises.rm(absolutePath, { recursive: true, force: true });

        res.json({ success: true, message: 'Folder deleted successfully' });
    } catch (error) {
        console.error('Delete error:', error);
        res.status(500).json({ success: false, message: error.message || 'Failed to delete folder' });
    }
});

// The admin entrance. Serves the same page everyone else gets; what differs is that reaching it
// requires the password, and doing so leaves a signed session the delete route will accept.
router.get('/admin', requireAdminPassword, (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Ends the admin session. The browser may still hold the Basic credentials it was given at
// /admin, so returning there can sign straight back in without another prompt - closing the browser
// is what clears those. Landing on / afterwards makes the signed-out state the visible one.
router.post('/logout', (req, res) => {
    clearAdminSession(res);
    res.json({ success: true });
});

// Lets the page ask what it is allowed to do, rather than guessing from the URL it was opened at.
router.get('/whoami', (req, res) => {
    res.json({ role: roleOf(req) });
});

router.get('/list-uploads', async (req, res) => {
    try {
        if (!fs.existsSync(UPLOADS_DIR)) {
            return res.json({ jsonFiles: [] });
        }

        const folders = await buildUploadsIndex();

        // Added per request, not inside buildUploadsIndex: that function also writes index.json, the
        // catalog the Quest app reads, and "mine" is true only for one particular browser.
        const asking = hashToken(uploaderToken(req));
        for (const folder of folders) {
            const dir = path.join(UPLOADS_DIR, path.basename(path.dirname(folder.path)));
            const meta = readOwner(dir);
            folder.mine = Boolean(asking) && meta.uploaderHash === asking;
        }

        res.json({
            folders,
            indexPath: removePathBeforeUploads(path.join(UPLOADS_DIR, 'index.json'))
        });
    } catch (error) {
        console.error('Error listing uploads:', error);
        res.status(500).json({ error: 'Error listing uploads' });
    }
});

// Served so the upload page can check a selection before sending it, rather than discovering a
// limit halfway through a 253 MB request.
router.get('/upload-limits', (req, res) => {
    res.json(UPLOAD_LIMITS);
});

router.get('/processing-status', (req, res) => {
    res.json({ status: getProcessingStatus() });
});

export default router;
