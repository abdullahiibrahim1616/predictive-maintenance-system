const sqlite3 = require('./backend/node_modules/sqlite3');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const source = path.resolve('./backend/predictive_maint.db');
const folder = path.resolve('./backend/backups');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const destination = path.join(folder, `preserved_data_${stamp}.db`);

if (!fs.existsSync(source)) {
    console.error('STOP: Original database not found.');
    process.exit(1);
}

fs.mkdirSync(folder, { recursive: true });

const original = new sqlite3.Database(source, sqlite3.OPEN_READONLY);

original.backup(destination, (backupError) => {
    if (backupError) {
        console.error('BACKUP FAILED:', backupError.message);
        return original.close();
    }

    const copy = new sqlite3.Database(destination, sqlite3.OPEN_READONLY);

    copy.get('PRAGMA integrity_check', (error, result) => {
        if (error || !result || result.integrity_check !== 'ok') {
            console.error('BACKUP VERIFICATION FAILED:', error || result);
            return copy.close(() => original.close());
        }

        copy.all(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            (tableError, tables) => {
                if (tableError) {
                    console.error(tableError.message);
                    return copy.close(() => original.close());
                }

                let index = 0;
                const counts = {};

                function inspectNext() {
                    if (index >= tables.length) {
                        const hash = crypto.createHash('sha256')
                            .update(fs.readFileSync(destination))
                            .digest('hex');

                        console.log('\nBACKUP SUCCESSFUL');
                        console.log('File:', destination);
                        console.log('Integrity:', result.integrity_check);
                        console.log('Tables:', Object.keys(counts).length);
                        console.log('Record counts:', counts);
                        console.log('SHA-256:', hash);

                        return copy.close(() => original.close(() => {
                            console.log('\nOriginal database was opened READ-ONLY.');
                            console.log('Original database was not modified.');
                        }));
                    }

                    const name = tables[index++].name;
                    const safeName = '"' + name.replace(/"/g, '""') + '"';

                    copy.get(`SELECT COUNT(*) AS total FROM ${safeName}`, (countError, row) => {
                        if (countError) {
                            console.error('Count verification failed:', name, countError.message);
                            return copy.close(() => original.close());
                        }

                        counts[name] = row.total;
                        inspectNext();
                    });
                }

                inspectNext();
            }
        );
    });
});
