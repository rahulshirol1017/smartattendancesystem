#!/usr/bin/env node
/**
 * Automated Local Database Backup & Restore Verification Script
 *
 * - Strictly targets LOCAL store files (never modifies production MongoDB Atlas).
 * - Writes timestamped backups into `.backup/automated/` (separate from primary DB).
 * - Generates SHA-256 manifest checksums and verifies integrity via isolated restore test.
 * - Usage:
 *     node scripts/backup_and_restore_test.mjs
 *     node scripts/backup_and_restore_test.mjs --source .local_db/vtu_attendance_store.json --restore-test
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const args = process.argv.slice(2);
const sourceFlagIdx = args.indexOf('--source');
const sourcePath = path.resolve(
  sourceFlagIdx >= 0 && args[sourceFlagIdx + 1]
    ? args[sourceFlagIdx + 1]
    : '.local_db/vtu_attendance_store.json'
);
const backupRoot = path.resolve('.backup/automated');
const runRestoreTest = args.includes('--restore-test');
const maxRetentionCount = 14;

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function summarizeStore(data) {
  return {
    users: Array.isArray(data.users) ? data.users.length : 0,
    sections: Array.isArray(data.sections) ? data.sections.length : 0,
    subjects: Array.isArray(data.subjects) ? data.subjects.length : 0,
    classes: Array.isArray(data.classes) ? data.classes.length : 0,
    records: Array.isArray(data.records) ? data.records.length : 0,
    qrSessions: Array.isArray(data.qrSessions) ? data.qrSessions.length : 0,
  };
}

function pruneOldBackups() {
  if (!fs.existsSync(backupRoot)) return;
  const dirs = fs
    .readdirSync(backupRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('backup-'))
    .map((d) => d.name)
    .sort();
  while (dirs.length > maxRetentionCount) {
    const oldest = dirs.shift();
    fs.rmSync(path.join(backupRoot, oldest), { recursive: true, force: true });
  }
}

if (!fs.existsSync(sourcePath)) {
  console.error(`Source database file not found: ${sourcePath}`);
  process.exit(1);
}

const ts = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = path.join(backupRoot, `backup-${ts}`);
fs.mkdirSync(backupDir, { recursive: true });

const raw = fs.readFileSync(sourcePath, 'utf8');
const parsed = JSON.parse(raw);
const counts = summarizeStore(parsed);

const destFile = path.join(backupDir, path.basename(sourcePath));
fs.copyFileSync(sourcePath, destFile);
const checksum = sha256File(destFile);

const manifest = {
  createdAt: new Date().toISOString(),
  sourcePath: path.basename(sourcePath),
  sha256: checksum,
  sizeBytes: fs.statSync(destFile).size,
  counts,
};
fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
pruneOldBackups();

console.log(JSON.stringify({ ok: true, action: 'backup', backupDir, manifest }, null, 2));

if (runRestoreTest) {
  const tmpRestoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vtu-restore-test-'));
  try {
    const restoredFile = path.join(tmpRestoreDir, path.basename(sourcePath));
    fs.copyFileSync(destFile, restoredFile);
    const restoredChecksum = sha256File(restoredFile);
    const restoredCounts = summarizeStore(JSON.parse(fs.readFileSync(restoredFile, 'utf8')));

    const checksumOk = restoredChecksum === manifest.sha256;
    const countsOk = JSON.stringify(restoredCounts) === JSON.stringify(manifest.counts);

    console.log(
      JSON.stringify(
        {
          ok: checksumOk && countsOk,
          action: 'restore_test',
          isolatedTarget: restoredFile,
          checksumMatch: checksumOk,
          countsMatch: countsOk,
          restoredCounts,
        },
        null,
        2
      )
    );

    if (!checksumOk || !countsOk) {
      process.exit(1);
    }
  } finally {
    fs.rmSync(tmpRestoreDir, { recursive: true, force: true });
  }
}
