'use strict';
// دمج حسابين لنفس الموظف: كل الشغل اللي على الحساب التاني (المستندات، السجل، الرسايل، الملاحظات،
// الوارد، تواريخ الانتهاء، الممولين المسؤول عنهم، أيام النشاط) بيتنقل للحساب الأساسي.
// الحساب التاني بيتقفل ومش بيتمسح، وكل عملية دمج بتتسجل بصورة كاملة من البيانات قبلها،
// علشان "تراجع عن الدمج" يرجّع كل حاجة زي ما كانت.

// Plain links to a staff user: each moved row is recorded by its key, so undo moves back only those rows.
const SIMPLE = [
  { table: 'files', col: 'sender_id', key: 'id' },
  { table: 'audit_logs', col: 'actor_id', key: 'id' },
  { table: 'chat_messages', col: 'sender_id', key: 'id' },
  { table: 'file_notes', col: 'author_id', key: 'id' },
  { table: 'incoming_register', col: 'created_by', key: 'id' },
  { table: 'client_expiries', col: 'created_by', key: 'id' },
  { table: 'client_doc_exempt', col: 'created_by', key: "client_id::text||'|'||doc_key" },
  { table: 'report_shares', col: 'created_by', key: 'token' },
  { table: 'doc_requests', col: 'created_by', key: 'id' },
  { table: 'doc_request_log', col: 'sent_by', key: 'id' },
  { table: 'portal_settings', col: 'updated_by', key: 'key' },
  { table: 'users', col: 'accountant_id', key: 'id' },
  { table: 'admin_permissions', col: 'granted_by', key: 'id' },
  { table: 'admin_client_access', col: 'granted_by', key: 'id' },
  { table: 'client_folder_access', col: 'granted_by', key: 'id' },
];

// What the preview counts, with the label the screen shows.
const COUNTS = [
  ['uploads', `SELECT COUNT(*)::int AS n FROM files WHERE sender_id=$1`],
  ['actions', `SELECT COUNT(*)::int AS n FROM audit_logs WHERE actor_id=$1`],
  ['messages', `SELECT COUNT(*)::int AS n FROM chat_messages WHERE sender_id=$1`],
  ['notes', `SELECT COUNT(*)::int AS n FROM file_notes WHERE author_id=$1`],
  ['incoming', `SELECT COUNT(*)::int AS n FROM incoming_register WHERE created_by=$1`],
  ['expiries', `SELECT ((SELECT COUNT(*) FROM client_expiries WHERE created_by=$1)+(SELECT COUNT(*) FROM client_doc_exempt WHERE created_by=$1))::int AS n`],
  ['clients_in_charge', `SELECT COUNT(*)::int AS n FROM users WHERE accountant_id=$1`],
  ['active_days', `SELECT COUNT(*)::int AS n FROM staff_activity WHERE user_id=$1`],
  ['permissions', `SELECT COUNT(*)::int AS n FROM admin_permissions WHERE admin_id=$1`],
  ['client_access', `SELECT COUNT(*)::int AS n FROM admin_client_access WHERE admin_id=$1`],
];

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS staff_merges (
    id SERIAL PRIMARY KEY,
    keep_id INTEGER NOT NULL,
    from_id INTEGER NOT NULL,
    options JSONB NOT NULL DEFAULT '{}'::jsonb,
    snapshot JSONB NOT NULL,
    moved JSONB NOT NULL,
    merged_by INTEGER,
    merged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    undone_by INTEGER,
    undone_at TIMESTAMPTZ
  );`;

async function staffPair(q, keepId, fromId, lock) {
  const { rows } = await q(`SELECT * FROM users WHERE id=ANY($1::int[]) AND role='admin'${lock ? ' FOR UPDATE' : ''}`, [[keepId, fromId]]);
  const keep = rows.find((u) => u.id === keepId), from = rows.find((u) => u.id === fromId);
  if (!keep || !from) return { error: 'not_found' };
  if (keepId === fromId) return { error: 'same_account' };
  if (keep.is_owner || from.is_owner) return { error: 'owner_locked' };
  return { keep, from };
}

async function counts(db, id) {
  const out = {};
  for (const [k, sql] of COUNTS) out[k] = (await db.get(sql, [id])).n;
  return out;
}

const pub = (u) => ({ id: u.id, name: u.name, name_ar: u.name_ar, email: u.email, phone: u.phone, active: !!u.active, must_change: !!u.must_change, created_at: u.created_at });

/** What a merge would move, with each account's permissions. */
async function preview(db, keepId, fromId) {
  const p = await staffPair((t, v) => db.run(t, v), keepId, fromId);
  if (p.error) return p;
  const perms = async (id) => (await db.all(`SELECT permission_key FROM admin_permissions WHERE admin_id=$1 ORDER BY permission_key`, [id])).map((r) => r.permission_key);
  const side = async (u) => ({ ...pub(u), counts: await counts(db, u.id), permissions: await perms(u.id) });
  return { keep: await side(p.keep), from: await side(p.from) };
}

// Union of two grants for the same thing: earliest start, latest end (no end wins).
const widest = `starts_at=LEAST(t.starts_at, EXCLUDED.starts_at),
  expires_at=CASE WHEN t.expires_at IS NULL OR EXCLUDED.expires_at IS NULL THEN NULL ELSE GREATEST(t.expires_at, EXCLUDED.expires_at) END`;

/**
 * Merge `fromId` into `keepId` in one transaction.
 * opts: name (required), password_from 'keep'|'from', perms_from 'keep'|'from'|'both'.
 */
async function merge(db, keepId, fromId, opts, actorId) {
  return db.transaction(async (tx) => {
    const q = (t, v) => tx.query(t, v);
    await q(`LOCK TABLE staff_merges IN EXCLUSIVE MODE`);
    const p = await staffPair(q, keepId, fromId, true);
    if (p.error) return p;
    const busy = await q(`SELECT 1 FROM staff_merges WHERE undone_at IS NULL AND (from_id=ANY($1::int[]) OR keep_id=$2)`, [[keepId, fromId], fromId]);
    if (busy.rows.length) return { error: 'already_merged' };

    const ids = [keepId, fromId];
    const all = async (sql) => (await q(sql, [ids])).rows;
    const snapshot = {
      users: [p.keep, p.from],
      admin_permissions: await all(`SELECT * FROM admin_permissions WHERE admin_id=ANY($1::int[])`),
      admin_client_access: await all(`SELECT * FROM admin_client_access WHERE admin_id=ANY($1::int[])`),
      staff_activity: await all(`SELECT user_id, to_char(day,'YYYY-MM-DD') AS day, first_seen, last_seen FROM staff_activity WHERE user_id=ANY($1::int[])`),
      file_note_reads: await all(`SELECT * FROM file_note_reads WHERE admin_id=ANY($1::int[])`),
    };

    const moved = {};
    for (const s of SIMPLE) {
      const r = await q(`UPDATE ${s.table} SET ${s.col}=$1 WHERE ${s.col}=$2 RETURNING ${s.key} AS k`, [keepId, fromId]);
      if (r.rows.length) moved[`${s.table}.${s.col}`] = r.rows.map((x) => x.k);
    }

    // Days active on both accounts become one day: first sign of life to the last.
    await q(`INSERT INTO staff_activity(user_id, day, first_seen, last_seen) SELECT $1, day, first_seen, last_seen FROM staff_activity WHERE user_id=$2
      ON CONFLICT (user_id, day) DO UPDATE SET first_seen=LEAST(staff_activity.first_seen, EXCLUDED.first_seen), last_seen=GREATEST(staff_activity.last_seen, EXCLUDED.last_seen)`, [keepId, fromId]);
    await q(`DELETE FROM staff_activity WHERE user_id=$1`, [fromId]);
    await q(`INSERT INTO file_note_reads(note_id, admin_id, read_at) SELECT note_id, $1, read_at FROM file_note_reads WHERE admin_id=$2 ON CONFLICT DO NOTHING`, [keepId, fromId]);
    await q(`DELETE FROM file_note_reads WHERE admin_id=$1`, [fromId]);

    // Permissions and the clients each account may see.
    const permsFrom = ['keep', 'from', 'both'].includes(opts.perms_from) ? opts.perms_from : 'keep';
    if (permsFrom === 'from') {
      await q(`DELETE FROM admin_permissions WHERE admin_id=$1`, [keepId]);
      await q(`DELETE FROM admin_client_access WHERE admin_id=$1`, [keepId]);
    }
    if (permsFrom !== 'keep') {
      await q(`INSERT INTO admin_permissions AS t (admin_id, permission_key, granted_by, starts_at, expires_at, created_at)
        SELECT $1, permission_key, granted_by, starts_at, expires_at, created_at FROM admin_permissions WHERE admin_id=$2
        ON CONFLICT (admin_id, permission_key) DO UPDATE SET ${widest}`, [keepId, fromId]);
      await q(`INSERT INTO admin_client_access AS t (admin_id, client_id, granted_by, starts_at, expires_at, created_at)
        SELECT $1, client_id, granted_by, starts_at, expires_at, created_at FROM admin_client_access WHERE admin_id=$2
        ON CONFLICT (admin_id, client_id) DO UPDATE SET ${widest}`, [keepId, fromId]);
    }
    await q(`DELETE FROM admin_permissions WHERE admin_id=$1`, [fromId]);
    await q(`DELETE FROM admin_client_access WHERE admin_id=$1`, [fromId]);

    // The kept account: chosen name and password. Email and phone are the kept account's, unless
    // login_from='from' (e.g. the other account's email is the one the employee uses).
    const name = opts.name;
    const arabic = /[\u0600-\u06FF]/.test(name);
    const pw = opts.password_from === 'from' ? p.from : p.keep;
    const loginFrom = opts.login_from === 'from' ? 'from' : 'keep';
    const closed = `${p.from.name} (مدموج في ${name})`, closedAr = p.from.name_ar ? `${p.from.name_ar} (مدموج في ${name})` : '';
    // The other account is closed, not deleted. It keeps its own email and phone, unless they move to the kept account.
    if (loginFrom === 'from') {
      await q(`UPDATE users SET active=0, name=$1, name_ar=$2, email=$3, phone=$4 WHERE id=$5`,
        [closed, closedAr, `merged-${fromId}@merged.invalid`, `merged-${fromId}`, fromId]);
    } else {
      await q(`UPDATE users SET active=0, name=$1, name_ar=$2 WHERE id=$3`, [closed, closedAr, fromId]);
    }
    const login = loginFrom === 'from' ? p.from : p.keep;
    await q(`UPDATE users SET name=$1, name_ar=$2, password_hash=$3, must_change=$4, active=1, email=$5, phone=$6 WHERE id=$7`,
      [name, arabic ? name : p.keep.name_ar, pw.password_hash, pw.must_change, login.email, login.phone, keepId]);

    const r = await q(`INSERT INTO staff_merges(keep_id, from_id, options, snapshot, moved, merged_by) VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6) RETURNING id`,
      [keepId, fromId, JSON.stringify({ name, password_from: opts.password_from === 'from' ? 'from' : 'keep', perms_from: permsFrom, login_from: loginFrom }), JSON.stringify(snapshot), JSON.stringify(moved), actorId]);
    const total = Object.values(moved).reduce((n, a) => n + a.length, 0);
    return { ok: true, merge_id: r.rows[0].id, moved_rows: total };
  });
}

/** Put both accounts back exactly as they were before merge `mergeId`. */
async function undo(db, mergeId, actorId) {
  return db.transaction(async (tx) => {
    const q = (t, v) => tx.query(t, v);
    await q(`LOCK TABLE staff_merges IN EXCLUSIVE MODE`);
    const m = (await q(`SELECT * FROM staff_merges WHERE id=$1`, [mergeId])).rows[0];
    if (!m) return { error: 'not_found' };
    if (m.undone_at) return { error: 'already_undone' };
    const later = await q(`SELECT 1 FROM staff_merges WHERE id>$1 AND undone_at IS NULL AND (keep_id=ANY($2::int[]) OR from_id=ANY($2::int[]))`, [m.id, [m.keep_id, m.from_id]]);
    if (later.rows.length) return { error: 'undo_later_first' };
    const keepId = m.keep_id, fromId = m.from_id, snap = m.snapshot, moved = m.moved || {};
    await q(`SELECT id FROM users WHERE id=ANY($1::int[]) FOR UPDATE`, [[keepId, fromId]]);

    for (const s of SIMPLE) {
      const keys = moved[`${s.table}.${s.col}`];
      if (keys && keys.length) await q(`UPDATE ${s.table} SET ${s.col}=$1 WHERE ${s.col}=$2 AND (${s.key})::text=ANY($3::text[])`, [fromId, keepId, keys.map(String)]);
    }

    // Activity: days the snapshot knew go back to their old values; days after the merge stay.
    const days = [...new Set(snap.staff_activity.map((r) => String(r.day).slice(0, 10)))];
    if (days.length) await q(`DELETE FROM staff_activity WHERE user_id=ANY($1::int[]) AND day=ANY($2::date[])`, [[keepId, fromId], days]);
    for (const r of snap.staff_activity) await q(`INSERT INTO staff_activity(user_id, day, first_seen, last_seen) VALUES($1,$2::date,$3,$4) ON CONFLICT (user_id, day) DO UPDATE SET first_seen=EXCLUDED.first_seen, last_seen=EXCLUDED.last_seen`, [r.user_id, String(r.day).slice(0, 10), r.first_seen, r.last_seen]);

    const keepReads = new Set(snap.file_note_reads.filter((r) => r.admin_id === keepId).map((r) => String(r.note_id)));
    const fromReads = snap.file_note_reads.filter((r) => r.admin_id === fromId);
    const added = fromReads.map((r) => String(r.note_id)).filter((n) => !keepReads.has(n));
    if (added.length) await q(`DELETE FROM file_note_reads WHERE admin_id=$1 AND note_id::text=ANY($2::text[])`, [keepId, added]);
    for (const r of fromReads) await q(`INSERT INTO file_note_reads(note_id, admin_id, read_at) SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM file_notes WHERE id=$1) ON CONFLICT DO NOTHING`, [r.note_id, r.admin_id, r.read_at]);

    // Permissions and client access: both accounts back to the snapshot.
    await q(`DELETE FROM admin_permissions WHERE admin_id=ANY($1::int[])`, [[keepId, fromId]]);
    for (const r of snap.admin_permissions) await q(`INSERT INTO admin_permissions(admin_id, permission_key, granted_by, starts_at, expires_at, created_at)
      SELECT $1,$2,(SELECT id FROM users WHERE id=$3),$4,$5,$6`, [r.admin_id, r.permission_key, r.granted_by, r.starts_at, r.expires_at, r.created_at]);
    await q(`DELETE FROM admin_client_access WHERE admin_id=ANY($1::int[])`, [[keepId, fromId]]);
    for (const r of snap.admin_client_access) await q(`INSERT INTO admin_client_access(admin_id, client_id, granted_by, starts_at, expires_at, created_at)
      SELECT $1,$2,(SELECT id FROM users WHERE id=$3),$4,$5,$6 WHERE EXISTS (SELECT 1 FROM users WHERE id=$2)`, [r.admin_id, r.client_id, r.granted_by, r.starts_at, r.expires_at, r.created_at]);

    // Kept account first: it gives back the other account's email and phone, if it had taken them.
    for (const u of snap.users) {
      await q(`UPDATE users SET name=$1, name_ar=$2, password_hash=$3, must_change=$4, active=$5, email=$6, phone=$7 WHERE id=$8`,
        [u.name, u.name_ar, u.password_hash, u.must_change, u.active, u.email, u.phone, u.id]);
    }
    await q(`UPDATE staff_merges SET undone_at=NOW(), undone_by=$1 WHERE id=$2`, [actorId, m.id]);
    return { ok: true };
  });
}

async function list(db) {
  return db.all(`SELECT m.id, m.keep_id, m.from_id, m.options, m.merged_at, m.undone_at,
      (SELECT jsonb_object_agg(k, jsonb_array_length(v)) FROM jsonb_each(m.moved) AS e(k, v)) AS moved,
      COALESCE(k.name_ar, k.name) AS keep_name, k.email AS keep_email, f.email AS from_email,
      m.snapshot->'users'->1->>'name' AS from_old_name
    FROM staff_merges m LEFT JOIN users k ON k.id=m.keep_id LEFT JOIN users f ON f.id=m.from_id
    ORDER BY m.id DESC LIMIT 50`);
}

module.exports = { SCHEMA, preview, merge, undo, list };
