import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const MAX_BYTES = 20 * 1024 * 1024;
export class TelegramFileError extends Error {}

async function permittedPath(filePath, configDir) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) throw new TelegramFileError('Provide one file path.');
  const expanded = filePath.startsWith('~/') ? path.join(os.homedir(), filePath.slice(2)) : filePath;
  if (!path.isAbsolute(expanded)) throw new TelegramFileError('Provide an absolute file path or a ~/ path.');
  const realConfig = await fs.promises.realpath(configDir);
  const protectedPath = value => {
    const name = path.basename(value);
    return value === configDir || value.startsWith(configDir + path.sep)
      || value === realConfig || value.startsWith(realConfig + path.sep)
      || /(?:^|\/)(?:\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.copilot|\.config|\.git|Keychains)(?:\/|$)/i.test(value)
      || /^(?:\/private)?\/etc(?:\/|$)/.test(value)
      || /^(?:\.env(?:\.|$)|\.npmrc$|.*(?:credentials|secrets|private[-_]?key).*|telegram(?:-state)?\.json$)/i.test(name)
      || /\.(?:pem|key|p12|pfx)$/i.test(name);
  };
  if (protectedPath(path.resolve(expanded))) throw new TelegramFileError('Credentials and protected configuration cannot be sent through Telegram.');
  const real = await fs.promises.realpath(expanded);
  if (protectedPath(real)) throw new TelegramFileError('Credentials and protected configuration cannot be sent through Telegram.');
  return real;
}

export async function findTelegramFiles(folder, query, configDir, signal) {
  if (typeof query !== 'string' || query.length > 100 || !query.trim()) throw new TelegramFileError('Provide part of the file name to search for.');
  const terms = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
  const real = await permittedPath(folder, configDir);
  const directory = await fs.promises.opendir(real);
  const matches = [];
  let count = 0;
  for await (const entry of directory) {
    signal?.throwIfAborted();
    if (++count > 10000) throw new TelegramFileError('This folder is too large to search. Use /send with the exact file path.');
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const name = entry.name.normalize('NFKC').toLowerCase();
    if (!terms.every(term => name.includes(term))) continue;
    const candidate = path.join(real, entry.name);
    try { await permittedPath(candidate, configDir); }
    catch (error) { if (error instanceof TelegramFileError) continue; throw error; }
    matches.push({ name: entry.name, path: candidate });
    if (matches.length > 10) throw new TelegramFileError('More than ten files match. Give a more specific file name.');
  }
  return matches.sort((a, b) => a.name.localeCompare(b.name));
}

export async function telegramDocument(filePath, configDir, chatId) {
  const real = await permittedPath(filePath, configDir);
  const file = await fs.promises.open(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new TelegramFileError('Only individual regular files can be sent, not folders or devices.');
    if (stat.size > MAX_BYTES) throw new TelegramFileError('Telegram attachments are limited to 20 MB.');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const result = await file.read(buffer, length, buffer.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    if (length !== stat.size || (await file.stat()).mtimeMs !== stat.mtimeMs) throw new TelegramFileError('The file changed while being read. Try again when it is finished.');
    bytes = buffer.subarray(0, length);
  } finally { await file.close(); }
  const name = path.basename(real);
  const filename = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const boundary = 'fauna-' + crypto.randomBytes(24).toString('hex');
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { name, body, contentType: `multipart/form-data; boundary=${boundary}` };
}
