const sqlite3 = require('./backend/node_modules/sqlite3');

const file = './backend/backups/verified_backup_2026-12-12T09-42-51-333Z.db';
const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY);

db.all(
  "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  async (err, tables) => {
    if (err) {
      console.error(err.message);
      return db.close();
    }

    for (const table of tables) {
      await new Promise(resolve => {
        db.all(`PRAGMA table_info("${table.name}")`, (error, columns) => {
          console.log('\nTABLE:', table.name);

          if (error) {
            console.error(error.message);
          } else {
            for (const column of columns) {
              console.log(`${column.name} | ${column.type} | NOT NULL: ${column.notnull}`);
            }
          }

          resolve();
        });
      });
    }

    db.close();
  }
);
