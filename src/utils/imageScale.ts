/**
 * Printer images are kept inside the profile store, which is persisted to
 * `localStorage` — about 5 MB for the whole origin, and the store is written
 * twice (state plus a fallback copy). A photo straight off a phone arrives as a
 * multi-megabyte base64 PNG and fills that budget on its own, after which every
 * later profile change fails to persist. These images are only ever shown as
 * thumbnails, so anything above this budget is re-encoded lossily.
 */
export const PROFILE_IMAGE_MAX_DIMENSION = 512;
export const PROFILE_IMAGE_DATA_URL_BUDGET = 131_072;

/**
 * An image data URL re-encoded to fit `maxLength`, scaled so its longest edge is
 * at most `maxDimension`. `src` itself when it already fits or cannot be decoded.
 */
export async function compactImageDataUrl(
    src: string,
    options: { maxDimension?: number; maxLength?: number; quality?: number } = {},
): Promise<string> {
    const {
        maxDimension = PROFILE_IMAGE_MAX_DIMENSION,
        maxLength = PROFILE_IMAGE_DATA_URL_BUDGET,
        quality = 0.9,
    } = options;

    if (src.length <= maxLength) return src;
    if (typeof document === 'undefined') return src;

    const image = new Image();
    image.src = src;
    await image.decode();

    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height) return src;

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return src;

    let scale = Math.min(1, maxDimension / Math.max(width, height));
    let encoded = src;

    for (;;) {
        const targetWidth = Math.max(1, Math.round(width * scale));
        const targetHeight = Math.max(1, Math.round(height * scale));
        canvas.width = targetWidth;
        canvas.height = targetHeight;
        context.drawImage(image, 0, 0, targetWidth, targetHeight);
        // A renderer without a WebP encoder hands back PNG; the loop still shrinks.
        encoded = canvas.toDataURL('image/webp', quality);
        if (encoded.length <= maxLength) return encoded;
        if (Math.max(targetWidth, targetHeight) <= 48) break;
        scale *= 0.6;
    }

    return encoded.length < src.length ? encoded : src;
}
