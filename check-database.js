const sqlite3 = require('./backend/node_modules/sqlite3');
const fs = require('fs');
const path = require('path');

const originalPath = path.resolve('./backend/predictive_maint.db');
const backupPath = path.resolve('./backend/backups/preserved_data_2026-12-12T09-30-51-150Z.db');

console.log('ORIGINAL DATABASE');
console.log('Exists:', fs.existsSync(originalPath));
console.log('Size:', fs.existsSync(originalPath) ? fs.statSync(originalPath).size : 'NOT FOUND');

console.log('\nBACKUP FILE');
console.log('Exists:', fs.existsSync(backupPath));
console.log('Size:', fs.existsSync(backupPath) ? fs.statSync(backupPath).size : 'NOT FOUND');

if (!fs.existsSync(originalPath)) process.exit(1);

const db = new sqlite3.Database(originalPath, sqlite3.OPEN_READONLY);

db.get('PRAGMA integrity_check', (err, result) => {
    if (err) {
        console.error('Original integrity check failed:', err.message);
        return db.close();
    }

    console.log('\nORIGINAL INTEGRITY:', result.integrity_check);

    db.all(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        (tableErr, tables) => {
            if (tableErr) {
                console.error(tableErr.message);
                return db.close();
            }

            console.log('ORIGINAL TABLE COUNT:', tables.length);
            console.log('TABLE NAMES:', tables.map(t => t.name));

            db.close();
        }
    );
});
