const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sqlite3 = require('./backend/node_modules/sqlite3');

const source = path.resolve('./backend/predictive_maint.db');
const backupDir = path.resolve('./backend/backups');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const destination = path.join(backupDir, `verified_backup_${stamp}.db`);

function openReadOnly(file) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY, err => {
            if (err) reject(err);
            else resolve(db);
        });
    });
}

function get(db, sql) {
    return new Promise((resolve, reject) => {
        db.get(sql, (err, row) => err ? reject(err) : resolve(row));
    });
}

function all(db, sql) {
    return new Promise((resolve, reject) => {
        db.all(sql, (err, rows) => err ? reject(err) : resolve(rows));
    });
}

function close(db) {
    return new Promise(resolve => db.close(resolve));
}

async function inspect(db) {
    const integrity = await get(db, 'PRAGMA integrity_check');

    if (integrity.integrity_check !== 'ok') {
        throw new Error('Integrity check failed');
    }

    const tables = await all(
        db,
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );

    const counts = {};

    for (const table of tables) {
        const safeName = '"' + table.name.replace(/"/g, '""') + '"';
        const result = await get(db, `SELECT COUNT(*) AS total FROM ${safeName}`);
        counts[table.name] = result.total;
    }

    return { integrity: integrity.integrity_check, counts };
}

async function main() {
    if (!fs.existsSync(source)) throw new Error('Original database not found.');

    fs.mkdirSync(backupDir, { recursive: true });

    // Copy only. The original file is never opened for writing.
    fs.copyFileSync(source, destination);

    const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
    const backupHash = crypto.createHash('sha256').update(fs.readFileSync(destination)).digest('hex');

    if (sourceHash !== backupHash) {
        throw new Error('Backup hash does not match original.');
    }

    const originalDb = await openReadOnly(source);
    const backupDb = await openReadOnly(destination);

    try {
        const original = await inspect(originalDb);
        const backup = await inspect(backupDb);

        if (JSON.stringify(original.counts) !== JSON.stringify(backup.counts)) {
            throw new Error('Original and backup record counts do not match.');
        }

        console.log('\nVERIFIED BACKUP SUCCESSFUL');
        console.log('Backup file:', destination);
        console.log('Backup size:', fs.statSync(destination).size, 'bytes');
        console.log('Original integrity:', original.integrity);
        console.log('Backup integrity:', backup.integrity);
        console.log('Tables verified:', Object.keys(backup.counts).length);
        console.log('Record counts:', backup.counts);
        console.log('SHA-256 matches:', sourceHash === backupHash);
        console.log('\nOriginal database was not modified.');
    } finally {
        await close(backupDb);
        await close(originalDb);
    }
}

main().catch(error => {
    console.error('\nBACKUP VERIFICATION FAILED:', error.message);
    process.exitCode = 1;
});
