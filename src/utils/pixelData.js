import losslessJpeg from 'jpeg-lossless-decoder-js';

export const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

/**
 * Transfer syntaxes whose pixel data is stored as plain bytes, which can be read directly.
 */
const UNCOMPRESSED = new Set([
    '1.2.840.10008.1.2',        // implicit VR little endian
    '1.2.840.10008.1.2.1',      // explicit VR little endian
    '1.2.840.10008.1.2.1.99',   // deflated explicit VR little endian (dcmjs inflates it for us)
    '1.2.840.10008.1.2.2',      // explicit VR big endian
]);

/** Compressed syntaxes this can decode. Both are the lossless JPEG that CT archives tend to use. */
const LOSSLESS_JPEG = new Set([
    '1.2.840.10008.1.2.4.57',   // JPEG lossless, non-hierarchical (process 14)
    '1.2.840.10008.1.2.4.70',   // JPEG lossless, first-order prediction (process 14, SV1)
]);

/** Everything else compressed, named so a refusal can say what it actually was. */
const KNOWN_COMPRESSED = {
    '1.2.840.10008.1.2.4.50': 'JPEG baseline (lossy)',
    '1.2.840.10008.1.2.4.51': 'JPEG extended (lossy)',
    '1.2.840.10008.1.2.4.80': 'JPEG-LS lossless',
    '1.2.840.10008.1.2.4.81': 'JPEG-LS near-lossless',
    '1.2.840.10008.1.2.4.90': 'JPEG 2000 lossless',
    '1.2.840.10008.1.2.4.91': 'JPEG 2000',
    '1.2.840.10008.1.2.5': 'RLE lossless',
};

/**
 * The encapsulated fragments of a compressed image, concatenated.
 *
 * dcmjs hands compressed pixel data back as one ArrayBuffer per fragment. A single frame is usually
 * one fragment, but it is allowed to be several, and treating only the first as the whole image is
 * exactly the kind of thing that decodes to a plausible-looking wrong picture.
 */
function encapsulatedBytes(pixelData) {
    const fragments = (Array.isArray(pixelData) ? pixelData : [pixelData])
        .map(part => part instanceof ArrayBuffer ? new Uint8Array(part)
            : part?.buffer ? new Uint8Array(part.buffer, part.byteOffset ?? 0, part.byteLength)
            : null)
        .filter(Boolean);

    if (fragments.length === 0)
        throw new Error('compressed pixel data had no readable fragments');

    if (fragments.length === 1) return fragments[0];

    const total = fragments.reduce((sum, f) => sum + f.length, 0);
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const fragment of fragments) {
        joined.set(fragment, offset);
        offset += fragment.length;
    }
    return joined;
}

/**
 * Reads a slice's pixels, decoding them first if the file is compressed.
 *
 * The transfer syntax is not optional in practice, and passing nothing is treated as uncompressed
 * only because that is what every previously working dataset was. The reason this matters: a
 * JPEG-compressed slice read as raw 16-bit pixels does not fail. It yields numbers - the compressed
 * byte stream reinterpreted - and a whole-chest CT comes out with a value range like -33792..31742
 * instead of Hounsfield units, which then flows into the volume, the mesh and the segmentation with
 * nothing anywhere reporting a problem. Guessing wrong here is silent, so it is checked.
 */
export function extractPixelData(dataset, transferSyntaxUid = null) {
    if (!dataset.PixelData) {
        throw new Error('No pixel data found in DICOM file');
    }

    const syntax = transferSyntaxUid || dataset._transferSyntaxUID || null;
    const bitsAllocated = dataset.BitsAllocated || 16;
    const pixelRepresentation = dataset.PixelRepresentation || 0;

    if (syntax && !UNCOMPRESSED.has(syntax)) {
        if (LOSSLESS_JPEG.has(syntax))
            return decodeLosslessJpeg(dataset, syntax, bitsAllocated, pixelRepresentation);

        const name = KNOWN_COMPRESSED[syntax] || 'an unsupported compression';
        throw new Error(
            `pixel data is ${name} (${syntax}), which this server cannot decode. ` +
            'Re-export the series as uncompressed DICOM, or convert it with dcmdjpeg/gdcmconv.');
    }

    let rawPixelData;
    if (dataset.PixelData.buffer) {
        rawPixelData = dataset.PixelData;
    } else if (Array.isArray(dataset.PixelData) && dataset.PixelData[0] instanceof ArrayBuffer) {
        rawPixelData = new Uint8Array(dataset.PixelData[0]);
    } else if (typeof dataset.PixelData === 'object' && dataset.PixelData[0] && dataset.PixelData[0].buffer) {
        rawPixelData = dataset.PixelData[0];
    } else if (dataset.PixelData.byteArray) {
        rawPixelData = dataset.PixelData.byteArray;
    } else if (typeof dataset.PixelData === 'string') {
        rawPixelData = new Uint8Array(Buffer.from(dataset.PixelData, 'base64'));
    } else {
        throw new Error('Unknown PixelData format');
    }

    if (bitsAllocated <= 8) {
        return new Uint8Array(rawPixelData.buffer || rawPixelData);
    }
    if (pixelRepresentation === 0) {
        return new Uint16Array(rawPixelData.buffer || rawPixelData);
    }
    return new Int16Array(rawPixelData.buffer || rawPixelData);
}

function decodeLosslessJpeg(dataset, syntax, bitsAllocated, pixelRepresentation) {
    const bytes = encapsulatedBytes(dataset.PixelData);

    let decoded;
    try {
        const decoder = new losslessJpeg.Decoder();
        decoded = decoder.decode(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch (error) {
        throw new Error(`could not decode ${syntax} pixel data: ${error.message}`);
    }

    // The decoder returns 8-bit or 16-bit samples depending on the image's precision, and the sign
    // is the dataset's business rather than the codec's - CT stores signed values, so the same bytes
    // have to be reinterpreted rather than converted.
    const expected = (dataset.Rows || 0) * (dataset.Columns || 0);
    const samples = bitsAllocated <= 8
        ? new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
        : pixelRepresentation === 0
            ? new Uint16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength / 2)
            : new Int16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength / 2);

    if (expected && samples.length !== expected) {
        throw new Error(
            `decoded ${samples.length} samples but the header says ${dataset.Rows}x${dataset.Columns} ` +
            `= ${expected} - the frame may be split across fragments in a way this does not handle`);
    }

    return samples;
}
