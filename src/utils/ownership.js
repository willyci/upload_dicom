import fs from 'fs';
import path from 'path';
import { UPLOADS_DIR } from '../config.js';

/**
 * Who uploaded a dataset, and when - one small file inside the dataset's own folder.
 *
 * Kept beside the data rather than in a central index so it cannot drift out of sync with what is
 * actually on disk: a folder copied, moved or restored from a backup carries its owner with it, and
 * a half-written index can never orphan a dataset or, worse, mark an admin's data deletable.
 */
const OWNER_FILE = 'owner.json';

/** Anonymous uploads are swept after this long. Admin uploads are kept until deleted by hand. */
export const USER_UPLOAD_LIFETIME_MS = 48 * 60 * 60 * 1000;

/**
 * The owner of a dataset, defaulting to admin.
 *
 * Defaulting the *other* way would be a trap: anything untagged - a dataset from before this
 * existed, a restored backup, a folder whose write was interrupted - would become anonymous, which
 * means publicly deletable and swept within two days. Unreadable metadata should cost an admin a
 * manual delete, never cost them the data.
 */
export function readOwner(folderPath) {
    try {
        const raw = fs.readFileSync(path.join(folderPath, OWNER_FILE), 'utf8');
        const meta = JSON.parse(raw);
        return {
            owner: meta.owner === 'user' ? 'user' : 'admin',
            uploaded: Number(meta.uploaded) || folderTimestamp(folderPath),

            // Which browser uploaded it, as a hash. Absent on anything uploaded before this existed,
            // which leaves it deletable by the admin alone - the safe direction.
            uploaderHash: meta.uploaderHash || null,
        };
    } catch {
        return { owner: 'admin', uploaded: folderTimestamp(folderPath), untagged: true };
    }
}

export function writeOwner(folderPath, owner, uploaded = Date.now(), uploaderHash = null) {
    const meta = { owner: owner === 'user' ? 'user' : 'admin', uploaded, uploaderHash };
    fs.writeFileSync(path.join(folderPath, OWNER_FILE), JSON.stringify(meta, null, 2));
    return meta;
}

/**
 * Upload time from the folder name, which already starts with one - "1786768423956_CT_body_195".
 * Falls back to the folder's own mtime for anything named differently.
 */
function folderTimestamp(folderPath) {
    const match = path.basename(folderPath).match(/^(\d{10,})_/);
    if (match) return Number(match[1]);

    try {
        return fs.statSync(folderPath).mtimeMs;
    } catch {
        return Date.now();
    }
}

function datasetFolders() {
    if (!fs.existsSync(UPLOADS_DIR)) return [];

    return fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => path.join(UPLOADS_DIR, entry.name));
}

/**
 * Gives every untagged dataset to the admin.
 *
 * Runs at startup and is idempotent. Without it the first sweep after this feature ships would treat
 * every dataset uploaded before it as anonymous and delete the lot.
 */
export function tagUntaggedAsAdmin() {
    let tagged = 0;

    for (const folder of datasetFolders()) {
        if (fs.existsSync(path.join(folder, OWNER_FILE))) continue;

        try {
            writeOwner(folder, 'admin', folderTimestamp(folder));
            tagged++;
        } catch (error) {
            console.error(`[owner] could not tag ${path.basename(folder)}: ${error.message}`);
        }
    }

    if (tagged > 0)
        console.log(`[owner] tagged ${tagged} existing dataset(s) as admin-owned`);

    return tagged;
}

/**
 * Deletes anonymous uploads older than the lifetime.
 *
 * Called at startup and periodically. Startup matters most here: the service sleeps when idle, so
 * nothing runs between visits - a dataset can outlive its 48 hours while the server is asleep and is
 * cleared when it next wakes, which is the first moment anyone could have seen it anyway.
 */
export function sweepExpiredUploads(now = Date.now()) {
    const expired = [];

    for (const folder of datasetFolders()) {
        const meta = readOwner(folder);
        if (meta.owner !== 'user') continue;

        const age = now - meta.uploaded;
        if (age < USER_UPLOAD_LIFETIME_MS) continue;

        try {
            fs.rmSync(folder, { recursive: true, force: true });
            expired.push({ folder: path.basename(folder), hours: Math.round(age / 3600000) });
        } catch (error) {
            console.error(`[sweep] could not delete ${path.basename(folder)}: ${error.message}`);
        }
    }

    if (expired.length > 0) {
        console.log(`[sweep] removed ${expired.length} expired upload(s): ` +
            expired.map(e => `${e.folder} (${e.hours}h)`).join(', '));
    }

    return expired;
}

/** Milliseconds until an anonymous upload is swept; null for anything that is not swept. */
export function expiresIn(meta, now = Date.now()) {
    if (meta.owner !== 'user') return null;
    return Math.max(0, meta.uploaded + USER_UPLOAD_LIFETIME_MS - now);
}
