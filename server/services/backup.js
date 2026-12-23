/**
 * Copies of the whole database, kept outside Railway.
 *
 * Railway's own backups need a bigger plan, and they live in the same project
 * as the database, so they are lost along with it. This makes a copy every
 * six hours and keeps it with another company.
 *
 *   - Every table is read inside one snapshot, so an order and its customer
 *     are always from the same moment. New tables are picked up on their own.
 *   - Postgres writes each row out as text and reads it back in, so nothing
 *     (money, dates to the microsecond) passes through a JavaScript number.
 *   - It is encrypted here, before it leaves. The storage company holds
 *     customers' names and addresses that it cannot read. Without
 *     BACKUP_ENCRYPTION_KEY neither can we: keep it somewhere besides Railway.
 *   - Each copy is downloaded again, opened and counted before it is called
 *     good. A backup nobody has read is a guess.
 *
 * Old copies are removed by a rule on the storage, not by this code.
 * To get one back: scripts/restore-backup.mjs.
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { pool, get, run } from '../db/pg.js';
import { s3 } from './s3.js';
import { notifySlackError } from './slack.js';

const gunzip = promisify(zlib.gunzip);

const EVERY_MS = 6 * 60 * 60 * 1000;
const CHECK_MS = 30 * 60 * 1000;
const LATE_MS = 26 * 60 * 60 * 1000;
const PREFIX = 'db/';
const LOCK = 7_260_412; // any number, as long as nothing else uses it
const SETTINGS = ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET', 'BACKUP_ENCRYPTION_KEY'];

const setting = (name) => (process.env[name] || '').trim();
export const backupsWanted = () => SETTINGS.some(setting);

/** The settings, checked. Throws with the name of what is missing, never its value. */
function settings() {
    const missing = SETTINGS.filter((n) => !setting(n));
    if (missing.length) throw new Error(`Backups are not set up: ${missing.join(', ')} missing`);
    return {
        key: encryptionKey(),
        store: s3({
            endpoint: setting('BACKUP_S3_ENDPOINT'),
            bucket: setting('BACKUP_S3_BUCKET'),
            keyId: setting('BACKUP_S3_KEY_ID'),
            secret: setting('BACKUP_S3_SECRET'),
            region: setting('BACKUP_S3_REGION'),
        }),
    };
}

export const backupStore = () => settings().store;

export function encryptionKey() {
    const key = Buffer.from(setting('BACKUP_ENCRYPTION_KEY'), 'base64');
    if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must be 32 bytes in base64 (openssl rand -base64 32)');
    return key;
}

/* ── The file: a readable label, then everything else encrypted ── */

const MAGIC = 'MORBEI-BACKUP-1';
// Says which key a file needs without giving anything away about the key.
const keyName = (key) => crypto.createHash('sha256').update('name').update(key).digest('hex').slice(0, 12);

export function seal(packed, key) {
    const label = Buffer.from(`${MAGIC} ${keyName(key)}\n`);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(label);
    const body = Buffer.concat([cipher.update(packed), cipher.final()]);
    return Buffer.concat([label, iv, cipher.getAuthTag(), body]);
}

export function unseal(file, key) {
    const end = file.indexOf(10) + 1;
    const [magic, name] = file.subarray(0, end).toString().trim().split(' ');
    if (magic !== MAGIC) throw new Error('This is not a MORBEI backup file');
    if (name !== keyName(key)) throw new Error('This backup was made with a different BACKUP_ENCRYPTION_KEY');
    const open = crypto.createDecipheriv('aes-256-gcm', key, file.subarray(end, end + 12));
    open.setAAD(file.subarray(0, end));
    open.setAuthTag(file.subarray(end + 12, end + 28));
    try {
        return Buffer.concat([open.update(file.subarray(end + 28)), open.final()]);
    } catch {
        throw new Error('This backup file is damaged');
    }
}

/* ── Reading the database ── */

const ident = (name) => `"${name.replace(/"/g, '""')}"`;

/**
 * Lines of text, compressed. A line starting with # describes what follows;
 * any other is one row. Rows never contain a line break: jsonb escapes them.
 */
async function dump(client) {
    const zip = zlib.createGzip();
    const parts = [];
    zip.on('data', (d) => parts.push(d));
    const done = new Promise((ok, no) => { zip.on('end', ok); zip.on('error', no); });
    const write = async (line) => { if (!zip.write(`${line}\n`)) await new Promise((r) => zip.once('drain', r)); };

    const counts = {};
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
        const { rows: tables } = await client.query(`
            SELECT c.relname AS name, a.columns, a.made
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              CROSS JOIN LATERAL (
                SELECT json_agg(a.attname ORDER BY a.attnum) AS columns,
                       json_object_agg(a.attname, format_type(a.atttypid, a.atttypmod)
                           || CASE WHEN a.attidentity <> '' THEN ' GENERATED ALWAYS AS IDENTITY' ELSE '' END
                           || COALESCE(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '')
                           || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END) AS made
                  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '') a
             WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`);
        await write(`#backup ${JSON.stringify({ madeAt: new Date().toISOString(), code: process.env.RAILWAY_GIT_COMMIT_SHA || null })}`);
        for (const { name, columns, made } of tables) {
            // How each column was made, for the ones the code has since forgotten.
            await write(`#table ${JSON.stringify({ name, columns, made })}`);
            counts[name] = 0;
            await client.query(`DECLARE rows NO SCROLL CURSOR FOR SELECT to_jsonb(t)::text AS line FROM public.${ident(name)} t`);
            for (;;) {
                const { rows } = await client.query('FETCH 1000 FROM rows');
                for (const r of rows) await write(r.line);
                counts[name] += rows.length;
                if (rows.length < 1000) break;
            }
            await client.query('CLOSE rows');
        }
        await write(`#end ${JSON.stringify(counts)}`);
    } finally {
        await client.query('ROLLBACK').catch(() => {}); // it only read
    }
    zip.end();
    await done;
    return { packed: Buffer.concat(parts), counts };
}

/** Open a file and hand back its tables, refusing one that is cut short or does not add up. */
export async function openBackup(file, key) {
    const text = (await gunzip(unseal(file, key))).toString('utf8');
    const tables = [];
    let about = null, promised = null;
    for (const line of text.split('\n')) {
        if (!line) continue;
        if (line.startsWith('#backup ')) about = JSON.parse(line.slice(8));
        else if (line.startsWith('#table ')) tables.push({ ...JSON.parse(line.slice(7)), rows: [] });
        else if (line.startsWith('#end ')) promised = JSON.parse(line.slice(5));
        else tables.at(-1).rows.push(line);
    }
    if (!about || !promised) throw new Error('This backup is incomplete');
    if (tables.length !== Object.keys(promised).length) throw new Error('This backup is missing a table');
    for (const t of tables) {
        if (t.rows.length !== promised[t.name]) throw new Error(`This backup has ${t.rows.length} rows of ${t.name}, and should have ${promised[t.name]}`);
    }
    return { about, tables };
}

/* ── Making one ── */

/** Make a copy now. Returns null if another server is already making one, or it is not due. */
export async function makeBackup({ onlyIfDue = false } = {}) {
    const { key, store } = settings();
    const client = await pool.connect();
    let broken;
    try {
        // Two servers overlap for a moment during every deploy.
        const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS mine', [LOCK]);
        if (!lock.mine) return null;
        try {
            if (onlyIfDue && !(await isDue())) return null;
            const startedAt = new Date();
            try {
                const { packed, counts } = await dump(client);
                const file = seal(packed, key);
                const name = `${PREFIX}${startedAt.toISOString().slice(0, 19).replace(/:/g, '-')}Z.bak`;
                await store.put(name, file);

                const back = await openBackup(await store.get(name), key);
                for (const t of back.tables) {
                    if (t.rows.length !== counts[t.name]) throw new Error(`Read back ${t.rows.length} rows of ${t.name}, wrote ${counts[t.name]}`);
                }

                const rows = Object.values(counts).reduce((a, b) => a + b, 0);
                await run(
                    'INSERT INTO backup_runs (started_at, ok, file, bytes, row_count) VALUES ($1, TRUE, $2, $3, $4)',
                    [startedAt, name, file.length, rows]
                );
                console.log(`Backup ${name}: ${rows} rows in ${back.tables.length} tables, ${Math.ceil(file.length / 1024)} KB, read back and checked`);
                return { name, bytes: file.length, rows, counts };
            } catch (err) {
                await run('INSERT INTO backup_runs (started_at, ok, error) VALUES ($1, FALSE, $2)', [startedAt, err.message]).catch(() => {});
                throw err;
            }
        } finally {
            await client.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
        }
    } catch (err) {
        broken = err;
        throw err;
    } finally {
        // After a failure the connection may be mid-statement; closing it
        // also gives up the lock.
        client.release(broken);
    }
}

const lastGood = () => get('SELECT started_at FROM backup_runs WHERE ok ORDER BY started_at DESC LIMIT 1');

async function isDue() {
    const last = await lastGood();
    return !last || Date.now() - new Date(last.started_at).getTime() >= EVERY_MS;
}

/** One word for the health page: off, waiting, ok or late. */
export async function backupStatus() {
    if (!backupsWanted()) return 'off';
    const last = await lastGood();
    if (!last) return 'waiting';
    return Date.now() - new Date(last.started_at).getTime() < LATE_MS ? 'ok' : 'late';
}

let toldAt = 0;

export function startBackups() {
    if (!backupsWanted()) {
        console.warn('Backups are off: the database has no copy anywhere else. Set the BACKUP_ variables.');
        return;
    }
    const check = async () => {
        try {
            await makeBackup({ onlyIfDue: true });
            toldAt = 0;
        } catch (err) {
            console.error('Backup failed:', err.message);
            // It tries again every half hour; the team is told once a day.
            if (Date.now() - toldAt > 24 * 60 * 60 * 1000) {
                toldAt = Date.now();
                notifySlackError('Database backup failed', err).catch(() => {});
            }
        }
    };
    setTimeout(check, 60_000).unref();
    setInterval(check, CHECK_MS).unref();
}
