// A one-shot process bounds native decoder lifetime, including on cancellation.
// Binary input on stdin, one JSON result on stdout. Never return input on error.
import sharp from 'sharp';
sharp.cache(false);
sharp.concurrency(1);
const maxEdge = Number(process.argv[2]);
const options = { limitInputPixels: 40_000_000, pages: 1, failOn: 'warning' };
const reject = code => { throw Object.assign(new Error(code), { code }); };
async function convert(input) {
  let source;
  try { source = await sharp(input, options).metadata(); }
  catch (e) { reject(/pixel limit|memory/i.test(e.message) ? 'IMAGE_LIMIT' : 'IMAGE_INVALID'); }
  const { width, height, format, hasAlpha, pages = 1 } = source;
  if (!['jpeg','png','webp','gif','tiff','heif'].includes(format) || !width || !height) reject('IMAGE_INVALID');
  if (pages > 256 || width * height > options.limitInputPixels) reject('IMAGE_LIMIT');
  // Bake orientation, including mirrored EXIF values, into pixels before stripping tags.
  const decoded = sharp(input, options).autoOrient().toColourspace('srgb');
  if (maxEdge) decoded.resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
  const lossless = hasAlpha || (format === 'png' && (!maxEdge || Math.max(width, height) <= maxEdge));
  const encoder = lossless ? decoded.png({ compressionLevel: 6 }) : decoded.jpeg({ quality: 84 });
  const bytes = await encoder.toBuffer();
  if (bytes.length > (maxEdge ? 5_000_000 : 15_000_000)) reject('IMAGE_LIMIT');
  const check = await sharp(bytes, options).metadata();
  if (check.format !== (lossless ? 'png' : 'jpeg') || !check.width || !check.height ||
      check.exif || check.iptc || check.xmp || check.orientation || check.comments?.length ||
      (hasAlpha && !check.hasAlpha)) reject('IMAGE_SANITIZE_FAILED');
  return { block: { type: 'image', mimeType: 'image/' + check.format, data: bytes.toString('base64') },
    privacy: { metadataCleared: true, previewOnly: pages > 1 },
    original: { width, height, format }, output: { width: check.width, height: check.height, format: check.format } };
}
try {
  const parts = [];
  for await (const part of process.stdin) parts.push(part);
  const result = await convert(Buffer.concat(parts));
  process.stdout.write(JSON.stringify(result));
} catch (e) {
  process.stdout.write(JSON.stringify({ error: ['IMAGE_LIMIT','IMAGE_INVALID'].includes(e.code) ? e.code : 'IMAGE_SANITIZE_FAILED' }));
}
