import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { renderMarkdownPdf } from '../routes/markdown-pdf-and-youtube.js';
import { pathWithinRoot } from './task-scope.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function currentDocument(receipt) {
  try {
    const stat = await fs.lstat(receipt.path);
    return stat.isFile() && stat.size === receipt.bytes && digest(await fs.readFile(receipt.path)) === receipt.sha256;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function headerImage(file, { assets, request, home }) {
  if (!file) return null;
  if (!path.isAbsolute(file) || (!assets.some(asset => asset.absolutePath === file) && !request.includes(file))) {
    throw new Error('Use an attached image or an absolute image path supplied by the user.');
  }
  const real = await fs.realpath(file);
  if (!pathWithinRoot(real, await fs.realpath(home))) throw new Error('Image outside the allowed folder.');
  const stat = await fs.stat(real);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Use a local image up to 8 MB.');
  const { default: sharp } = await import('sharp');
  const image = sharp(await fs.readFile(real), { limitInputPixels: 32_000_000 });
  const { format } = await image.metadata();
  if (!['jpeg', 'png', 'webp'].includes(format)) throw new Error('Use a PNG, JPEG or WebP image.');
  const bytes = await image.rotate().resize(720, 320, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  return 'data:image/png;base64,' + bytes.toString('base64');
}

export async function writeDocument({ filename, content, imagePath }, context) {
  if (typeof filename !== 'string' || !/^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]{0,119}\.(?:pdf|md|txt)$/iu.test(filename)) {
    throw new Error('Provide a filename ending in .pdf, .md or .txt without directories.');
  }
  if (typeof content !== 'string' || !content.trim() || content.length > 500000) throw new Error('Provide nonempty document content up to 500,000 characters.');
  const format = path.extname(filename).slice(1).toLowerCase();
  if (imagePath && format !== 'pdf') throw new Error('Use PDF for an embedded image.');
  const target = path.join(context.directory, filename);
  let bytes;
  if (format === 'pdf') {
    const image = await headerImage(imagePath, context);
    bytes = await renderMarkdownPdf(content, { BrowserWindow: context.BrowserWindow, headerImage: image });
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) || !bytes.subarray(-1024).includes('%%EOF')
      || !/\/Type\s*\/Page\b/.test(bytes.toString('latin1')) || (image && !bytes.includes('/Subtype /Image'))) {
      throw new Error('PDF verification failed. Check the rendered content and image.');
    }
  } else bytes = Buffer.from(content);
  context.signal?.throwIfAborted();
  const home = await fs.realpath(context.home);
  for (const directory of [path.dirname(context.directory), context.directory]) {
    const expected = path.join(home, path.relative(context.home, directory));
    if (!pathWithinRoot(expected, home)) throw new Error('Output folder outside the allowed home.');
    await fs.mkdir(directory, { recursive: true });
    if (await fs.realpath(directory) !== expected) throw new Error('Use a managed output folder without symbolic links.');
  }
  const file = await fs.open(target, 'wx', 0o600);
  const result = { path: target, format, bytes: bytes.length, sha256: digest(bytes), image: !!imagePath };
  try {
    try { await file.writeFile(bytes); } finally { await file.close(); }
    if (!await currentDocument(result)) throw new Error('Document readback failed.');
    context.signal?.throwIfAborted();
    return result;
  } catch (error) {
    await fs.unlink(target);
    throw error;
  }
}
