import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import crc32 from 'buffer-crc32';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { accountsDir, isArchiveFileName } from './paths.js';
import { credentialProblem } from './accounts.js';

const maxEntry = 2 * 1024 * 1024;
const maxTotal = 64 * 1024 * 1024;

function checkName(name, names) {
  if (!isArchiveFileName(name)) {
    throw new Error('Unsupported account filename in archive.');
  }
  const key = name.normalize('NFC').toLowerCase();
  if (names?.has(key)) throw new Error('Duplicate account filename in archive.');
  names?.add(key);
}

function checkPayload(data, name) {
  // JSON.parse errors can include fragments of credentials.
  let auth;
  try { auth = JSON.parse(data.toString('utf8')); }
  catch { throw new Error(`${name}: Invalid account JSON.`); }
  const problem = credentialProblem(auth);
  if (problem) throw new Error(`${name}: ${problem}`);
}

function checkSize(size, total) {
  if (size > maxEntry || total > maxTotal) throw new Error('Account backup exceeds the size limit.');
}

export async function exportAccounts(file) {
  const zip = new yazl.ZipFile();
  const names = new Set();
  let total = 0;
  const dir = accountsDir();
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(err => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  for (const entry of entries) {
    if (!entry.isFile() || !/_auth\.json$/i.test(entry.name)) continue;
    checkName(entry.name, names);
    const source = path.join(dir, entry.name);
    checkSize((await fs.stat(source)).size, total);
    const data = await fs.readFile(source);
    total += data.length;
    checkSize(data.length, total);
    checkPayload(data, entry.name);
    zip.addBuffer(data, 'accounts/' + entry.name, { mode: 0o100600 });
  }
  if (!names.size) throw new Error('No archived accounts to export.');
  const staging = await fs.mkdtemp(path.join(path.dirname(file), '.account-export-'));
  const temporary = path.join(staging, 'backup.zip');
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    const written = pipeline(zip.outputStream, handle.createWriteStream());
    zip.end();
    await written;
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
  return 'Exported ' + names.size + ' account(s). This ZIP contains unencrypted sign-in credentials.';
}

async function readAccountZip(file) {
  const zip = await yauzl.openPromise(file);
  const names = new Set();
  const accounts = new Map();
  let total = 0;
  try {
    for await (const entry of zip.eachEntry()) {
      const member = entry.fileName;
      if (member === 'accounts/' || member.startsWith('__MACOSX/') ||
          member === '.DS_Store' || member === 'accounts/.DS_Store') continue;
      const name = member.replace(/^accounts\//, '');
      checkName(name, names);
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (kind && kind !== 0o100000) throw new Error('Expected a regular account file.');
      total += entry.uncompressedSize;
      checkSize(entry.uncompressedSize, total);
      const data = await buffer(await zip.openReadStreamPromise(entry));
      if (crc32.unsigned(data) !== entry.crc32) throw new Error('Damaged ZIP entry.');
      checkPayload(data, name);
      accounts.set(name, data);
    }
  } finally {
    zip.close();
  }
  if (!accounts.size) throw new Error('No archived accounts found in ZIP.');
  return accounts;
}

async function readSingleAccount(file) {
  const name = path.basename(file);
  checkName(name);
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw new Error('Choose a regular account JSON file.');
  checkSize(stat.size, stat.size);
  const data = await buffer(createReadStream(file, { end: maxEntry }));
  checkSize(data.length, data.length);
  checkPayload(data, name);
  return new Map([[name, data]]);
}

export async function importAccounts(file) {
  const accounts = /_auth\.json$/i.test(file) ? await readSingleAccount(file) : await readAccountZip(file);
  const dir = accountsDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const staging = await fs.mkdtemp(path.join(dir, '.account-import-'));
  let imported = 0;
  try {
    for (const [name, data] of accounts) {
      const staged = path.join(staging, name);
      await fs.writeFile(staged, data, { mode: 0o600, flag: 'wx' });
    }
    for (const name of accounts.keys()) {
      try {
        // Publish a complete file only if no other importer or login created it first.
        await fs.link(path.join(staging, name), path.join(dir, name));
        imported++;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
  return 'Imported ' + imported + ' account(s). Skipped ' + (accounts.size - imported) + ' existing.';
}
