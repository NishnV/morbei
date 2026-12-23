/**
 * Get the database back from a backup.
 *
 *   node server/scripts/restore-backup.mjs list
 *   node server/scripts/restore-backup.mjs restore latest
 *   node server/scripts/restore-backup.mjs restore db/2026-12-24T03-00-00Z.bak
 *   node server/scripts/restore-backup.mjs restore ./file-downloaded-by-hand.bak
 *
 * It needs the BACKUP_ variables (a file on this computer needs only
 * BACKUP_ENCRYPTION_KEY), and RESTORE_DATABASE_URL: a NEW, EMPTY database.
 * It never writes to DATABASE_URL and refuses a database that already holds
 * any data, so running it by mistake cannot hurt the shop. Once the new
 * database looks right, point the server's DATABASE_URL at it.
 *
 * It is all or nothing: if any row does not fit, nothing is kept.
 */
import fs from 'node:fs';

const [command, which = 'latest'] = process.argv.slice(2);
const target = process.env.RESTORE_DATABASE_URL;
const stop = (why) => { console.error(why); process.exit(1); };

if (!['list', 'restore'].includes(command)) stop('Use: restore-backup.mjs list | restore latest | restore <file>');
if (command === 'restore' && !target) stop('Set RESTORE_DATABASE_URL to a new, empty database.');

// The database module connects to DATABASE_URL, so from here on that means
// the empty one. Set before it is loaded.
process.env.DATABASE_URL = target || '';
const { openBackup, encryptionKey, backupStore } = await import('../services/backup.js');

if (command === 'list') {
    const files = await backupStore().list('db/');
    for (const f of files) console.log(`${f.key}  ${Math.ceil(f.size / 1024)} KB`);
    console.log(`${files.length} backup${files.length === 1 ? '' : 's'}`);
    process.exit(0);
}

const { pool, initDB, withTransaction } = await import('../db/pg.js');
const ident = (name) => `"${name.replace(/"/g, '""')}"`;

try {
    const key = encryptionKey();
    let opened;
    if (which !== 'latest' && fs.existsSync(which)) {
        console.log(`Using ${which}`);
        opened = await openBackup(fs.readFileSync(which), key);
    } else {
        const store = backupStore();
        const names = which === 'latest' ? (await store.list('db/')).map((f) => f.key).reverse() : [which];
        if (!names.length) throw new Error('There are no backups to restore');
        // A copy that failed its check is still in the storage; "latest"
        // means the latest one that opens.
        for (const name of names) {
            console.log(`Downloading ${name}`);
            const file = await store.get(name);
            try {
                opened = await openBackup(file, key);
                break;
            } catch (err) {
                if (which !== 'latest' || !/damaged|incomplete|missing a table|should have/.test(err.message)) throw err;
                console.log(`  ${err.message}. Trying the one before it.`);
            }
        }
        if (!opened) throw new Error('None of the backups could be opened');
    }
    const { about, tables } = opened;
    console.log(`Made ${about.madeAt}${about.code ? `, by version ${about.code.slice(0, 7)}` : ''}`);

    // Tables with nothing in them are fine: that is what a restore that
    // stopped half way, or a server started once, leaves behind.
    const { rows: existing } = await pool.query("SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'");
    for (const { name } of existing) {
        if ((await pool.query(`SELECT 1 FROM ${ident(name)} LIMIT 1`)).rowCount) {
            throw new Error(`RESTORE_DATABASE_URL already has data in it (${name}). Use a new, empty database.`);
        }
    }

    await initDB();

    await withTransaction(async (db) => {
        await db.query('SET LOCAL statement_timeout = 0');
        const readColumns = async () => (await db.query("SELECT table_name AS t, column_name AS c, is_identity = 'YES' AS counted FROM information_schema.columns WHERE table_schema = 'public'")).rows;
        let columns = await readColumns();

        // The live database keeps tables and columns that the code has stopped
        // creating. They hold data all the same, so they are made again here.
        // The first backups did not say what kind each was; text holds anything.
        for (const t of tables) {
            const here = new Set(columns.filter((c) => c.t === t.name).map((c) => c.c));
            const make = (c) => `${ident(c)} ${t.made?.[c] || 'text'}`;
            const lost = t.columns.filter((c) => !here.has(c));
            if (!here.size) {
                await db.query(`CREATE TABLE ${ident(t.name)} (${t.columns.map(make).join(', ')})`);
                console.log(`  Not in this version of the code, kept anyway: ${t.name}`);
            } else if (lost.length) {
                await db.query(`ALTER TABLE ${ident(t.name)} ${lost.map((c) => `ADD COLUMN ${make(c)}`).join(', ')}`);
                console.log(`  Not in this version of the code, kept anyway: ${lost.map((c) => `${t.name}.${c}`).join(', ')}`);
            }
        }
        columns = await readColumns();
        const { rows: links } = await db.query("SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent FROM pg_constraint WHERE contype = 'f' AND conrelid <> confrelid");

        // Customers before their orders, orders before their returns.
        const left = new Map(tables.map((t) => [t.name, t]));
        while (left.size) {
            const ready = [...left.values()].filter((t) => !links.some((l) => l.child === t.name && left.has(l.parent)));
            if (!ready.length) throw new Error(`Tables point at each other: ${[...left.keys()].join(', ')}`);
            for (const t of ready) {
                left.delete(t.name);
                const names = t.columns.map(ident).join(', ');
                for (let i = 0; i < t.rows.length; i += 500) {
                    await db.query({
                        text: `INSERT INTO ${ident(t.name)} (${names}) OVERRIDING SYSTEM VALUE
                               SELECT ${names} FROM jsonb_populate_recordset(NULL::${ident(t.name)}, $1::jsonb)`,
                        values: [`[${t.rows.slice(i, i + 500).join(',')}]`],
                        query_timeout: 120_000,
                    });
                }
                const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM ${ident(t.name)}`);
                if (n !== t.rows.length) throw new Error(`${t.name} has ${n} rows, and should have ${t.rows.length}`);
                console.log(`  ${t.name}: ${n}`);
            }
        }

        // Without this the next order would be given number 1 again.
        for (const { t, c } of columns.filter((x) => x.counted)) {
            await db.query(`SELECT setval(pg_get_serial_sequence($1, $2), COALESCE(max(${ident(c)}), 0) + 1, false) FROM ${ident(t)}`, [ident(t), c]);
        }
    });
    console.log('Restored. Every table has the number of rows the backup promised.');
} catch (err) {
    console.error(`Not restored: ${err.message}`);
    process.exitCode = 1;
} finally {
    await pool.end();
}
