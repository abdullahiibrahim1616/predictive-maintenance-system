const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const { db, dbType } = require('../src/config/db');
const { runMigrations } = require('../src/database/migrator');

const supportedTables = new Set([
    'audit_logs',
    'cost_avoidance_reports',
    'equipment',
    'facilities',
    'notifications',
    'permissions',
    'refresh_tokens',
    'role_permissions',
    'roles',
    'schema_migrations',
    'telemetry_logs',
    'users',
    'work_orders'
]);

function quoteIdentifier(identifier) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
        throw new Error(`Unsupported database identifier: ${identifier}`);
    }
    return `"${identifier}"`;
}

function openSqlite(databasePath) {
    return new Promise((resolve, reject) => {
        const source = new sqlite3.Database(databasePath, sqlite3.OPEN_READONLY, (err) => {
            if (err) reject(err);
            else resolve(source);
        });
    });
}

function sqliteAll(source, sql) {
    return new Promise((resolve, reject) => {
        source.all(sql, (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
        });
    });
}

function closeSqlite(source) {
    return new Promise((resolve, reject) => {
        source.close((err) => {
            if (err) reject(err);
            else resolve();
        });
    });
}

function checkSqliteIntegrity(source) {
    return new Promise((resolve, reject) => {
        source.get('PRAGMA integrity_check', (err, row) => {
            if (err) reject(err);
            else if (!row || row.integrity_check !== 'ok') {
                reject(new Error('SQLite integrity check failed.'));
            } else resolve();
        });
    });
}

async function loadSource(databasePath) {
    const source = await openSqlite(databasePath);

    try {
        await checkSqliteIntegrity(source);
        const tables = await sqliteAll(
            source,
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        );
        const snapshot = {};

        for (const { name } of tables) {
            if (!supportedTables.has(name)) {
                throw new Error(`Source contains an unsupported table: ${name}`);
            }

            const columns = await sqliteAll(source, `PRAGMA table_info(${quoteIdentifier(name)})`);
            const rows = await sqliteAll(source, `SELECT * FROM ${quoteIdentifier(name)}`);
            snapshot[name] = { columns: columns.map((column) => column.name), rows };
        }

        const missingTables = [...supportedTables].filter((name) => !snapshot[name]);
        if (missingTables.length > 0) {
            throw new Error(`Source is missing expected tables: ${missingTables.join(', ')}`);
        }

        const violations = await sqliteAll(source, 'PRAGMA foreign_key_check');
        if (violations.length > 0) {
            throw new Error(`Source contains ${violations.length} foreign-key violation(s).`);
        }

        return snapshot;
    } finally {
        await closeSqlite(source);
    }
}

function dependencyOrder(snapshot) {
    const ordered = [];
    const visiting = new Set();
    const visited = new Set();

    function visit(tableName) {
        if (visited.has(tableName)) return;
        if (visiting.has(tableName)) {
            throw new Error(`Foreign-key cycle detected at table ${tableName}.`);
        }

        visiting.add(tableName);
        const foreignKeys = snapshot[tableName].foreignKeys || [];
        for (const parent of foreignKeys) {
            if (snapshot[parent]) visit(parent);
        }
        visiting.delete(tableName);
        visited.add(tableName);
        ordered.push(tableName);
    }

    for (const tableName of Object.keys(snapshot)) visit(tableName);
    return ordered;
}

async function loadSourceWithDependencies(databasePath) {
    const snapshot = await loadSource(databasePath);
    const source = await openSqlite(databasePath);

    try {
        for (const tableName of Object.keys(snapshot)) {
            const foreignKeys = await sqliteAll(
                source,
                `PRAGMA foreign_key_list(${quoteIdentifier(tableName)})`
            );
            snapshot[tableName].foreignKeys = foreignKeys.map((key) => key.table);
        }
    } finally {
        await closeSqlite(source);
    }

    return snapshot;
}

function createSnapshot(databasePath) {
    const backupDirectory = path.resolve(__dirname, '../backups');
    fs.mkdirSync(backupDirectory, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(backupDirectory, `predictive_maint_pre_postgres_${timestamp}.db`);

    return new Promise((resolve, reject) => {
        const source = new sqlite3.Database(databasePath, sqlite3.OPEN_READONLY, (openError) => {
            if (openError) {
                reject(openError);
                return;
            }

            let backup;

            const finish = (error, finishBackup = true) => {
                const closeSource = () => source.close((closeError) => {
                    let finalError = error || closeError;
                    if (finalError && fs.existsSync(backupPath)) {
                        try {
                            fs.unlinkSync(backupPath);
                        } catch (cleanupError) {
                            finalError = new Error(
                                `${safeErrorMessage(finalError)}; could not remove incomplete snapshot: ${cleanupError.message}`
                            );
                        }
                    }

                    if (finalError) reject(finalError);
                    else resolve(backupPath);
                });

                if (backup && finishBackup) backup.finish(closeSource);
                else closeSource();
            };

            backup = source.backup(backupPath, (initializeError) => {
                if (initializeError) {
                    finish(initializeError, false);
                    return;
                }

                const step = () => {
                    backup.step(-1, (stepError, completed) => {
                        if (stepError) {
                            finish(stepError);
                        } else if (completed) {
                            finish();
                        } else {
                            step();
                        }
                    });
                };
                step();
            });
        });
    });
}

async function assertDestinationSafe(snapshot) {
    const result = await db.query(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
    `);
    const existing = new Set(result.rows.map((row) => row.table_name));
    const existingSourceTables = Object.keys(snapshot).filter((name) => existing.has(name));

    if (existingSourceTables.length > 0 && existingSourceTables.length !== Object.keys(snapshot).length) {
        throw new Error('Destination has a partial application schema; no migration data was written.');
    }

    for (const tableName of existingSourceTables) {
        if (tableName === 'schema_migrations') continue;
        const countResult = await db.query(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(tableName)}`);
        if (Number(countResult.rows[0].count) > 0) {
            throw new Error(
                `Destination table ${tableName} already contains records; refusing to merge or overwrite data.`
            );
        }
    }
}

async function verifySchema(snapshot) {
    for (const [tableName, source] of Object.entries(snapshot)) {
        const result = await db.query(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = $1
             ORDER BY ordinal_position`,
            [tableName]
        );
        const targetColumns = result.rows.map((row) => row.column_name);

        if (JSON.stringify(source.columns) !== JSON.stringify(targetColumns)) {
            throw new Error(`Column mismatch after migrations for table ${tableName}.`);
        }
    }

    const targetMigrations = await db.query('SELECT migration_name FROM schema_migrations ORDER BY migration_name');
    const sourceMigrations = snapshot.schema_migrations.rows
        .map((row) => row.migration_name)
        .sort();
    const targetMigrationNames = targetMigrations.rows.map((row) => row.migration_name);

    if (JSON.stringify(sourceMigrations) !== JSON.stringify(targetMigrationNames)) {
        throw new Error('Source and destination schema migration histories do not match.');
    }
}

function normalizeValue(value) {
    if (value instanceof Date) {
        const pad = (part) => String(part).padStart(2, '0');
        const milliseconds = value.getMilliseconds();
        const fraction = milliseconds ? `.${String(milliseconds).padStart(3, '0').replace(/0+$/, '')}` : '';
        return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ` +
            `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}${fraction}`;
    }
    if (typeof value === 'string') {
        const timestamp = value.match(
            /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})?$/i
        );
        if (timestamp) {
            const fraction = (timestamp[3] || '').padEnd(3, '0').slice(0, 3).replace(/0+$/, '');
            return `${timestamp[1]} ${timestamp[2]}${fraction ? `.${fraction}` : ''}`;
        }
    }
    return value;
}

function rowsDigest(rows, columns) {
    const normalizedRows = rows
        .map((row) => JSON.stringify(columns.map((column) => normalizeValue(row[column]))))
        .sort();
    return crypto.createHash('sha256').update(JSON.stringify(normalizedRows)).digest('hex');
}

async function copyRows(client, tableName, source) {
    if (tableName === 'schema_migrations' || source.rows.length === 0) return;

    const columns = source.columns;
    const columnSql = columns.map(quoteIdentifier).join(', ');
    const valueSql = `(${columns.map((_, index) => `$${index + 1}`).join(', ')})`;

    for (const row of source.rows) {
        const values = columns.map((column) => row[column]);
        await client.query(
            `INSERT INTO ${quoteIdentifier(tableName)} (${columnSql}) VALUES ${valueSql}`,
            values
        );
    }
}

async function verifyData(snapshot) {
    const result = [];

    for (const [tableName, source] of Object.entries(snapshot)) {
        const targetRows = await db.query(`SELECT * FROM ${quoteIdentifier(tableName)}`);

        if (source.rows.length !== targetRows.rows.length) {
            throw new Error(`Record count mismatch for table ${tableName}.`);
        }

        if (tableName !== 'schema_migrations' &&
            rowsDigest(source.rows, source.columns) !== rowsDigest(targetRows.rows, source.columns)) {
            throw new Error(`Record contents mismatch for table ${tableName}.`);
        }

        result.push({ tableName, count: source.rows.length });
    }

    return result;
}

function safeErrorMessage(error) {
    const message = error && error.message ? error.message : String(error);
    return process.env.DATABASE_URL ? message.split(process.env.DATABASE_URL).join('[DATABASE_URL]') : message;
}

async function main() {
    if (!process.env.DATABASE_URL) {
        throw new Error('DATABASE_URL must be configured in backend/.env.');
    }
    if (dbType !== 'postgres' && dbType !== 'postgresql') {
        throw new Error('Set DB_TYPE=postgres in backend/.env before running this migration.');
    }

    const databasePath = path.resolve(__dirname, '..', process.env.DB_FILE || 'predictive_maint.db');
    if (!fs.existsSync(databasePath)) {
        throw new Error(`SQLite source database was not found at ${databasePath}.`);
    }

    const backupPath = await createSnapshot(databasePath);
    console.log(`Created local SQLite snapshot: ${backupPath}`);

    const snapshot = await loadSourceWithDependencies(backupPath);
    const sourceTotal = Object.entries(snapshot)
        .filter(([tableName]) => tableName !== 'schema_migrations')
        .reduce((total, [, table]) => total + table.rows.length, 0);

    console.log(`Validated ${Object.keys(snapshot).length} source tables and ${sourceTotal} data records.`);
    const connection = await db.query('SELECT 1 AS connected');
    if (Number(connection.rows[0].connected) !== 1) {
        throw new Error('PostgreSQL connection test returned an unexpected result.');
    }
    console.log('PostgreSQL connection test passed.');

    const verifyOnly = process.argv.includes('--verify-only');
    if (!verifyOnly) {
        await assertDestinationSafe(snapshot);
        await runMigrations();
    }
    await verifySchema(snapshot);

    if (!verifyOnly) {
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            for (const tableName of dependencyOrder(snapshot)) {
                await copyRows(client, tableName, snapshot[tableName]);
            }
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    const verifiedTables = await verifyData(snapshot);
    console.log(`${verifyOnly ? 'Verification' : 'Migration verification'} passed. Source and destination table counts:`);
    for (const table of verifiedTables) {
        console.log(`  ${table.tableName}: ${table.count}`);
    }
    console.log(verifyOnly
        ? `Verified ${sourceTotal} data records.`
        : `Successfully migrated and verified ${sourceTotal} data records.`);
}

main()
    .catch((error) => {
        console.error(`PostgreSQL migration failed: ${safeErrorMessage(error)}`);
        process.exitCode = 1;
    })
    .finally(async () => {
        await db.end();
    });
