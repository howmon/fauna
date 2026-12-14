import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { telegramDocument, findTelegramFiles } from '../server/lib/telegram-files.js';

describe('Telegram file attachments', () => {
  let dir, config;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-file-test-'));
    config = path.join(dir, 'config');
    fs.mkdirSync(config);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  it('builds binary multipart data with the bound private recipient and file contents', async () => {
    const file = path.join(dir, 'report.pdf');
    const bytes = Buffer.from([0, 1, 255, 42]);
    fs.writeFileSync(file, bytes);
    const upload = await telegramDocument(file, config, '7');
    expect(upload.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(upload.body.includes(bytes)).toBe(true);
    expect(upload.body.toString()).toContain('name="chat_id"\r\n\r\n7');
    expect(upload.body.toString()).toContain('filename="report.pdf"');
  });
  it('rejects folders, oversized files and credential paths, including a disguised symlink', async () => {
    await expect(telegramDocument(dir, config, '7')).rejects.toThrow('regular files');
    const large = path.join(dir, 'large.pdf');
    fs.writeFileSync(large, '');
    fs.truncateSync(large, 20 * 1024 * 1024 + 1);
    await expect(telegramDocument(large, config, '7')).rejects.toThrow('20 MB');
    const secret = path.join(config, 'settings.json');
    fs.writeFileSync(secret, 'fixture protected data');
    const disguised = path.join(dir, 'report.pdf');
    fs.symlinkSync(secret, disguised);
    await expect(telegramDocument(disguised, config, '7')).rejects.toThrow('protected configuration');
    await expect(telegramDocument(path.join(dir, '.env'), config, '7')).rejects.toThrow('protected configuration');
    await expect(telegramDocument('relative/report.pdf', config, '7')).rejects.toThrow('absolute file path');
  });
  it('matches filename words only within the requested folder, without recursion or protected entries', async () => {
    fs.writeFileSync(path.join(dir, 'Zenith_Abey.jpg'), 'fixture');
    fs.writeFileSync(path.join(dir, 'other.jpg'), 'fixture');
    fs.writeFileSync(path.join(dir, 'Zenith Abey secrets.txt'), 'protected fixture');
    fs.mkdirSync(path.join(dir, 'nested'));
    fs.writeFileSync(path.join(dir, 'nested', 'Zenith Abey.png'), 'nested fixture');
    fs.symlinkSync(path.join(dir, 'other.jpg'), path.join(dir, 'Zenith Abey link.jpg'));
    expect(await findTelegramFiles(dir, 'zenith abey', config)).toEqual([
      { name: 'Zenith_Abey.jpg', path: fs.realpathSync(path.join(dir, 'Zenith_Abey.jpg')) },
    ]);
    await expect(findTelegramFiles(config, 'settings', config)).rejects.toThrow('protected configuration');
    await expect(findTelegramFiles(dir, '   ', config)).rejects.toThrow('file name');
  });
  it('requires refinement instead of silently picking among more than ten matches', async () => {
    for (let i = 0; i < 11; i++) fs.writeFileSync(path.join(dir, `report-${i}.pdf`), 'fixture');
    await expect(findTelegramFiles(dir, 'report', config)).rejects.toThrow('More than ten');
  });
});
