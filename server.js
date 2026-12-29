require('dotenv').config();
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');

const { db, initDb, nextRef, numberCompletions } = require('./lib/db');
const { uploadFile, createFolder, renameFolder, moveFile, copyFile, moveFolder, deleteFile, downloadFile, downloadFileBuffer } = require('./lib/drive');
const { PERMISSIONS, isOwner, hasPermission, hasClientAccess, can, getAdminProfile } = require('./lib/access');
const { getAuthUrl, getTokens } = require('./lib/google-oauth');
const StaffMerge = require('./lib/staff-merge');
const FolderCase = require('./public/js/folder-case');
const ReturnsRules = require('./public/js/returns-rules');
const TaxData = require('./lib/tax-data');
const U = require('./lib/util');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const CONFIG = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) : {};
const PORT = parseInt(process.env.PORT || CONFIG.server?.port || 3000, 10);

// Mime types safe to render inline in the browser for previewing. Deliberately
// excludes anything that can carry active content (svg, html, xml, ...) so a
// malicious upload can never execute in the app's own origin.
const PREVIEWABLE_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'application/pdf',
]);
const IS_PROD = process.env.NODE_ENV === 'production';
// Filled at start by loadSessionSecret(), before the server accepts requests.
const sessionKeys = [];

const MAX_FILE_MB = 25;
const MAX_FILES_PER_REQ = 12;
const ALLOW_EXT = new Set(['pdf', 'png', 'jpg', 'jpeg', 'xlsx', 'xls', 'docx', 'doc', 'csv', 'txt', 'zip']);

/* ----------------------------- admin bootstrap ---------------------------- */
async function bootstrapAdmin() {
  try {
    const row = await db.get("SELECT id FROM users WHERE role='admin' LIMIT 1");
    if (row) return;

    const a = CONFIG.admin || {};
    const email = String(a.email || 'owner@example.com').trim().toLowerCase();
    const phone = U.normalizePhone(a.phone || '01000000000');
    // Never the phone number: config.json is in the repository for anyone to read.
    const pw = String(a.password || U.tempPassword());

    await db.run(
      `INSERT INTO users (role, name, name_ar, email, phone, password_hash, must_change, active, is_owner)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 1, 1)`,
      ['admin', a.name || 'Consulting Office', a.name_ar || 'المكتب الاستشاري', email, phone, bcrypt.hashSync(pw, 10)]
    );
    console.log(`[boot] Admin account created → login: ${email} | password: ${pw}`);
  } catch (err) {
    console.error('[boot] Error bootstrapping admin account:', err.message);
  }
}

/* --------------------------------- upload middleware -------------------------------- */
// Buffered on disk, not in RAM: 12 x 25 MB in memory can exhaust a small instance.
const upload = multer({
  storage: multer.diskStorage({ destination: os.tmpdir() }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: MAX_FILES_PER_REQ },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(U.latinFix(file.originalname)).toLowerCase().slice(1);
    if (ALLOW_EXT.has(ext)) return cb(null, true);
    const err = new Error('bad_type');
    err.uploadFail = true;
    cb(err);
  },
});

function removeTempUploads(req) {
  const files = req.file ? [req.file] : (req.files || []);
  for (const f of files) if (f.path) fs.unlink(f.path, () => {});
}

// Upload time runs from the request's arrival (before the body is received) to the saved row.
// The browser sends prep_ms: how long the employee spent in the upload window before pressing upload.
async function recordTiming(req, ids) {
  ids = ids.filter(Boolean);
  if (!ids.length || !req.startedAt) return;
  const prep = Number(req.body && req.body.prep_ms);
  const share = (ms) => ms / 1000 / ids.length;
  try {
    await db.run(`UPDATE files SET upload_sec=$1, prep_sec=$2 WHERE id=ANY($3::int[])`,
      [share(Date.now() - req.startedAt), Number.isFinite(prep) && prep >= 0 ? share(Math.min(prep, 24 * 3600 * 1000)) : null, ids]);
  } catch (e) { console.error('[timing]', e.message); }
}

function withUpload(req, res, next) {
  req.startedAt = req.startedAt || Date.now();
  res.once('close', () => removeTempUploads(req));
  upload.array('files', MAX_FILES_PER_REQ)(req, res, (err) => {
    if (err) {
      if (err.message === 'bad_type') return res.status(400).json({ error: 'file_type_not_allowed' });
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'file_too_large', limit_mb: MAX_FILE_MB });
      if (err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'too_many_files', max: MAX_FILES_PER_REQ });
      return res.status(400).json({ error: 'upload_failed' });
    }
    next();
  });
}

function withUploadSingle(req, res, next) {
  req.startedAt = req.startedAt || Date.now();
  res.once('close', () => removeTempUploads(req));
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.message === 'bad_type') return res.status(400).json({ error: 'file_type_not_allowed' });
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'file_too_large', limit_mb: MAX_FILE_MB });
      return res.status(400).json({ error: 'upload_failed' });
    }
    next();
  });
}

// "x.pdf" becomes "x (2).pdf" when the folder already has one.
async function freeFileName(clientId, folderId, name) {
  const taken = new Set((await db.all(`SELECT name FROM files WHERE client_id=$1 AND inbox=0 AND folder_id IS NOT DISTINCT FROM $2`, [clientId, folderId || null])).map((r) => r.name));
  if (!taken.has(name)) return name;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let n = 2;
  while (taken.has(`${base} (${n})${ext}`)) n++;
  return `${base} (${n})${ext}`;
}

async function saveFiles({ client_id, sender_id, inbox, folder, note, files, driveParentId, folderId, onSaved }) {
  const rows = [];
  for (const f of files) {
    const wanted = U.sanitizeFilename(U.latinFix(f.originalname));
    const name = inbox ? wanted : await freeFileName(client_id, folderId, wanted);
    // Drive gets the same readable name; multer's original is mis-decoded for Arabic.
    const uploaded = await uploadFile({ ...f, originalname: name }, driveParentId);
    const result = await db.run(
      `INSERT INTO files (client_id, sender_id, inbox, name, stored, size, mime, folder, folder_id, note, is_read)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0) RETURNING id`,
      [client_id, sender_id, inbox ? 1 : 0, name, uploaded.stored, f.size || 0, f.mimetype || '', folder || '', folderId || null, note || '']
    );
    const newId = result.rows && result.rows[0] ? result.rows[0].id : result.lastID;
    if (onSaved) await onSaved(newId);
    rows.push({ id: newId, name, size: f.size, folder: folder || '', mime: f.mimetype || '' });
  }
  return rows;
}

const numberUpload = (fileId) => db.transaction((tx) => numberCompletions(tx, [fileId]));

async function deleteFileRow(id) {
  const f = await db.get(`SELECT * FROM files WHERE id=$1`, [id]);
  if (!f) return false;
  await db.run(`DELETE FROM files WHERE id=$1`, [id]);
  await deleteFile(f.stored);
  return true;
}

async function ensureFolderPath(clientId, parentId, folderPath) {
  let currentParentId = parentId || null;
  let driveParentId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  if (currentParentId) {
    const p = await db.get(`SELECT drive_id FROM folders WHERE id=$1 AND client_id=$2`, [currentParentId, clientId]);
    if (!p) throw Object.assign(new Error('invalid_parent'), { code: 'invalid_parent' });
    driveParentId = p.drive_id;
  }
  const parts = String(folderPath || '').split(/[\/]+/).map(x => U.sanitizeName(x, 120)).filter(Boolean);
  for (const name of parts) {
    let row = await db.get(`SELECT id,drive_id FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND name=$3 LIMIT 1`, [clientId, currentParentId, name]);
    if (!row) {
      const drive = await createFolder(name, driveParentId);
      try {
        const r = await db.run(`INSERT INTO folders(client_id,parent_id,name,sort_order,drive_id) VALUES($1,$2,$3,(SELECT COALESCE(MAX(sort_order),0)+1 FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2),$4) RETURNING id,drive_id`, [clientId, currentParentId, name, drive.id]);
        row = r.rows[0];
      } catch (e) {
        try { await deleteFile(drive.id); } catch (_) {}
        if (e.code !== '23505') throw e;
        row = await db.get(`SELECT id,drive_id FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND name=$3 LIMIT 1`, [clientId, currentParentId, name]);
      }
    }
    currentParentId = row.id;
    driveParentId = row.drive_id;
  }
  return { folderId: currentParentId, driveId: driveParentId };
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDosTime(date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = (date.getDate() & 31) | ((date.getMonth() + 1) << 5) | (date.getFullYear() - 1980 << 9);
  return { time, day };
}

// What this client may see: not inside an office-only folder and, when the office limited
// them to chosen folders, inside one of those. Files outside every folder are visible.
async function clientFolderFilter(clientId) {
  const folders = new Map((await db.all(`SELECT id, parent_id, staff_only FROM folders WHERE client_id=$1`, [clientId])).map((f) => [f.id, f]));
  const chosen = new Set((await db.all(`SELECT folder_id FROM client_folder_access WHERE client_id=$1`, [clientId])).map((r) => r.folder_id));
  return (folderId) => {
    if (!folderId) return true;
    let allowed = !chosen.size;
    const seen = new Set();
    for (let f = folders.get(folderId); f && !seen.has(f.id); f = folders.get(f.parent_id)) {
      if (f.staff_only) return false;
      if (chosen.has(f.id)) allowed = true;
      seen.add(f.id);
    }
    return allowed;
  };
}

async function getFolderZipEntries(folderId, clientId, canSee = () => true) {
  const folders=(await db.all(`WITH RECURSIVE tree AS (SELECT id,parent_id,name FROM folders WHERE id=$1 AND client_id=$2 UNION ALL SELECT f.id,f.parent_id,f.name FROM folders f JOIN tree t ON f.parent_id=t.id WHERE f.client_id=$2) SELECT id,parent_id,name FROM tree`,[folderId,clientId])).filter(f=>canSee(f.id));
  if(!folders.length)return null;
  const names=new Map(folders.map(f=>[f.id,f.name])); const parents=new Map(folders.map(f=>[f.id,f.parent_id]));
  const root=folders.find(f=>f.id===folderId); const rel=(fid)=>{const a=[];let cur=fid;while(cur&&cur!==folderId){a.unshift(names.get(cur));cur=parents.get(cur);}return a.length?a.join('/')+'/':'';};
  const rows=(await db.all(`WITH RECURSIVE tree AS (SELECT id FROM folders WHERE id=$1 AND client_id=$2 UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parent_id=t.id WHERE f.client_id=$2) SELECT fi.id,fi.name,fi.stored,fi.created_at,fi.folder_id FROM files fi JOIN tree t ON t.id=fi.folder_id WHERE fi.client_id=$2 ORDER BY fi.created_at,fi.id`,[folderId,clientId])).filter(f=>canSee(f.folder_id));
  const folderEntries=folders.filter(f=>f.id!==folderId).map(f=>({directory:true,name:f.name,path:rel(f.id)})).filter(x=>x.path);
  return { root, entries: [...folderEntries, ...rows.map(f=>({...f,path:rel(f.folder_id)+f.name}))] };
}

async function sendZip(res, entries, archiveName) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(archiveName || 'folder')}.zip"`);
  const central = [];
  let offset = 0;
  const write = (b) => { res.write(b); offset += b.length; };
  for (const entry of entries) {
    const data = entry.directory ? Buffer.alloc(0) : await downloadFileBuffer(entry.stored);
    const compressed = entry.directory ? Buffer.alloc(0) : require('zlib').deflateRawSync(data, { level: 6 });
    const crc = crc32(data);
    const name = Buffer.from(String(entry.path || entry.name || 'file'), 'utf8');
    const { time, day } = zipDosTime(entry.created_at ? new Date(entry.created_at) : new Date());
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(entry.directory ? 0 : 8, 8); local.writeUInt16LE(time, 10); local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28); name.copy(local, 30);
    write(local); write(compressed);
    const c = Buffer.alloc(46 + name.length);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(entry.directory ? 0 : 8, 10); c.writeUInt16LE(time, 12); c.writeUInt16LE(day, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(compressed.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt16LE(0, 30);
    c.writeUInt16LE(0, 32); c.writeUInt16LE(0, 34); c.writeUInt32LE(0, 36); c.writeUInt32LE(offset - compressed.length - local.length, 42); name.copy(c, 46);
    central.push(c);
  }
  const centralOffset = offset;
  for (const c of central) write(c);
  const centralSize = offset - centralOffset;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(centralOffset, 16); end.writeUInt16LE(0, 20);
  write(end); res.end();
}

/* --------------------------------- app setup -------------------------------- */
const app = express();

// Express 4 does not pass a rejected async handler to the error middleware; left
// unhandled, the rejection terminates the process. Forward it to next() instead.
function forwardAsyncErrors(fn) {
  if (typeof fn !== 'function' || fn.length === 4 || fn.handle) return fn;
  return function (req, res, next) {
    const out = fn.call(this, req, res, next);
    if (out && typeof out.catch === 'function') out.catch(next);
    return out;
  };
}
for (const method of ['use', 'get', 'post', 'put', 'delete']) {
  const original = app[method].bind(app);
  app[method] = (...args) => original(...args.map(forwardAsyncErrors));
}

// Reject malformed numeric route IDs before they reach PostgreSQL.
// This prevents values such as /api/admin/folders/undefined from becoming NaN
// and crashing the Express 4 process with a PostgreSQL integer error.
app.param('id', (req, res, next, value) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'invalid_id' });
  }
  next();
});

app.param('clientId', (req, res, next, value) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'invalid_client_id' });
  }
  next();
});
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// A report sent on WhatsApp is uploaded whole, so it may be bigger than other requests.
const jsonBody = express.json({ limit: '2mb' }), reportBody = express.json({ limit: '20mb' });
app.use((req, res, next) => (req.path === '/api/admin/report-share' ? reportBody : jsonBody)(req, res, next));
app.use(express.urlencoded({ extended: true }));

app.use(
  cookieSession({
    name: 'session',
    keys: sessionKeys,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    secure: IS_PROD,
    httpOnly: true,
  })
);

app.use(async (req, res, next) => {
  req.user = null;
  req.actor = null; // the multi-company owner, when one is signed in
  if (req.session && req.session.uid) {
    const u = await db.get(`SELECT id, role, name, name_ar, email, phone, must_change, active, is_owner FROM users WHERE id=$1`, [req.session.uid]);
    if (u && u.active) {
      req.user = u;
      if (u.role === 'portfolio') {
        req.actor = u;
        // With a company chosen, the owner acts as that company's client account, so every
        // existing client route works unchanged and stays scoped to that one company.
        const cid = parseInt(req.session.company, 10);
        const c = cid ? await portfolioCompany(u.id, cid) : null;
        if (c) req.user = { ...c, must_change: u.must_change, is_owner: 0 };
        else if (req.session.company) req.session.company = null;
      }
    }
    else req.session = null;
  }
  next();
});

// First and last activity of each employee per day, written at most once a minute.
const seenAt = new Map();
async function markActive(userId, force) {
  const now = Date.now();
  if (!force && now - (seenAt.get(userId) || 0) < 60 * 1000) return;
  seenAt.set(userId, now);
  try {
    await db.run(`INSERT INTO staff_activity (user_id, day) VALUES ($1, (NOW() AT TIME ZONE 'Africa/Cairo')::date)
      ON CONFLICT (user_id, day) DO UPDATE SET last_seen=NOW()`, [userId]);
  } catch (e) { console.error('[activity]', e.message); }
}
app.use((req, res, next) => {
  if (req.user && req.user.role === 'admin' && req.path.startsWith('/api/')) markActive(req.user.id);
  next();
});

async function portfolioCompany(portfolioId, clientId) {
  return db.get(`SELECT u.id, u.role, u.name, u.name_ar, u.email, u.phone, u.must_change, u.active, u.is_owner
                 FROM portfolio_clients p JOIN users u ON u.id=p.client_id
                 WHERE p.portfolio_id=$1 AND p.client_id=$2 AND u.role='client' AND u.active=1`, [portfolioId, clientId]);
}

app.use('/api', (req, res, next) => {
  if (['GET','HEAD','OPTIONS'].includes(req.method) || req.path === '/login' || req.path === '/session') return next();
  if (!req.user) return next();
  if (!req.session.csrf || req.get('x-csrf-token') !== req.session.csrf) return res.status(403).json({ error: 'csrf' });
  next();
});

// A first or reset password was handed out by someone else: until it is replaced the
// account can only read its session, change the password or sign out.
const FIRST_PASSWORD_PATHS = new Set(['/session', '/password', '/logout', '/login', '/brand']);
app.use('/api', (req, res, next) => {
  const person = req.user && sessionPerson(req);
  if (!person || !person.must_change || FIRST_PASSWORD_PATHS.has(req.path)) return next();
  res.status(403).json({ error: 'must_change_password' });
});

// A download the browser saves by itself carries ?dl=<random id>; the page then asks here whether
// all of it was sent, to notify the user (public/js/notify.js). Kept in memory only.
const downloads = new Map();
app.use('/api', (req, res, next) => {
  const id = req.query.dl;
  if (req.method !== 'GET' || !req.user || typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return next();
  const end = (state) => {
    if (downloads.has(id)) return;
    downloads.set(id, { state, uid: req.user.id });
    setTimeout(() => downloads.delete(id), 15 * 60 * 1000).unref();
  };
  res.on('finish', () => end(res.statusCode < 400 ? 'done' : 'failed'));
  res.on('close', () => end('failed'));
  next();
});

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
  req.startedAt = req.startedAt || Date.now();
  next();
}
function requireClient(req, res, next) {
  if (!req.user || req.user.role !== 'client') return res.status(403).json({ error: 'forbidden' });
  next();
}

function pubUser(u) {
  if (!u) return null;
  return { id: u.id, role: u.role, name: u.name, name_ar: u.name_ar, email: u.email, phone: u.phone, must_change: !!u.must_change, is_owner: !!u.is_owner };
}
// The signed-in person behind the session: the owner for multi-company accounts.
const sessionPerson = (req) => req.actor || req.user;

async function requirePermission(req, res, permission, clientId) {
  if (!req.user || req.user.role !== 'admin') return false;
  return can(db, req.user, permission, clientId);
}

async function audit(req, action, entityType = '', entityId = null, details = {}) {
  try {
    await db.run(`INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details) VALUES ($1,$2,$3,$4,$5::jsonb)`, [req.user?.id || null, action, entityType, entityId == null ? null : String(entityId), JSON.stringify(details)]);
  } catch (e) { console.error('[audit]', e.message); }
}

// Staff opening or downloading documents, kept for the office's own records (not listed in the audit page).
// Viewers ask for the same file more than once, so one open counts once every five minutes.
const OPEN_ACTIONS = ['file_opened', 'file_downloaded', 'files_downloaded'];
async function auditOpened(req, file, action) {
  try {
    await db.run(`INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details)
      SELECT $1::int,$2::text,'client',$3::text,$4::jsonb WHERE NOT EXISTS (SELECT 1 FROM audit_logs WHERE actor_id=$1::int AND action=$2::text AND details->>'file_id'=$5::text AND created_at > NOW() - INTERVAL '5 minutes')`,
      [req.user.id, action, String(file.client_id), JSON.stringify({ file_id: file.id, name: file.name }), String(file.id)]);
  } catch (e) { console.error('[audit]', e.message); }
}

/* ---------------------------------- auth ------------------------------------ */
const attempts = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.lockUntil && v.lockUntil < now && v.n === 0) attempts.delete(k);
}, 10 * 60 * 1000).unref();

const PUBLISHED_PASSWORD_SHA = '8df687b1386206047ab4261a6b17346f43d2fc63501048e5420b290a372ad379';
const isPublishedPassword = (p) => crypto.createHash('sha256').update(String(p)).digest('hex') === PUBLISHED_PASSWORD_SHA;
app.post('/api/login', async (req, res) => {
  const ip = req.ip || 'anon';
  const rec = attempts.get(ip);
  if (rec && rec.lockUntil > Date.now()) return res.status(429).json({ error: 'too_many_attempts' });

  const { identifier = '', password = '' } = req.body || {};
  const ident = String(identifier).trim();
  const phone = U.normalizePhone(ident);
  if (!ident || !password) return res.status(400).json({ error: 'fill_fields' });

  const u = await db.get(`SELECT * FROM users WHERE lower(email)=$1 OR phone=$2`, [ident.toLowerCase(), phone]);
  if (!u || !bcrypt.compareSync(String(password), u.password_hash)) {
    const n = (rec ? rec.n : 0) + 1;
    attempts.set(ip, { n, lockUntil: n >= 8 ? Date.now() + 10 * 60 * 1000 : 0 });
    return res.status(401).json({ error: 'bad_credentials' });
  }
  if (!u.active) return res.status(403).json({ error: 'account_disabled' });

  attempts.delete(ip);
  // Accounts made before random first passwords may still use their phone number,
  // which other people know: make them choose a new one now.
  // The first owner password was once published in config.json, so it counts as known too.
  if (!u.must_change && ((u.phone && String(password) === u.phone) || isPublishedPassword(password))) {
    await db.run(`UPDATE users SET must_change=1 WHERE id=$1`, [u.id]);
    u.must_change = 1;
  }
  if (u.role === 'admin') markActive(u.id, true);
  req.session.uid = u.id;
  req.session.company = null;
  req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.json({ user: pubUser(u), csrf: req.session.csrf });
});

app.get('/api/session', (req, res) => {
  if (!req.user) return res.json({ user: null });
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.json({ user: pubUser(req.user), portfolio: req.actor ? pubUser(req.actor) : null, csrf: req.session.csrf });
});

app.post('/api/logout', (req, res) => {
  req.session = null;
  res.json({ ok: true });
});

app.post('/api/password', requireAuth, async (req, res) => {
  const { current = '', next: np = '' } = req.body || {};
  const person = sessionPerson(req);
  const me = await db.get(`SELECT password_hash, phone FROM users WHERE id=$1`, [person.id]);
  if (!bcrypt.compareSync(String(current), me.password_hash)) return res.status(400).json({ error: 'bad_current' });
  if (String(np).length < 8) return res.status(400).json({ error: 'weak_password' });
  if (String(np) === String(current)) return res.status(400).json({ error: 'same_password' });
  if (isPublishedPassword(np)) return res.status(400).json({ error: 'same_password' });
  if (me.phone && String(np) === me.phone) return res.status(400).json({ error: 'phone_password' });

  await db.run(`UPDATE users SET password_hash=$1, must_change=0 WHERE id=$2`, [bcrypt.hashSync(String(np), 10), person.id]);
  res.json({ ok: true });
});

app.get('/api/brand', async (req, res) => { const rows=await db.all(`SELECT key,value FROM portal_settings WHERE key LIKE 'brand.%'`); const out={...(CONFIG.brand||{})}; for(const r of rows){const k=r.key.split('.')[1]; if(k) out[k]=r.value;} res.json(out); });

/* ---------------------------- multi-company owner ---------------------------- */
function requirePortfolio(req, res, next) {
  if (!req.actor) return res.status(403).json({ error: 'forbidden' });
  next();
}

app.get('/api/portfolio/companies', requirePortfolio, async (req, res) => {
  const companies = await db.all(`
    SELECT u.id, u.name, u.name_ar
    FROM portfolio_clients p JOIN users u ON u.id=p.client_id
    WHERE p.portfolio_id=$1 AND u.role='client' AND u.active=1
    ORDER BY u.name`, [req.actor.id]);
  for (const c of companies) {
    const canSee = await clientFolderFilter(c.id);
    const files = (await db.all(`SELECT folder_id, created_at FROM files WHERE client_id=$1 AND inbox=0 ORDER BY created_at DESC`, [c.id])).filter((f) => canSee(f.folder_id));
    c.nfiles = files.length;
    c.last_file_at = files.length ? files[0].created_at : null;
  }
  res.json({ owner: pubUser(req.actor), active_company: req.user.role === 'client' ? req.user.id : null, companies });
});

app.post('/api/portfolio/select', requirePortfolio, async (req, res) => {
  const cid = parseInt(req.body && req.body.client_id, 10);
  const c = cid ? await portfolioCompany(req.actor.id, cid) : null;
  if (!c) return res.status(404).json({ error: 'not_found' });
  req.session.company = c.id;
  res.json({ ok: true, company: pubUser(c) });
});

app.post('/api/portfolio/leave', requirePortfolio, (req, res) => {
  req.session.company = null;
  res.json({ ok: true });
});

/* --------------------------------- client ----------------------------------- */
app.get('/api/me', requireClient, async (req, res) => {
  const me = req.user;
  const files = await db.all(
    `WITH RECURSIVE folder_tree AS (
       SELECT id, parent_id, sort_order, ARRAY[sort_order, id]::int[] AS order_path
       FROM folders WHERE client_id=$1 AND parent_id IS NULL
       UNION ALL
       SELECT f.id, f.parent_id, f.sort_order, ft.order_path || ARRAY[f.sort_order, f.id]::int[]
       FROM folders f JOIN folder_tree ft ON f.parent_id=ft.id
       WHERE f.client_id=$1
     )
     SELECT f.id, f.name, f.size, f.mime, f.folder, f.folder_id, f.created_at
      FROM files f
      WHERE f.client_id=$1 AND f.inbox=0
        AND (
          f.folder_id IS NULL
          OR NOT EXISTS (SELECT 1 FROM client_folder_access cfa WHERE cfa.client_id=$1)
          OR EXISTS (
            SELECT 1 FROM (
              WITH RECURSIVE visible(id) AS (
                SELECT cfa.folder_id FROM client_folder_access cfa WHERE cfa.client_id=$1
                UNION
                SELECT fo.id FROM folders fo JOIN visible v ON fo.parent_id=v.id
              ) SELECT id FROM visible
            ) v WHERE v.id=f.folder_id
          )
        )
      ORDER BY COALESCE((SELECT order_path FROM folder_tree ft WHERE ft.id=f.folder_id), ARRAY[2147483647]::int[]), f.name ASC`,
     [me.id]
   );
  const sent = await db.all(
    `SELECT id, name, size, is_read, created_at FROM files WHERE sender_id=$1 AND inbox=1 ORDER BY created_at DESC`,
    [me.id]
  );
  const folders = await db.all(`
    WITH RECURSIVE visible(id) AS (
      SELECT f.id FROM folders f
      WHERE f.client_id=$1 AND (NOT EXISTS (SELECT 1 FROM client_folder_access cfa WHERE cfa.client_id=$1) OR f.id IN (SELECT cfa.folder_id FROM client_folder_access cfa WHERE cfa.client_id=$1))
      UNION
      SELECT f.id FROM folders f JOIN visible v ON f.parent_id=v.id WHERE f.client_id=$1
    ), folder_tree AS (
      SELECT f.id,f.parent_id,f.name,f.sort_order,ARRAY[f.sort_order,f.id]::int[] AS order_path
      FROM folders f WHERE f.client_id=$1 AND f.parent_id IS NULL AND f.id IN (SELECT id FROM visible)
      UNION ALL
      SELECT f.id,f.parent_id,f.name,f.sort_order,ft.order_path || ARRAY[f.sort_order,f.id]::int[]
      FROM folders f JOIN folder_tree ft ON f.parent_id=ft.id WHERE f.client_id=$1 AND f.id IN (SELECT id FROM visible)
    )
    SELECT ft.id,ft.parent_id,ft.name,ft.sort_order,COUNT(fi.id)::int AS file_count
    FROM folder_tree ft LEFT JOIN files fi ON fi.folder_id=ft.id
    GROUP BY ft.id,ft.parent_id,ft.name,ft.sort_order,ft.order_path
    ORDER BY ft.order_path
  `,[me.id]);
  const canSee = await clientFolderFilter(me.id);
  res.json({ user: pubUser(me), files: files.filter((f) => canSee(f.folder_id)), sent, folders: folders.filter((f) => canSee(f.id)) });
});

app.get('/api/me/files', requireClient, async (req, res) => {
  const me = req.user;
  const files = await db.all(
    `SELECT f.id, f.name, f.size, f.mime, f.folder, f.folder_id, f.created_at
     FROM files f
     WHERE f.client_id=$1 AND f.inbox=0
       AND (
         f.folder_id IS NULL
         OR NOT EXISTS (SELECT 1 FROM client_folder_access cfa WHERE cfa.client_id=$1)
         OR EXISTS (
           WITH RECURSIVE visible(id) AS (
             SELECT cfa.folder_id FROM client_folder_access cfa WHERE cfa.client_id=$1
             UNION
             SELECT fo.id FROM folders fo JOIN visible v ON fo.parent_id=v.id
           )
           SELECT 1 FROM visible v WHERE v.id=f.folder_id
         )
       )
     ORDER BY f.folder ASC, f.name ASC`,
    [me.id]
  );
  const sent = await db.all(
    `SELECT id, name, size, is_read, created_at FROM files WHERE sender_id=$1 AND inbox=1 ORDER BY created_at DESC`,
    [me.id]
  );
  const folders = await db.all(`
    SELECT f.id,f.parent_id,f.name,f.sort_order,COUNT(fi.id)::int AS file_count
    FROM folders f
    LEFT JOIN files fi ON fi.folder_id=f.id
    WHERE f.client_id=$1
      AND (
        NOT EXISTS (SELECT 1 FROM client_folder_access cfa WHERE cfa.client_id=$1)
        OR EXISTS (
          WITH RECURSIVE visible(id) AS (
            SELECT cfa.folder_id FROM client_folder_access cfa WHERE cfa.client_id=$1
            UNION
            SELECT fo.id FROM folders fo JOIN visible v ON fo.parent_id=v.id
          )
          SELECT 1 FROM visible v WHERE v.id=f.id
        )
      )
    GROUP BY f.id ORDER BY f.parent_id NULLS FIRST,f.sort_order,f.name
  `,[me.id]);
  const canSee = await clientFolderFilter(me.id);
  res.json({ user: pubUser(me), files: files.filter((f) => canSee(f.folder_id)), sent, folders: folders.filter((f) => canSee(f.id)) });
});

app.post('/api/me/send', requireClient, withUpload, async (req, res) => {
  if (!req.files || !req.files.length) return res.status(400).json({ error: 'no_files' });
  const note = U.sanitizeName((req.body && req.body.note) || '', 500);
  const rows = await saveFiles({ client_id: req.user.id, sender_id: req.user.id, inbox: 1, files: req.files, note });
  res.json({ ok: true, count: rows.length });
});

app.delete('/api/me/sent/:id', requireClient, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const f = await db.get(`SELECT id, sender_id, inbox FROM files WHERE id=$1`, [id]);
  if (!f || f.sender_id !== req.user.id || f.inbox !== 1) return res.status(404).json({ error: 'not_found' });
  await deleteFileRow(id);
  res.json({ ok: true });
});

/* --------------------------------- admin ------------------------------------ */
app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_clients'))) return res.status(403).json({ error: 'permission_denied' });
  const owner = await isOwner(db, req.user.id);
  const clientWhere = owner ? '' : `AND u.id IN (SELECT client_id FROM admin_client_access WHERE admin_id=${req.user.id} AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW()))`;
  const clientsRow = await db.get(`SELECT COUNT(*)::int AS count FROM users u WHERE u.role='client' ${clientWhere}`);
  const filesRow = await db.get(`SELECT COUNT(*)::int AS count, COALESCE(SUM(f.size), 0)::bigint AS bytes FROM files f JOIN users u ON u.id=f.client_id WHERE f.inbox=0 ${owner ? '' : `AND f.client_id IN (SELECT client_id FROM admin_client_access WHERE admin_id=${req.user.id} AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW()))`}`);
  const unreadRow = await db.get(`SELECT COUNT(*)::int AS count FROM files f WHERE f.inbox=1 AND f.is_read=0 ${owner ? '' : `AND f.client_id IN (SELECT client_id FROM admin_client_access WHERE admin_id=${req.user.id} AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW()))`}`);
  const inboxRow = await db.get(`SELECT COUNT(*)::int AS count FROM files f WHERE f.inbox=1 ${owner ? '' : `AND f.client_id IN (SELECT client_id FROM admin_client_access WHERE admin_id=${req.user.id} AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW()))`}`);

  res.json({
    stats: {
      clients: clientsRow ? clientsRow.count : 0,
      files: filesRow ? filesRow.count : 0,
      unread: unreadRow ? unreadRow.count : 0,
      inbox_count: inboxRow ? inboxRow.count : 0,
      bytes: filesRow ? parseInt(filesRow.bytes, 10) || 0 : 0,
    }
  });
});

app.get('/api/admin/clients', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_clients'))) return res.status(403).json({ error: 'permission_denied' });
  const owner = await isOwner(db, req.user.id);
  const scope = owner ? '' : `AND u.id IN (SELECT client_id FROM admin_client_access WHERE admin_id=${req.user.id} AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW()))`;
  const list = await db.all(`
    SELECT u.id, u.name, u.name_ar, u.email, u.phone, u.whatsapp, u.active, u.created_at, u.folder_case, u.returns_info IS NOT NULL AS has_tax_data, u.group_id, g.name AS group_name,
           u.accountant_id, a.name AS accountant_name, a.name_ar AS accountant_name_ar,
           COUNT(f.id)::int AS nfiles,
           COALESCE(SUM(f.size), 0)::bigint AS bytes,
           MAX(f.created_at) AS last_upload
    FROM users u
    LEFT JOIN files f ON f.client_id = u.id AND f.inbox = 0
    LEFT JOIN client_groups g ON g.id = u.group_id
    LEFT JOIN users a ON a.id = u.accountant_id
    WHERE u.role = 'client' ${scope}
    GROUP BY u.id, g.name, a.name, a.name_ar
    ORDER BY u.id DESC
  `);
  res.json({ clients: list });
});


// For the taxpayers list: how many documents each one still has to bring, and the days left on the nearest expiry date (null = none recorded).
app.get('/api/admin/clients-status', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const scope = await adminClientScope(req);
  const clients = await db.all(`SELECT c.id, c.folder_case, c.returns_info, (SELECT MIN(e.expires_on - ${CAIRO_TODAY})::int FROM client_expiries e WHERE e.client_id=c.id) AS days
    FROM users c WHERE c.role='client' ${scope ? 'AND c.id=ANY($1::int[])' : ''}`, scope ? [[...scope]] : []);
  const docs = await missingDocs(clients, null);
  res.json({ clients: Object.fromEntries(clients.map((c) => [c.id, { missing: askable(docs, c).length, days: c.days }])) });
});

// Office staff names, for choosing the accountant in charge and for the report filters.
app.get('/api/admin/staff', requireAdmin, async (req, res) => {
  res.json({ staff: await db.all(`SELECT id, name, name_ar, active FROM users WHERE role='admin' ORDER BY name, id`) });
});

// Who a printed report can be sent to on WhatsApp: the taxpayers this staff member can see, and the office staff.
app.get('/api/admin/report-recipients', requireAdmin, async (req, res) => {
  const owner = await isOwner(db, req.user.id);
  let clients = [];
  if (owner || (await requirePermission(req, res, 'view_clients'))) {
    const scope = owner ? '' : `AND u.id IN (SELECT client_id FROM admin_client_access WHERE admin_id=$1 AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW()))`;
    clients = await db.all(`SELECT u.id, u.name, u.name_ar, COALESCE(NULLIF(u.whatsapp,''), u.phone) AS phone, u.accountant_id FROM users u WHERE u.role='client' AND u.active=1 ${scope} ORDER BY u.name, u.id`, owner ? [] : [req.user.id]);
  }
  const staff = await db.all(`SELECT id, name, name_ar, phone FROM users WHERE role='admin' AND active=1 ORDER BY name, id`);
  res.json({ clients, staff });
});

const cleanWa = (v) => String(v || '').replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '').slice(0, 20);

// A copy of a printed report, for the link in the WhatsApp message. The page is the
// report as the office drew it; scripts and event handlers are stripped and the page
// is served with a CSP that runs only the viewer's own script.
app.post('/api/admin/report-share', requireAdmin, async (req, res) => {
  const b = req.body || {};
  let html = String(b.html || '');
  if (!html.trim()) return res.status(400).json({ error: 'invalid_data' });
  html = html.replace(/<script[\s\S]*?<\/script\s*>/gi, '').replace(/<(iframe|object|embed|base|meta|link)\b[^>]*>/gi, '').replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '').replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1=$2#$2');
  const token = crypto.randomBytes(18).toString('base64url');
  const lang = b.lang === 'en' ? 'en' : 'ar';
  await db.run(`INSERT INTO report_shares (token, title, lang, html, created_by) VALUES ($1,$2,$3,$4,$5)`, [token, String(b.title || '').slice(0, 300), lang, html, req.user.id]);
  await audit(req, 'report_shared', 'report', null, { title: String(b.title || '').slice(0, 300) });
  res.json({ url: `${req.protocol}://${req.get('host')}/r/${token}` });
});

// The accountant in charge: null clears it, undefined means the value is not valid.
async function readAccountant(value) {
  if (value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) return undefined;
  return (await db.get(`SELECT id FROM users WHERE id=$1 AND role='admin'`, [id])) ? id : undefined;
}

app.put('/api/admin/client-accountants', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const ids = [...new Set((Array.isArray(body.client_ids) ? body.client_ids : []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  const accountant = body.accountant_id === undefined ? undefined : await readAccountant(body.accountant_id);
  if (!ids.length || ids.length > 1000 || accountant === undefined) return res.status(400).json({ error: 'invalid_data' });
  if (!(await requirePermission(req, res, 'manage_clients')) || !inScope(await adminClientScope(req), ids)) return res.status(403).json({ error: 'permission_denied' });
  const r = await db.run(`UPDATE users SET accountant_id=$1 WHERE role='client' AND id=ANY($2::int[]) RETURNING id`, [accountant, ids]);
  await audit(req, 'client_accountant_set', 'client', null, { clients: r.rows.map((x) => x.id), accountant_id: accountant });
  res.json({ ok: true, updated: r.rows.length });
});

app.post('/api/admin/clients', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients'))) return res.status(403).json({ error: 'permission_denied' });
  const { name, name_ar = '', email, phone, password } = req.body || {};
  const sName = U.sanitizeName(name, 120);
  const sAr = U.sanitizeName(name_ar, 120);
  const sEmail = String(email || '').trim().toLowerCase();
  const sPhone = U.normalizePhone(phone);
  const sWa = cleanWa((req.body || {}).whatsapp);
  const accountant = await readAccountant((req.body || {}).accountant_id ?? null);

  if (!sName || !U.validEmail(sEmail) || sPhone.length < 8 || accountant === undefined) {
    return res.status(400).json({ error: 'invalid_client_data' });
  }

  const dup = await db.get(`SELECT id FROM users WHERE lower(email)=$1 OR phone=$2`, [sEmail, sPhone]);
  if (dup) return res.status(409).json({ error: 'email_or_phone_exists' });

  const tempPw = password ? String(password) : U.tempPassword();
  const hash = bcrypt.hashSync(tempPw, 10);

  const r = await db.run(
    `INSERT INTO users (role, name, name_ar, email, phone, password_hash, must_change, active, accountant_id, whatsapp)
     VALUES ('client', $1, $2, $3, $4, $5, 1, 1, $6, $7) RETURNING id`,
    [sName, sAr, sEmail, sPhone, hash, accountant, sWa]
  );
  const newId = r.rows && r.rows[0] ? r.rows[0].id : r.lastID;

  res.json({
    client: { id: newId, role: 'client', name: sName, name_ar: sAr, email: sEmail, phone: sPhone, must_change: true, active: 1 },
    initial_password: tempPw,
    generated_password: !password
  });
});

app.put('/api/admin/clients/:id', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients', parseInt(req.params.id, 10)))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const c = await db.get(`SELECT * FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });

  const { name, name_ar, email, phone, active } = req.body || {};
  const sName = name !== undefined ? U.sanitizeName(name, 120) : c.name;
  const sAr = name_ar !== undefined ? U.sanitizeName(name_ar, 120) : c.name_ar;
  const sEmail = email !== undefined ? String(email).trim().toLowerCase() : c.email;
  const sPhone = phone !== undefined ? U.normalizePhone(phone) : c.phone;
  const sActive = active !== undefined ? (active ? 1 : 0) : c.active;
  const sWa = req.body && req.body.whatsapp !== undefined ? cleanWa(req.body.whatsapp) : (c.whatsapp || '');
  const accountant = req.body && req.body.accountant_id !== undefined ? await readAccountant(req.body.accountant_id) : c.accountant_id;

  if (!sName || !U.validEmail(sEmail) || sPhone.length < 8 || accountant === undefined) return res.status(400).json({ error: 'invalid_data' });

  const dup = await db.get(`SELECT id FROM users WHERE (lower(email)=$1 OR phone=$2) AND id<>$3`, [sEmail, sPhone, id]);
  if (dup) return res.status(409).json({ error: 'conflict' });

  await db.run(
    `UPDATE users SET name=$1, name_ar=$2, email=$3, phone=$4, active=$5, accountant_id=$6, whatsapp=$7 WHERE id=$8`,
    [sName, sAr, sEmail, sPhone, sActive, accountant, sWa, id]
  );

  res.json({ ok: true });
});

// البيانات الضريبية: نوع الملف (حالة المجلدات) والتسجيلات والدورية وآخر سنة اتفحصت. منها بيتحسب الناقص ومتابعة الإقرارات.
app.get('/api/admin/clients/:id/tax-data', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!(await requirePermission(req, res, 'view_clients', id))) return res.status(403).json({ error: 'permission_denied' });
  const c = await db.get(`SELECT id, name, name_ar, accountant_id, folder_case, returns_info FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });
  res.json({ client: { id: c.id, name: c.name, name_ar: c.name_ar, accountant_id: c.accountant_id }, folder_case: c.folder_case, info: c.returns_info, can_edit: await can(db, req.user, 'manage_clients', id) });
});

app.put('/api/admin/clients/:id/tax-data', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!(await requirePermission(req, res, 'manage_clients', id))) return res.status(403).json({ error: 'permission_denied' });
  const c = await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {}, info = TaxData.clean(b.info), kase = FolderCase.clean(b.folder_case), accountant = await readAccountant(b.accountant_id ?? null);
  if (!info || kase === undefined || accountant === undefined) return res.status(400).json({ error: 'invalid_data' });
  await db.run(`UPDATE users SET returns_info=$1::jsonb, folder_case=$2::jsonb, accountant_id=$3 WHERE id=$4`, [JSON.stringify(info), kase && JSON.stringify(kase), accountant, id]);
  await audit(req, 'tax_data_saved', 'client', id, { info, case: kase });
  res.json({ ok: true, info, folder_case: kase });
});

app.delete('/api/admin/clients/:id', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients', parseInt(req.params.id, 10)))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const c = await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });

  const files = await db.all(`SELECT stored FROM files WHERE client_id=$1`, [id]);
  for (const f of files) {
    await deleteFile(f.stored);
  }
  await db.run(`DELETE FROM users WHERE id=$1`, [id]);
  res.json({ ok: true });
});

app.post('/api/admin/clients/:id/reset', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients', parseInt(req.params.id, 10)))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const c = await db.get(`SELECT id, phone FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });

  const temp = U.tempPassword();
  await db.run(`UPDATE users SET password_hash=$1, must_change=1 WHERE id=$2`, [bcrypt.hashSync(temp, 10), id]);
  res.json({ ok: true, initial_password: temp });
});

app.post('/api/admin/clients/:id/reset-password', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients', parseInt(req.params.id, 10)))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const c = await db.get(`SELECT id, phone FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });

  const temp = U.tempPassword();
  await db.run(`UPDATE users SET password_hash=$1, must_change=1 WHERE id=$2`, [bcrypt.hashSync(temp, 10), id]);
  res.json({ ok: true, initial_password: temp, temp_password: temp });
});

app.get('/api/admin/client-folders/:id', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files', parseInt(req.params.id, 10)))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const c = await db.get(`SELECT id, name, name_ar, email, phone FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });

  const files = await db.all(
    `SELECT f.id, f.name, f.size, f.mime, f.folder, f.folder_id, f.note, f.created_at, f.client_id, s.name AS sender_name,
            EXISTS (SELECT 1 FROM file_notes fn WHERE fn.file_id=f.id AND NOT EXISTS (SELECT 1 FROM file_note_reads fr WHERE fr.note_id=fn.id AND fr.admin_id=$2)) AS has_unread_note
     FROM files f
     LEFT JOIN users s ON s.id = f.sender_id
     WHERE f.client_id=$1 AND f.inbox=0
     ORDER BY f.folder ASC, f.name ASC`,
    [id, req.user.id]
  );

  const folders = [...new Set(files.map(f => f.folder).filter(Boolean))].sort();
  const folderTree = await db.all(`WITH RECURSIVE folder_tree AS (
       SELECT id,client_id,parent_id,name,sort_order,drive_id,name::text AS folder_path,ARRAY[sort_order,id]::int[] AS order_path
       FROM folders WHERE client_id=$1 AND parent_id IS NULL
       UNION ALL
       SELECT f.id,f.client_id,f.parent_id,f.name,f.sort_order,f.drive_id,(ft.folder_path || ' / ' || f.name) AS folder_path,ft.order_path || ARRAY[f.sort_order,f.id]::int[]
       FROM folders f JOIN folder_tree ft ON f.parent_id=ft.id WHERE f.client_id=$1
     )
     SELECT ft.id,ft.client_id,ft.parent_id,ft.name,ft.sort_order,ft.drive_id,ft.folder_path,(SELECT x.staff_only FROM folders x WHERE x.id=ft.id) AS staff_only,COUNT(fi.id)::int AS file_count
     FROM folder_tree ft LEFT JOIN files fi ON fi.folder_id=ft.id GROUP BY ft.id,ft.client_id,ft.parent_id,ft.name,ft.sort_order,ft.drive_id,ft.folder_path,ft.order_path
     ORDER BY ft.order_path`, [id]);

  res.json({ client: c, files, folders, folderTree });
});

app.get('/api/admin/clients/:id/files', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files', parseInt(req.params.id, 10)))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const c = await db.get(`SELECT id, name, name_ar, email, phone FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });

  const files = await db.all(
    `SELECT f.id, f.name, f.size, f.mime, f.folder, f.folder_id, f.note, f.created_at, f.client_id, s.name AS sender_name,
            EXISTS (SELECT 1 FROM file_notes fn WHERE fn.file_id=f.id AND NOT EXISTS (SELECT 1 FROM file_note_reads fr WHERE fr.note_id=fn.id AND fr.admin_id=$2)) AS has_unread_note
     FROM files f
     LEFT JOIN users s ON s.id = f.sender_id
     WHERE f.client_id=$1 AND f.inbox=0
     ORDER BY f.folder ASC, f.name ASC`,
    [id, req.user.id]
  );

  const folders = [...new Set(files.map(f => f.folder).filter(Boolean))].sort();
  const folderTree = await db.all(`WITH RECURSIVE folder_tree AS (
       SELECT id,client_id,parent_id,name,sort_order,drive_id,name::text AS folder_path,ARRAY[sort_order,id]::int[] AS order_path
       FROM folders WHERE client_id=$1 AND parent_id IS NULL
       UNION ALL
       SELECT f.id,f.client_id,f.parent_id,f.name,f.sort_order,f.drive_id,(ft.folder_path || ' / ' || f.name) AS folder_path,ft.order_path || ARRAY[f.sort_order,f.id]::int[]
       FROM folders f JOIN folder_tree ft ON f.parent_id=ft.id WHERE f.client_id=$1
     )
     SELECT ft.id,ft.client_id,ft.parent_id,ft.name,ft.sort_order,ft.drive_id,ft.folder_path,(SELECT x.staff_only FROM folders x WHERE x.id=ft.id) AS staff_only,COUNT(fi.id)::int AS file_count
     FROM folder_tree ft LEFT JOIN files fi ON fi.folder_id=ft.id GROUP BY ft.id,ft.client_id,ft.parent_id,ft.name,ft.sort_order,ft.drive_id,ft.folder_path,ft.order_path
     ORDER BY ft.order_path`, [id]);

  res.json({ client: c, files, folders, folderTree });
});

app.post('/api/admin/clients/:id/files', requireAdmin, withUpload, async (req, res) => {
  if (!(await requirePermission(req, res, 'upload_files', parseInt(req.params.id, 10)))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const c = await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [id]);
  if (!c) return res.status(404).json({ error: 'not_found' });
  if (!req.files || !req.files.length) return res.status(400).json({ error: 'no_files' });

  const folder = U.sanitizeFolder((req.body && req.body.folder) || '');
  const folderId = req.body && req.body.folder_id ? parseInt(req.body.folder_id, 10) : null;
  let driveParentId = null;
  if (folderId) {
    const folderRow = await db.get(`SELECT drive_id, client_id FROM folders WHERE id=$1 AND client_id=$2`, [folderId, c.id]);
    if (!folderRow) return res.status(400).json({ error: 'invalid_folder' });
    driveParentId = folderRow.drive_id;
  }
  const note = U.sanitizeName((req.body && req.body.note) || '', 300);

  const rows = await saveFiles({ client_id: c.id, sender_id: req.user.id, inbox: 0, folder, note, files: req.files, driveParentId, folderId, onSaved: numberUpload });
  await recordTiming(req, rows.map((r) => r.id));
  await saveUploadPeriods(c.id, folderId, rows, req.body && req.body.periods);
  res.json({ ok: true, saved: rows.length });
});

app.put('/api/admin/files/:id', requireAdmin, async (req, res) => {
  const f = await db.get(`SELECT * FROM files WHERE id=$1`, [req.params.id]);
  if (!f) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'view_files', f.client_id))) return res.status(403).json({ error: 'permission_denied' });
  const b = req.body || {};
  const newName = b.name !== undefined ? U.sanitizeFilename(String(b.name)) : f.name;
  const newFolder = b.folder !== undefined ? U.sanitizeFolder(String(b.folder)) : f.folder;
  const newClientId = b.client_id !== undefined ? parseInt(b.client_id, 10) : f.client_id;
  const newInbox = b.inbox !== undefined ? parseInt(b.inbox, 10) : f.inbox;
  if (b.name !== undefined && !(await requirePermission(req,res,'rename_files',f.client_id))) return res.status(403).json({error:'permission_denied'});
  if (b.client_id !== undefined && newClientId !== f.client_id) {
    if (!(await requirePermission(req,res,'manage_folders',f.client_id)) || !(await requirePermission(req,res,'manage_folders',newClientId))) return res.status(403).json({error:'permission_denied'});
  }
  let newFolderId = b.folder_id !== undefined ? (b.folder_id ? parseInt(b.folder_id,10) : null) : f.folder_id;
  if (b.folder_id !== undefined) {
    if (!(await requirePermission(req,res,'manage_folders',f.client_id))) return res.status(403).json({error:'permission_denied'});
    if (newFolderId) { const target=await db.get(`SELECT id,drive_id,client_id FROM folders WHERE id=$1 AND client_id=$2`,[newFolderId,f.client_id]); if(!target)return res.status(400).json({error:'invalid_folder'}); await moveFile(f.stored,target.drive_id); }
    else if (f.folder_id) { await moveFile(f.stored,process.env.GOOGLE_DRIVE_FOLDER_ID); }
  }
  await db.run(`UPDATE files SET name=$1, folder=$2, folder_id=$3, client_id=$4, inbox=$5 WHERE id=$6`,[newName,newFolder,newFolderId,newClientId,newInbox,f.id]);
  await audit(req,'file_updated','file',f.id,{name:newName,folder_id:newFolderId}); res.json({ ok: true });
});

// Move several files at once to any client, into its main folder or any folder/subfolder.
// Files from the inbox are filed into the destination as they move.
app.post('/api/admin/files/move', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const ids = [...new Set((Array.isArray(b.file_ids) ? b.file_ids : []).map((x) => parseInt(x, 10)).filter((x) => x > 0))].slice(0, 500);
  if (!ids.length) return res.status(400).json({ error: 'no_files' });
  const clientId = parseInt(b.client_id, 10);
  const client = clientId ? await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [clientId]) : null;
  if (!client) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'manage_folders', clientId))) return res.status(403).json({ error: 'permission_denied' });

  const folderId = b.folder_id ? parseInt(b.folder_id, 10) : null;
  let target = { driveId: process.env.GOOGLE_DRIVE_FOLDER_ID, name: '' };
  if (folderId) {
    const fo = await db.get(`SELECT id, name, drive_id FROM folders WHERE id=$1 AND client_id=$2`, [folderId, clientId]);
    if (!fo) return res.status(400).json({ error: 'invalid_folder' });
    target = { driveId: fo.drive_id, name: fo.name };
  }

  const files = await db.all(`SELECT id, client_id, stored, folder_id, inbox FROM files WHERE id=ANY($1::int[])`, [ids]);
  const canSource = new Map();
  const failed = ids.filter((id) => !files.some((f) => f.id === id)).map((id) => ({ id, error: 'not_found' }));
  let moved = 0;
  for (const f of files) {
    if (!canSource.has(f.client_id)) canSource.set(f.client_id, await requirePermission(req, res, 'manage_folders', f.client_id));
    if (!canSource.get(f.client_id)) { failed.push({ id: f.id, error: 'permission_denied' }); continue; }
    if (f.client_id === clientId && (f.folder_id || null) === folderId && !f.inbox) { moved++; continue; }
    try {
      if (target.driveId) await moveFile(f.stored, target.driveId);
      await db.run(`UPDATE files SET client_id=$1, folder_id=$2, folder=$3, inbox=0 WHERE id=$4`, [clientId, folderId, target.name, f.id]);
      moved++;
    } catch (e) {
      console.error('[move] file', f.id, e.message);
      failed.push({ id: f.id, error: driveErrorCode(e) || 'move_failed' });
    }
  }
  await audit(req, 'files_moved', 'client', clientId, { folder_id: folderId, moved, failed: failed.length });
  res.json({ ok: true, moved, failed });
});

// Copy files and whole folders (with everything inside) to any client, into its main folder or any folder.
// The originals stay where they are. A name already used in the destination gets " (2)", " (3)"...
async function freeFolderName(clientId, parentId, name) {
  const taken = new Set((await db.all(`SELECT name FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2`, [clientId, parentId || null])).map((r) => r.name));
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name} (${n})`)) n++;
  return `${name} (${n})`;
}
app.post('/api/admin/copy', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const ints = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => parseInt(x, 10)).filter((x) => x > 0))].slice(0, 500);
  const fileIds = ints(b.file_ids), folderIds = ints(b.folder_ids);
  if (!fileIds.length && !folderIds.length) return res.status(400).json({ error: 'no_files' });
  const clientId = parseInt(b.client_id, 10);
  const client = clientId ? await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [clientId]) : null;
  if (!client) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'upload_files', clientId))) return res.status(403).json({ error: 'permission_denied' });
  const folderId = b.folder_id ? parseInt(b.folder_id, 10) : null;
  let target = { id: null, driveId: process.env.GOOGLE_DRIVE_FOLDER_ID, name: '' };
  if (folderId) {
    const fo = await db.get(`SELECT id, name, drive_id FROM folders WHERE id=$1 AND client_id=$2`, [folderId, clientId]);
    if (!fo) return res.status(400).json({ error: 'invalid_folder' });
    target = { id: fo.id, driveId: fo.drive_id, name: fo.name };
  }
  const canView = new Map();
  const mayRead = async (cid) => { if (!canView.has(cid)) canView.set(cid, await requirePermission(req, res, 'view_files', cid)); return canView.get(cid); };
  const failed = [];
  let copiedFiles = 0, copiedFolders = 0, budget = 1000;
  const copyOne = async (f, dest) => {
    if (budget-- <= 0) { failed.push({ id: f.id, error: 'too_many' }); return; }
    try {
      const name = await freeFileName(clientId, dest.id, f.name);
      const copied = await copyFile(f.stored, dest.driveId, name);
      const r = await db.run(`INSERT INTO files (client_id,sender_id,inbox,name,stored,size,mime,folder,folder_id,note,is_read) VALUES($1,$2,0,$3,$4,$5,$6,$7,$8,'',0) RETURNING id`, [clientId, req.user.id, name, copied.stored, f.size || 0, f.mime || '', dest.name || '', dest.id]);
      await db.run(`UPDATE files n SET ret_kind=o.ret_kind, ret_from=o.ret_from, ret_to=o.ret_to FROM files o WHERE n.id=$1 AND o.id=$2 AND o.ret_kind IS NOT NULL`, [r.rows[0].id, f.id]);
      await numberUpload(r.rows[0].id);
      copiedFiles++;
    } catch (e) {
      console.error('[copy] file', f.id, e.message);
      failed.push({ id: f.id, error: driveErrorCode(e) || 'copy_failed' });
    }
  };
  // Never copy a folder into itself or into a folder inside it.
  const inside = new Set();
  if (target.id) { let cur = target.id; const seen = new Set(); while (cur && !seen.has(cur)) { seen.add(cur); inside.add(cur); const p = await db.get(`SELECT parent_id FROM folders WHERE id=$1`, [cur]); cur = p ? p.parent_id : null; } }
  const copyFolder = async (src, dest) => {
    const name = await freeFolderName(clientId, dest.id, src.name);
    const drive = await createFolder(name, dest.driveId);
    let row;
    try {
      row = (await db.run(`INSERT INTO folders(client_id,parent_id,name,sort_order,drive_id,staff_only) VALUES($1,$2,$3,(SELECT COALESCE(MAX(sort_order),0)+1 FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2),$4,$5) RETURNING id`, [clientId, dest.id, name, drive.id, !!src.staff_only])).rows[0];
    } catch (e) { try { await deleteFile(drive.id); } catch (_) {} throw e; }
    copiedFolders++;
    const here = { id: row.id, driveId: drive.id, name };
    for (const f of await db.all(`SELECT id,name,stored,size,mime FROM files WHERE folder_id=$1 AND inbox=0 ORDER BY id`, [src.id])) await copyOne(f, here);
    for (const sub of await db.all(`SELECT id,name,staff_only FROM folders WHERE parent_id=$1 ORDER BY sort_order,id`, [src.id])) await copyFolder(sub, here);
  };
  if (fileIds.length) {
    const files = await db.all(`SELECT id,client_id,name,stored,size,mime FROM files WHERE id=ANY($1::int[])`, [fileIds]);
    for (const id of fileIds) if (!files.some((f) => f.id === id)) failed.push({ id, error: 'not_found' });
    for (const f of files) { if (!(await mayRead(f.client_id))) { failed.push({ id: f.id, error: 'permission_denied' }); continue; } await copyOne(f, target); }
  }
  if (folderIds.length) {
    const folders = await db.all(`SELECT id,client_id,name,staff_only FROM folders WHERE id=ANY($1::int[])`, [folderIds]);
    for (const id of folderIds) if (!folders.some((f) => f.id === id)) failed.push({ folder_id: id, error: 'not_found' });
    for (const fo of folders) {
      if (!(await mayRead(fo.client_id))) { failed.push({ folder_id: fo.id, error: 'permission_denied' }); continue; }
      if (fo.client_id === clientId && inside.size && (await (async () => { const sub = new Set([fo.id]); let grew = true; while (grew) { grew = false; for (const r of await db.all(`SELECT id FROM folders WHERE parent_id=ANY($1::int[])`, [[...sub]])) if (!sub.has(r.id)) { sub.add(r.id); grew = true; } } return [...inside].some((x) => sub.has(x)); })())) { failed.push({ folder_id: fo.id, error: 'copy_into_itself' }); continue; }
      try { await copyFolder(fo, target); } catch (e) { console.error('[copy] folder', fo.id, e.message); failed.push({ folder_id: fo.id, error: driveErrorCode(e) || 'copy_failed' }); }
    }
  }
  await audit(req, 'files_copied', 'client', clientId, { folder_id: folderId, files: copiedFiles, folders: copiedFolders, failed: failed.length });
  res.json({ ok: true, files: copiedFiles, folders: copiedFolders, failed });
});

app.delete('/api/admin/files/:id', requireAdmin, async (req, res) => {
  const existingForPerm = await db.get(`SELECT client_id FROM files WHERE id=$1`, [req.params.id]);
  if (!existingForPerm) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'delete_files', existingForPerm.client_id))) return res.status(403).json({ error: 'permission_denied' });
  const ok = await deleteFileRow(req.params.id);
  if (!ok) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

app.get('/api/admin/inbox', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const scopeIds = await adminScopeIds(req); // only the taxpayers this employee is assigned
  const items = await db.all(`
    SELECT f.id, f.name, f.size, f.mime, f.note, f.created_at, f.is_read,
           c.id AS client_id, c.name AS sender_name, c.email AS sender_email, c.phone AS sender_phone,
           EXISTS (SELECT 1 FROM file_notes fn WHERE fn.file_id=f.id AND NOT EXISTS (SELECT 1 FROM file_note_reads fr WHERE fr.note_id=fn.id AND fr.admin_id=$1)) AS has_unread_note
    FROM files f
    JOIN users c ON c.id = f.client_id
    WHERE f.inbox = 1 AND ($2::int[] IS NULL OR f.client_id = ANY($2::int[]))
    ORDER BY f.created_at DESC
  `, [req.user.id, scopeIds]);
  await db.run(`UPDATE files SET is_read=1 WHERE inbox=1 AND is_read=0 AND ($1::int[] IS NULL OR client_id = ANY($1::int[]))`, [scopeIds]);
  res.json({ inbox: items });
});

app.post('/api/admin/inbox/:id/file', requireAdmin, async (req, res) => {
  const inboxForPerm = await db.get(`SELECT client_id FROM files WHERE id=$1 AND inbox=1`, [req.params.id]);
  if (!inboxForPerm) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'upload_files', inboxForPerm.client_id))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const f = await db.get(`SELECT id FROM files WHERE id=$1 AND inbox=1`, [id]);
  if (!f) return res.status(404).json({ error: 'not_found' });

  const folder = U.sanitizeFolder((req.body && req.body.folder) || '');
  await db.run(`UPDATE files SET inbox=0, folder=$1, is_read=1 WHERE id=$2`, [folder, id]);
  res.json({ ok: true });
});

app.get('/api/admin/files', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const { q = '', client_id = '' } = req.query || {};
  let sql = `
    SELECT f.id, f.name, f.size, f.mime, f.folder, f.folder_id, f.created_at, f.client_id, c.name AS client_name,
           EXISTS (SELECT 1 FROM file_notes fn WHERE fn.file_id=f.id AND NOT EXISTS (SELECT 1 FROM file_note_reads fr WHERE fr.note_id=fn.id AND fr.admin_id=$1)) AS has_unread_note
    FROM files f
    JOIN users c ON c.id = f.client_id
    WHERE f.inbox = 0
  `;
  const params = [req.user.id];
  const scopeIds = await adminScopeIds(req);
  if (scopeIds) {
    params.push(scopeIds);
    sql += ` AND f.client_id = ANY($${params.length}::int[])`;
  }
  if (client_id) {
    params.push(parseInt(client_id, 10));
    sql += ` AND f.client_id = $${params.length}`;
  }
  // Multi-word "AND" search: every word must appear somewhere across the file
  // name, folder, client name, or file notes, in any order.
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  for (const w of words) {
    params.push(`%${w}%`);
    const p = `$${params.length}`;
    sql += ` AND (lower(f.name) LIKE ${p} OR lower(f.folder) LIKE ${p} OR lower(c.name) LIKE ${p} OR lower(c.name_ar) LIKE ${p}
      OR EXISTS (SELECT 1 FROM file_notes fn2 WHERE fn2.file_id=f.id AND lower(fn2.note) LIKE ${p}))`;
  }
  sql += ` ORDER BY f.created_at DESC LIMIT 2000`;

  const files = await db.all(sql, params);
  res.json({ files });
});


/* -------------------------- admin management / permissions ------------------- */
app.get('/api/admin/profile', requireAdmin, async (req, res) => {
  res.json({ admin: pubUser(req.user), ...(await getAdminProfile(db, req.user.id)) });
});

app.get('/api/admin/admins', requireAdmin, async (req, res) => {
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({ error: 'owner_only' });
  const admins = await db.all(`SELECT id,name,name_ar,email,phone,active,is_owner,created_at FROM users WHERE role='admin' ORDER BY is_owner DESC,id ASC`);
  for (const a of admins) {
    a.permissions = (await db.all(`SELECT permission_key, starts_at, expires_at FROM admin_permissions WHERE admin_id=$1 ORDER BY permission_key`, [a.id]));
    a.client_access = (await db.all(`SELECT aca.client_id, u.name, u.name_ar, aca.starts_at, aca.expires_at FROM admin_client_access aca JOIN users u ON u.id=aca.client_id WHERE aca.admin_id=$1 ORDER BY u.name`, [a.id]));
  }
  res.json({ admins, permissions: PERMISSIONS });
});

app.post('/api/admin/admins', requireAdmin, async (req, res) => {
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({ error: 'owner_only' });
  const b=req.body||{}; const name=U.sanitizeName(b.name,120), name_ar=U.sanitizeName(b.name_ar||'',120);
  const email=String(b.email||'').trim().toLowerCase(), phone=U.normalizePhone(b.phone||'');
  if(!name || !U.validEmail(email) || phone.length<8) return res.status(400).json({error:'invalid_data'});
  const dup=await db.get(`SELECT id FROM users WHERE lower(email)=$1 OR phone=$2`,[email,phone]);
  if(dup) return res.status(409).json({error:'email_or_phone_exists'});
  const pw=b.password?String(b.password):U.tempPassword();
  const r=await db.run(`INSERT INTO users(role,name,name_ar,email,phone,password_hash,must_change,active,is_owner) VALUES('admin',$1,$2,$3,$4,$5,1,1,0) RETURNING id`,[name,name_ar,email,phone,bcrypt.hashSync(pw,10)]);
  const id=r.rows[0].id; await audit(req,'admin_created','user',id,{name,email});
  res.json({ok:true,id,initial_password:pw});
});

// Two accounts for the same employee: merge one into the other (owner only). Nothing is deleted;
// every merge can be undone from the list.
app.get('/api/admin/admins/merge-preview', requireAdmin, async (req, res) => {
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({ error: 'owner_only' });
  const keep = parseInt(req.query.keep, 10), from = parseInt(req.query.from, 10);
  if (!keep || !from) return res.status(400).json({ error: 'invalid_data' });
  const r = await StaffMerge.preview(db, keep, from);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json(r);
});

app.post('/api/admin/admins/merge', requireAdmin, async (req, res) => {
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({ error: 'owner_only' });
  const b = req.body || {};
  const keep = parseInt(b.keep, 10), from = parseInt(b.from, 10), name = U.sanitizeName(b.name || '', 120);
  if (!keep || !from || !name) return res.status(400).json({ error: 'invalid_data' });
  try {
    const r = await StaffMerge.merge(db, keep, from, { name, password_from: b.password_from, perms_from: b.perms_from, login_from: b.login_from }, req.user.id);
    if (r.error) return res.status(400).json({ error: r.error });
    await audit(req, 'admins_merged', 'user', keep, { from, merge_id: r.merge_id, moved_rows: r.moved_rows });
    res.json(r);
  } catch (e) { console.error('[staff-merge]', e.message); res.status(500).json({ error: 'server_error' }); }
});

app.get('/api/admin/admins/merges', requireAdmin, async (req, res) => {
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({ error: 'owner_only' });
  res.json({ merges: await StaffMerge.list(db) });
});

app.post('/api/admin/admins/merges/:id/undo', requireAdmin, async (req, res) => {
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({ error: 'owner_only' });
  const id = parseInt(req.params.id, 10);
  try {
    const r = await StaffMerge.undo(db, id, req.user.id);
    if (r.error) return res.status(400).json({ error: r.error });
    await audit(req, 'admins_merge_undone', 'user', null, { merge_id: id });
    res.json(r);
  } catch (e) { console.error('[staff-merge]', e.message); res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/admin/admins/:id', requireAdmin, async (req,res)=>{
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({error:'owner_only'});
  const id=parseInt(req.params.id,10); const a=await db.get(`SELECT * FROM users WHERE id=$1 AND role='admin'`,[id]);
  if(!a) return res.status(404).json({error:'not_found'}); if(a.is_owner) return res.status(400).json({error:'owner_locked'});
  const b=req.body||{}; const name=b.name!==undefined?U.sanitizeName(b.name,120):a.name; const name_ar=b.name_ar!==undefined?U.sanitizeName(b.name_ar,120):a.name_ar;
  const email=b.email!==undefined?String(b.email).trim().toLowerCase():a.email; const phone=b.phone!==undefined?U.normalizePhone(b.phone):a.phone; const active=b.active!==undefined?(b.active?1:0):a.active;
  if(!name||!U.validEmail(email)||phone.length<8)return res.status(400).json({error:'invalid_data'});
  const dup=await db.get(`SELECT id FROM users WHERE (lower(email)=$1 OR phone=$2) AND id<>$3`,[email,phone,id]); if(dup)return res.status(409).json({error:'conflict'});
  await db.run(`UPDATE users SET name=$1,name_ar=$2,email=$3,phone=$4,active=$5 WHERE id=$6`,[name,name_ar,email,phone,active,id]);
  if(b.password){ await db.run(`UPDATE users SET password_hash=$1,must_change=1 WHERE id=$2`,[bcrypt.hashSync(String(b.password),10),id]); }
  await audit(req,'admin_updated','user',id,{active}); res.json({ok:true});
});

app.delete('/api/admin/admins/:id', requireAdmin, async (req,res)=>{
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({error:'owner_only'});
  const id=parseInt(req.params.id,10); const a=await db.get(`SELECT id,is_owner FROM users WHERE id=$1 AND role='admin'`,[id]);
  if(!a) return res.status(404).json({error:'not_found'}); if(a.is_owner || id===req.user.id)return res.status(400).json({error:'owner_locked'});
  await db.run(`DELETE FROM users WHERE id=$1`,[id]); await audit(req,'admin_deleted','user',id); res.json({ok:true});
});

app.put('/api/admin/admins/:id/permissions', requireAdmin, async (req,res)=>{
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({error:'owner_only'});
  const id=parseInt(req.params.id,10); const target=await db.get(`SELECT id,is_owner FROM users WHERE id=$1 AND role='admin'`,[id]);
  if(!target)return res.status(404).json({error:'not_found'}); if(target.is_owner)return res.status(400).json({error:'owner_locked'});
  const allowed=new Set(PERMISSIONS.map(p=>p.key)); const items=Array.isArray(req.body?.permissions)?req.body.permissions:[];
  await db.transaction(async tx=>{ await tx.query(`DELETE FROM admin_permissions WHERE admin_id=$1`,[id]); for(const x of items){ if(!allowed.has(x.permission_key))continue; const starts=x.starts_at?new Date(x.starts_at):new Date(); const expires=x.expires_at?new Date(x.expires_at):null; if(expires && Number.isNaN(expires.getTime()))continue; await tx.query(`INSERT INTO admin_permissions(admin_id,permission_key,granted_by,starts_at,expires_at) VALUES($1,$2,$3,$4,$5)`,[id,x.permission_key,req.user.id,starts,expires]); }});
  await audit(req,'admin_permissions_changed','user',id,{permissions:items}); res.json({ok:true});
});

app.put('/api/admin/admins/:id/client-access', requireAdmin, async (req,res)=>{
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({error:'owner_only'});
  const id=parseInt(req.params.id,10); const target=await db.get(`SELECT id,is_owner FROM users WHERE id=$1 AND role='admin'`,[id]);
  if(!target)return res.status(404).json({error:'not_found'}); if(target.is_owner)return res.status(400).json({error:'owner_locked'});
  const items=Array.isArray(req.body?.clients)?req.body.clients:[];
  await db.transaction(async tx=>{ await tx.query(`DELETE FROM admin_client_access WHERE admin_id=$1`,[id]); for(const x of items){ const cid=parseInt(x.client_id,10); if(!cid)continue; const c=await tx.query(`SELECT id FROM users WHERE id=$1 AND role='client'`,[cid]); if(!c.rows.length)continue; const starts=x.starts_at?new Date(x.starts_at):new Date(); const expires=x.expires_at?new Date(x.expires_at):null; if(expires && Number.isNaN(expires.getTime()))continue; await tx.query(`INSERT INTO admin_client_access(admin_id,client_id,granted_by,starts_at,expires_at) VALUES($1,$2,$3,$4,$5)`,[id,cid,req.user.id,starts,expires]); }});
  await audit(req,'admin_client_access_changed','user',id,{clients:items}); res.json({ok:true});
});

app.get('/api/admin/audit', requireAdmin, async (req,res)=>{
  if (!(await isOwner(db, req.user.id)) && !(await hasPermission(db, req.user.id,'settings'))) return res.status(403).json({error:'permission_denied'});
  const rows=await db.all(`SELECT a.*,u.name AS actor_name FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id WHERE a.action <> ALL($1::text[]) ORDER BY a.created_at DESC LIMIT 500`, [OPEN_ACTIONS]); res.json({logs:rows});
});

/* ------------------------- client folder visibility ------------------------- */
app.get('/api/admin/clients/:id/folder-visibility', requireAdmin, async (req,res)=>{
  const cid=parseInt(req.params.id,10);
  if (!(await requirePermission(req,res,'manage_clients',cid)) && !(await requirePermission(req,res,'manage_folders',cid))) return res.status(403).json({error:'permission_denied'});
  const client=await db.get(`SELECT id,name,name_ar FROM users WHERE id=$1 AND role='client'`,[cid]);
  if(!client)return res.status(404).json({error:'not_found'});
  const folders=await db.all(`
    SELECT f.id,f.parent_id,f.name,f.sort_order,COUNT(fi.id)::int AS file_count,
           EXISTS(SELECT 1 FROM client_folder_access cfa WHERE cfa.client_id=$1 AND cfa.folder_id=f.id) AS selected
    FROM folders f LEFT JOIN files fi ON fi.folder_id=f.id
    WHERE f.client_id=$1
    GROUP BY f.id
    ORDER BY f.parent_id NULLS FIRST,f.sort_order,f.name`,[cid]);
  const count=await db.get(`SELECT COUNT(*)::int AS n FROM client_folder_access WHERE client_id=$1`,[cid]);
  res.json({client,restricted:count.n>0,folders});
});

app.put('/api/admin/clients/:id/folder-visibility', requireAdmin, async (req,res)=>{
  const cid=parseInt(req.params.id,10);
  if (!(await requirePermission(req,res,'manage_clients',cid)) && !(await requirePermission(req,res,'manage_folders',cid))) return res.status(403).json({error:'permission_denied'});
  const client=await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`,[cid]);
  if(!client)return res.status(404).json({error:'not_found'});
  const restricted=!!req.body?.restricted;
  const ids=[...new Set((Array.isArray(req.body?.folder_ids)?req.body.folder_ids:[]).map(x=>parseInt(x,10)).filter(Number.isInteger))];
  const valid=ids.length?await db.all(`SELECT id FROM folders WHERE client_id=$1 AND id=ANY($2::int[])`,[cid,ids]):[];
  if(valid.length!==ids.length)return res.status(400).json({error:'invalid_folder'});
  await db.transaction(async tx=>{
    await tx.query(`DELETE FROM client_folder_access WHERE client_id=$1`,[cid]);
    if(restricted && ids.length){
      for(const folderId of ids){
        await tx.query(`INSERT INTO client_folder_access(client_id,folder_id,granted_by) VALUES($1,$2,$3)`,[cid,folderId,req.user.id]);
      }
    }
  });
  await audit(req,'client_folder_visibility_changed','client',cid,{restricted,folder_ids:ids});
  res.json({ok:true,restricted,folder_ids:ids});
});

/* -------------------------------- folders ----------------------------------- */

app.post('/api/admin/clients/:id/folder-upload', requireAdmin, withUploadSingle, async (req,res)=>{
  const cid=parseInt(req.params.id,10);
  if(!(await requirePermission(req,res,'upload_files',cid)))return res.status(403).json({error:'permission_denied'});
  if(!req.file)return res.status(400).json({error:'no_file'});
  const baseParent=req.body?.parent_id?parseInt(req.body.parent_id,10):null;
  const relative=String(req.body?.relative_path||req.file.originalname||'').replaceAll('\\','/').replace(/^\/+|\/+$/g,'');
  const parts=relative.split('/').filter(Boolean);
  const fileName=U.sanitizeFilename(U.latinFix(parts.pop()||req.file.originalname));
  const folderPath=parts.join('/');
  const target=await ensureFolderPath(cid,baseParent,folderPath);
  const uploaded=await uploadFile({...req.file,originalname:fileName},target.driveId);
  const r=await db.run(`INSERT INTO files (client_id,sender_id,inbox,name,stored,size,mime,folder,folder_id,note,is_read) VALUES($1,$2,0,$3,$4,$5,$6,$7,$8,'',0) RETURNING id`,[cid,req.user.id,fileName,uploaded.stored,req.file.size||0,req.file.mimetype||'',folderPath ? parts[parts.length-1] || '' : '',target.folderId||null]);
  await numberUpload(r.rows[0].id);
  await recordTiming(req, [r.rows[0].id]);
  await audit(req,'folder_file_uploaded','client',cid,{file_id:r.rows[0].id,relative_path:relative});
  res.json({ok:true,file_id:r.rows[0].id,relative_path:relative});
});

app.get('/api/admin/folders/:id/download', requireAdmin, async (req,res)=>{
  const id=parseInt(req.params.id,10); const folder=await db.get(`SELECT * FROM folders WHERE id=$1`,[id]);
  if(!folder)return res.status(404).json({error:'not_found'});
  if(!(await requirePermission(req,res,'view_files',folder.client_id)))return res.status(403).json({error:'permission_denied'});
  const data=await getFolderZipEntries(id,folder.client_id); if(!data)return res.status(404).json({error:'not_found'});
  if(!data.entries.length)return res.status(400).json({error:'folder_empty'});
  await audit(req,'files_downloaded','client',folder.client_id,{count:data.entries.filter(e=>!e.directory).length}); await sendZip(res,data.entries,folder.name);
});

app.get('/api/admin/folders/download-selected', requireAdmin, async (req,res)=>{
  let ids=[]; try{ids=JSON.parse(String(req.query.ids||'[]'));}catch(_){return res.status(400).json({error:'invalid_ids'});}
  ids=[...new Set((Array.isArray(ids)?ids:[]).map(Number).filter(Number.isInteger))].slice(0,50); if(!ids.length)return res.status(400).json({error:'invalid_ids'});
  const all=[]; let cid=null; for(const id of ids){const f=await db.get(`SELECT id,client_id,name FROM folders WHERE id=$1`,[id]); if(!f)continue; cid=f.client_id; if(!(await requirePermission(req,res,'view_files',f.client_id)))return res.status(403).json({error:'permission_denied'}); const data=await getFolderZipEntries(id,f.client_id); if(data)all.push(...data.entries.map(x=>({...x,path:`${f.name}/${x.path}`})));}
  if(!all.length)return res.status(400).json({error:'folder_empty'}); await audit(req,'files_downloaded','client',cid,{count:all.filter(e=>!e.directory).length}); await sendZip(res,all,'selected-folders');
});

// Combined bulk download for the per-client folder browser, where an admin can
// select both files and subfolders at once (mirrors /api/client/download-selected).
app.get('/api/admin/download-selected', requireAdmin, async (req,res)=>{
  let folderIds=[],fileIds=[]; try{folderIds=JSON.parse(String(req.query.folder_ids||'[]'));fileIds=JSON.parse(String(req.query.file_ids||'[]'));}catch(_){return res.status(400).json({error:'invalid_ids'});}
  folderIds=[...new Set((Array.isArray(folderIds)?folderIds:[]).map(Number).filter(Number.isInteger))].slice(0,50);
  fileIds=[...new Set((Array.isArray(fileIds)?fileIds:[]).map(Number).filter(Number.isInteger))].slice(0,100);
  if(!folderIds.length && !fileIds.length) return res.status(400).json({error:'invalid_ids'});
  const entries=[]; let cid=null;
  for(const id of folderIds){const f=await db.get(`SELECT id,client_id,name FROM folders WHERE id=$1`,[id]); if(!f)continue; cid=f.client_id; if(!(await requirePermission(req,res,'view_files',f.client_id)))return res.status(403).json({error:'permission_denied'}); const data=await getFolderZipEntries(id,f.client_id); if(data)entries.push(...data.entries.map(x=>({...x,path:`${f.name}/${x.path}`})));}
  for(const id of fileIds){const f=await db.get(`SELECT id,client_id,name,stored,created_at FROM files WHERE id=$1`,[id]); if(!f)continue; cid=f.client_id; if(!(await requirePermission(req,res,'view_files',f.client_id)))return res.status(403).json({error:'permission_denied'}); entries.push({...f,path:f.name});}
  if(!entries.length)return res.status(400).json({error:'nothing_selected'}); await audit(req,'files_downloaded','client',cid,{count:entries.filter(e=>!e.directory).length}); await sendZip(res,entries,'selected-items');
});


app.get('/api/client/download-selected', requireAuth, async (req,res)=>{
  if(req.user.role!=='client')return res.status(403).json({error:'not_allowed'});
  let folderIds=[],fileIds=[]; try{folderIds=JSON.parse(String(req.query.folder_ids||'[]'));fileIds=JSON.parse(String(req.query.file_ids||'[]'));}catch(_){return res.status(400).json({error:'invalid_ids'});}
  folderIds=[...new Set((Array.isArray(folderIds)?folderIds:[]).map(Number).filter(Number.isInteger))].slice(0,50); fileIds=[...new Set((Array.isArray(fileIds)?fileIds:[]).map(Number).filter(Number.isInteger))].slice(0,100);
  const canSee=await clientFolderFilter(req.user.id);
  const entries=[]; for(const id of folderIds){const data=canSee(id)?await getFolderZipEntries(id,req.user.id,canSee):null;if(data)entries.push(...data.entries.map(x=>({...x,path:`${data.root.name}/${x.path}`})));}
  if(fileIds.length){const rows=(await db.all(`SELECT id,name,stored,created_at,folder_id FROM files WHERE client_id=$1 AND inbox=0 AND id=ANY($2::int[])`,[req.user.id,fileIds])).filter(f=>canSee(f.folder_id));entries.push(...rows.map(f=>({...f,path:f.name})));}
  if(!entries.length)return res.status(404).json({error:'not_found'}); await sendZip(res,entries,'selected-items');
});

app.get('/api/folder/:id/download', requireAuth, async (req,res)=>{
  const id=parseInt(req.params.id,10); const folder=await db.get(`SELECT * FROM folders WHERE id=$1`,[id]); if(!folder)return res.status(404).json({error:'not_found'});
  if(req.user.role==='admin'){if(!(await can(db,req.user,'view_files',folder.client_id)))return res.status(403).json({error:'not_allowed'});} else if(folder.client_id!==req.user.id) return res.status(403).json({error:'not_allowed'});
  const canSee=req.user.role==='admin'?undefined:await clientFolderFilter(folder.client_id); if(canSee&&!canSee(id))return res.status(403).json({error:'not_allowed'});
  const data=await getFolderZipEntries(id,folder.client_id,canSee); if(!data)return res.status(404).json({error:'not_found'}); if(!data.entries.length)return res.status(400).json({error:'folder_empty'}); if(req.user.role==='admin')await audit(req,'files_downloaded','client',folder.client_id,{count:data.entries.filter(e=>!e.directory).length}); await sendZip(res,data.entries,folder.name);
});

app.get('/api/admin/files/download-selected', requireAdmin, async (req,res)=>{
  let ids=[]; try{ids=JSON.parse(String(req.query.ids||'[]'));}catch(_){return res.status(400).json({error:'invalid_ids'});}
  ids=[...new Set((Array.isArray(ids)?ids:[]).map(Number).filter(Number.isInteger))].slice(0,100); if(!ids.length)return res.status(400).json({error:'invalid_ids'});
  const rows=[]; let cid=null; for(const id of ids){const f=await db.get(`SELECT id,client_id,name,stored,created_at FROM files WHERE id=$1`,[id]); if(!f)continue; cid=f.client_id; if(!(await requirePermission(req,res,'view_files',f.client_id)))return res.status(403).json({error:'permission_denied'}); rows.push({...f,path:f.name});}
  if(!rows.length)return res.status(404).json({error:'not_found'}); await audit(req,'files_downloaded','client',cid,{count:rows.length}); await sendZip(res,rows,'selected-files');
});

app.get('/api/admin/clients/:id/folders', requireAdmin, async (req,res)=>{
  const cid=parseInt(req.params.id,10); if(!(await requirePermission(req,res,'view_files',cid)))return res.status(403).json({error:'permission_denied'});
  const folders=await db.all(`WITH RECURSIVE folder_tree AS (
       SELECT id,client_id,parent_id,name,sort_order,drive_id,name::text AS folder_path,ARRAY[sort_order,id]::int[] AS order_path
       FROM folders WHERE client_id=$1 AND parent_id IS NULL
       UNION ALL
       SELECT f.id,f.client_id,f.parent_id,f.name,f.sort_order,f.drive_id,(ft.folder_path || ' / ' || f.name) AS folder_path,ft.order_path || ARRAY[f.sort_order,f.id]::int[]
       FROM folders f JOIN folder_tree ft ON f.parent_id=ft.id WHERE f.client_id=$1
     )
     SELECT ft.id,ft.client_id,ft.parent_id,ft.name,ft.sort_order,ft.drive_id,ft.folder_path,(SELECT x.staff_only FROM folders x WHERE x.id=ft.id) AS staff_only,COUNT(fi.id)::int AS file_count
     FROM folder_tree ft LEFT JOIN files fi ON fi.folder_id=ft.id GROUP BY ft.id,ft.client_id,ft.parent_id,ft.name,ft.sort_order,ft.drive_id,ft.folder_path,ft.order_path
     ORDER BY ft.order_path`,[cid]); res.json({folders});
});
app.post('/api/admin/clients/:id/folders', requireAdmin, async (req,res)=>{
  const cid=parseInt(req.params.id,10); if(!(await requirePermission(req,res,'manage_folders',cid)))return res.status(403).json({error:'permission_denied'});
  const name=U.sanitizeName(req.body?.name||'',120); const parentId=req.body?.parent_id?parseInt(req.body.parent_id,10):null; if(!name)return res.status(400).json({error:'invalid_data'});
  let parentDrive=process.env.GOOGLE_DRIVE_FOLDER_ID; if(parentId){const p=await db.get(`SELECT drive_id FROM folders WHERE id=$1 AND client_id=$2`,[parentId,cid]);if(!p)return res.status(400).json({error:'invalid_parent'});parentDrive=p.drive_id;}
  const existing=await db.get(`SELECT id FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND name=$3 LIMIT 1`,[cid,parentId,name]);
  if(existing)return res.status(409).json({error:'folder_exists'});
  const drive=await createFolder(name,parentDrive);
  try {
    const r=await db.run(`INSERT INTO folders(client_id,parent_id,name,sort_order,drive_id) VALUES($1,$2,$3,(SELECT COALESCE(MAX(sort_order),0)+1 FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2),$4) RETURNING id`,[cid,parentId,name,drive.id]);
    await audit(req,'folder_created','folder',r.rows[0].id,{client_id:cid,name});
    res.json({ok:true,folder:{id:r.rows[0].id,name,parent_id:parentId,drive_id:drive.id,file_count:0}});
  } catch(e) {
    try { await deleteFile(drive.id); } catch(cleanErr) { console.error('[Drive] cleanup after folder insert failure:', cleanErr.message); }
    if(e.code==='23505') return res.status(409).json({error:'folder_exists'});
    throw e;
  }
});
app.put('/api/admin/folders/reorder', requireAdmin, async (req,res)=>{
  const items=Array.isArray(req.body?.items)?req.body.items:[];
  if (!items.length) return res.json({ok:true});
  const clean=[];
  for(const x of items){
    const id=Number(x.id), order=Number(x.sort_order);
    if(!Number.isInteger(id) || id<=0 || !Number.isFinite(order)) return res.status(400).json({error:'invalid_id'});
    const f=await db.get(`SELECT client_id,parent_id FROM folders WHERE id=$1`,[id]);
    if(!f)return res.status(404).json({error:'not_found'});
    if(!(await requirePermission(req,res,'manage_folders',f.client_id)))return res.status(403).json({error:'permission_denied'});
    clean.push({id,order,parent_id:f.parent_id});
  }
  const parentKey=clean[0]?.parent_id ?? null;
  if(clean.some(x => (x.parent_id ?? null) !== parentKey)) return res.status(400).json({error:'invalid_order'});
  await db.transaction(async tx=>{ for(const x of clean) await tx.query(`UPDATE folders SET sort_order=$1,updated_at=NOW() WHERE id=$2`,[x.order,x.id]); });
  await audit(req,'folders_reordered','folder',null,{items:clean.map(x=>({id:x.id,sort_order:x.order}))});
  res.json({ok:true});
});

app.put('/api/admin/folders/:id', requireAdmin, async (req,res)=>{
  const id=parseInt(req.params.id,10); const f=await db.get(`SELECT * FROM folders WHERE id=$1`,[id]); if(!f)return res.status(404).json({error:'not_found'}); if(!(await requirePermission(req,res,'manage_folders',f.client_id)))return res.status(403).json({error:'permission_denied'});
  const name=U.sanitizeName(req.body?.name||'',120);
  if(!name)return res.status(400).json({error:'invalid_data'});
  const duplicate=await db.get(`SELECT id FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND name=$3 AND id<>$4 LIMIT 1`,[f.client_id,f.parent_id,name,id]);
  if(duplicate)return res.status(409).json({error:'folder_exists'});
  await renameFolder(f.drive_id,name);
  try { await db.run(`UPDATE folders SET name=$1,updated_at=NOW() WHERE id=$2`,[name,id]); } catch(e) { if(e.code==='23505')return res.status(409).json({error:'folder_exists'}); throw e; }
  await audit(req,'folder_renamed','folder',id,{name}); res.json({ok:true});
});
app.delete('/api/admin/folders/:id', requireAdmin, async (req,res)=>{
  const id=parseInt(req.params.id,10);
  const f=await db.get(`SELECT * FROM folders WHERE id=$1`,[id]);
  if(!f)return res.status(404).json({error:'not_found'});
  if(!(await requirePermission(req,res,'manage_folders',f.client_id)))return res.status(403).json({error:'permission_denied'});
  const child=await db.get(`SELECT id FROM folders WHERE parent_id=$1 LIMIT 1`,[id]);
  const file=await db.get(`SELECT id FROM files WHERE folder_id=$1 LIMIT 1`,[id]);
  if(child||file)return res.status(400).json({error:'folder_not_empty'});
  try {
    await deleteFile(f.drive_id);
  } catch (e) {
    console.error('[Drive] folder delete failed:', e.message);
    return res.status(502).json({error:'folder_drive_delete_failed'});
  }
  await db.run(`DELETE FROM folders WHERE id=$1`,[id]);
  await audit(req,'folder_deleted','folder',id,{client_id:f.client_id});
  res.json({ok:true});
});

app.put('/api/admin/folders/:id/move', requireAdmin, async (req,res)=>{
  const id=parseInt(req.params.id,10); const f=await db.get(`SELECT * FROM folders WHERE id=$1`,[id]); if(!f)return res.status(404).json({error:'not_found'}); if(!(await requirePermission(req,res,'manage_folders',f.client_id)))return res.status(403).json({error:'permission_denied'});
  const parentId=req.body?.parent_id?parseInt(req.body.parent_id,10):null; if(parentId===id)return res.status(400).json({error:'invalid_parent'});
  if(parentId){const p=await db.get(`SELECT * FROM folders WHERE id=$1 AND client_id=$2`,[parentId,f.client_id]);if(!p)return res.status(400).json({error:'invalid_parent'}); let cursor=p; while(cursor?.parent_id){if(cursor.parent_id===id)return res.status(400).json({error:'invalid_parent'});cursor=await db.get(`SELECT id,parent_id FROM folders WHERE id=$1`,[cursor.parent_id]);}}
  const duplicate=await db.get(`SELECT id FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND name=$3 AND id<>$4 LIMIT 1`,[f.client_id,parentId,f.name,id]);
  if(duplicate)return res.status(409).json({error:'folder_exists'});
  let driveParent=process.env.GOOGLE_DRIVE_FOLDER_ID; if(parentId){driveParent=(await db.get(`SELECT drive_id FROM folders WHERE id=$1`,[parentId])).drive_id;}
  await moveFolder(f.drive_id,driveParent);
  await db.run(`UPDATE folders SET parent_id=$1,sort_order=(SELECT COALESCE(MAX(sort_order),0)+1 FROM folders WHERE client_id=$2 AND parent_id IS NOT DISTINCT FROM $1),updated_at=NOW() WHERE id=$3`,[parentId,f.client_id,id]); await audit(req,'folder_moved','folder',id,{parent_id:parentId}); res.json({ok:true});
});
app.post('/api/admin/inbox/discard-all', requireAdmin, async (req,res)=>{
  if(!(await requirePermission(req,res,'delete_files')))return res.status(403).json({error:'permission_denied'});
  const scopeIds=await adminScopeIds(req); // an employee empties only their own taxpayers' inbox
  const rows=await db.all(`SELECT id,stored FROM files WHERE inbox=1 AND ($1::int[] IS NULL OR client_id = ANY($1::int[]))`,[scopeIds]); for(const f of rows){try{await deleteFile(f.stored);}catch(e){console.error('[Drive] discard-all',e.message);}}
  await db.run(`DELETE FROM files WHERE inbox=1 AND id = ANY($1::int[])`,[rows.map(f=>f.id)]); await audit(req,'inbox_discard_all','inbox',null,{count:rows.length}); res.json({ok:true,count:rows.length});
});

/* -------------------------------- daily chat -------------------------------- */
function todayPortalDate(){ return `((m.created_at AT TIME ZONE 'Africa/Cairo')::date = (NOW() AT TIME ZONE 'Africa/Cairo')::date)`; }
app.get('/api/chat/:clientId', requireAuth, async (req,res)=>{
  const cid=parseInt(req.params.clientId,10); if(req.user.role==='client' && cid!==req.user.id)return res.status(403).json({error:'forbidden'});
  if(req.user.role==='admin' && !(await requirePermission(req,res,'chat',cid)))return res.status(403).json({error:'permission_denied'});
  const rows=await db.all(`SELECT m.id,m.client_id,m.sender_id,m.sender_role,m.message,m.created_at,u.name AS sender_name,u.name_ar AS sender_name_ar FROM chat_messages m LEFT JOIN users u ON u.id=m.sender_id WHERE m.client_id=$1 AND ${todayPortalDate()} ORDER BY m.created_at ASC`,[cid]); res.json({messages:rows});
});
app.post('/api/chat/:clientId', requireAuth, async (req,res)=>{
  const cid=parseInt(req.params.clientId,10); if(req.user.role==='client' && cid!==req.user.id)return res.status(403).json({error:'forbidden'}); if(req.user.role==='admin' && !(await requirePermission(req,res,'chat',cid)))return res.status(403).json({error:'permission_denied'});
  const message=U.sanitizeName(req.body?.message||'',1000); if(!message)return res.status(400).json({error:'empty_message'});
  const r=await db.run(`INSERT INTO chat_messages(client_id,sender_id,sender_role,message) VALUES($1,$2,$3,$4) RETURNING id,created_at`,[cid,req.user.id,req.user.role,message]); await audit(req,'chat_message','client',cid,{}); res.json({ok:true,message:{id:r.rows[0].id,created_at:r.rows[0].created_at}});
});

/* --------------------------- multi-company accounts --------------------------- */
// Managed by admins who can manage clients. A non-owner admin only sees and links
// companies inside their own client access.
async function adminClientScope(req) {
  if (await isOwner(db, req.user.id)) return null; // null = every client
  const rows = await db.all(`SELECT client_id FROM admin_client_access WHERE admin_id=$1 AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW())`, [req.user.id]);
  return new Set(rows.map((r) => r.client_id));
}
// The same scope as a plain list for SQL: null = every taxpayer (the owner).
const adminScopeIds = async (req) => { const s = await adminClientScope(req); return s ? [...s] : null; };
const inScope = (scope, ids) => !scope || ids.every((id) => scope.has(id));

async function cleanCompanyIds(raw) {
  const ids = [...new Set((Array.isArray(raw) ? raw : []).map((x) => parseInt(x, 10)).filter((x) => x > 0))];
  if (!ids.length) return [];
  const rows = await db.all(`SELECT id FROM users WHERE role='client' AND id=ANY($1::int[])`, [ids]);
  return rows.map((r) => r.id);
}

async function portfolioRow(id) {
  return db.get(`SELECT id, name, name_ar, email, phone, active, must_change, created_at FROM users WHERE id=$1 AND role='portfolio'`, [id]);
}
async function portfolioLinks(id) {
  return (await db.all(`SELECT client_id FROM portfolio_clients WHERE portfolio_id=$1`, [id])).map((r) => r.client_id);
}
async function setPortfolioLinks(id, clientIds) {
  await db.run(`DELETE FROM portfolio_clients WHERE portfolio_id=$1`, [id]);
  if (clientIds.length) await db.run(`INSERT INTO portfolio_clients(portfolio_id, client_id) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`, [id, clientIds]);
}

app.get('/api/admin/portfolios', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients'))) return res.status(403).json({ error: 'permission_denied' });
  const scope = await adminClientScope(req);
  const rows = await db.all(`SELECT id, name, name_ar, email, phone, active, must_change, created_at FROM users WHERE role='portfolio' ORDER BY name`);
  const links = await db.all(`SELECT p.portfolio_id, u.id, u.name, u.name_ar, u.active FROM portfolio_clients p JOIN users u ON u.id=p.client_id ORDER BY u.name`);
  const out = rows.map((r) => ({ ...r, companies: links.filter((l) => l.portfolio_id === r.id).map(({ portfolio_id, ...c }) => c) }))
    .filter((r) => inScope(scope, r.companies.map((c) => c.id)));
  res.json({ portfolios: out });
});

app.post('/api/admin/portfolios', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients'))) return res.status(403).json({ error: 'permission_denied' });
  const { name, name_ar = '', email, phone, password, client_ids } = req.body || {};
  const sName = U.sanitizeName(name, 120), sAr = U.sanitizeName(name_ar, 120);
  const sEmail = String(email || '').trim().toLowerCase(), sPhone = U.normalizePhone(phone);
  if (!sName || !U.validEmail(sEmail) || sPhone.length < 8) return res.status(400).json({ error: 'invalid_client_data' });
  const ids = await cleanCompanyIds(client_ids);
  if (!ids.length) return res.status(400).json({ error: 'pick_companies' });
  if (!inScope(await adminClientScope(req), ids)) return res.status(403).json({ error: 'permission_denied' });
  const dup = await db.get(`SELECT id FROM users WHERE lower(email)=$1 OR phone=$2`, [sEmail, sPhone]);
  if (dup) return res.status(409).json({ error: 'email_or_phone_exists' });
  if (password && String(password).length < 8) return res.status(400).json({ error: 'weak_password' });
  const tempPw = password ? String(password) : U.tempPassword();
  const r = await db.run(`INSERT INTO users (role, name, name_ar, email, phone, password_hash, must_change, active) VALUES ('portfolio',$1,$2,$3,$4,$5,1,1) RETURNING id`, [sName, sAr, sEmail, sPhone, bcrypt.hashSync(tempPw, 10)]);
  const id = r.rows[0].id;
  await setPortfolioLinks(id, ids);
  await audit(req, 'portfolio_created', 'portfolio', id, { companies: ids });
  res.json({ ok: true, id, initial_password: tempPw, generated_password: !password });
});

app.put('/api/admin/portfolios/:id', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients'))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const p = await portfolioRow(id); if (!p) return res.status(404).json({ error: 'not_found' });
  const scope = await adminClientScope(req);
  if (!inScope(scope, await portfolioLinks(id))) return res.status(403).json({ error: 'permission_denied' });
  const b = req.body || {};
  const sName = b.name !== undefined ? U.sanitizeName(b.name, 120) : p.name;
  const sAr = b.name_ar !== undefined ? U.sanitizeName(b.name_ar, 120) : p.name_ar;
  const sEmail = b.email !== undefined ? String(b.email).trim().toLowerCase() : p.email;
  const sPhone = b.phone !== undefined ? U.normalizePhone(b.phone) : p.phone;
  const sActive = b.active !== undefined ? (b.active ? 1 : 0) : p.active;
  if (!sName || !U.validEmail(sEmail) || sPhone.length < 8) return res.status(400).json({ error: 'invalid_data' });
  const dup = await db.get(`SELECT id FROM users WHERE (lower(email)=$1 OR phone=$2) AND id<>$3`, [sEmail, sPhone, id]);
  if (dup) return res.status(409).json({ error: 'email_or_phone_exists' });
  let ids = null;
  if (b.client_ids !== undefined) {
    ids = await cleanCompanyIds(b.client_ids);
    if (!ids.length) return res.status(400).json({ error: 'pick_companies' });
    if (!inScope(scope, ids)) return res.status(403).json({ error: 'permission_denied' });
  }
  if (b.password && String(b.password).length < 8) return res.status(400).json({ error: 'weak_password' });
  await db.run(`UPDATE users SET name=$1, name_ar=$2, email=$3, phone=$4, active=$5 WHERE id=$6`, [sName, sAr, sEmail, sPhone, sActive, id]);
  if (b.password) await db.run(`UPDATE users SET password_hash=$1, must_change=1 WHERE id=$2`, [bcrypt.hashSync(String(b.password), 10), id]);
  if (ids) await setPortfolioLinks(id, ids);
  await audit(req, 'portfolio_updated', 'portfolio', id, ids ? { companies: ids } : {});
  res.json({ ok: true });
});

app.post('/api/admin/portfolios/:id/reset', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients'))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const p = await portfolioRow(id); if (!p) return res.status(404).json({ error: 'not_found' });
  if (!inScope(await adminClientScope(req), await portfolioLinks(id))) return res.status(403).json({ error: 'permission_denied' });
  const temp = U.tempPassword();
  await db.run(`UPDATE users SET password_hash=$1, must_change=1 WHERE id=$2`, [bcrypt.hashSync(temp, 10), id]);
  await audit(req, 'portfolio_password_reset', 'portfolio', id, {});
  res.json({ ok: true, initial_password: temp });
});

app.delete('/api/admin/portfolios/:id', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_clients'))) return res.status(403).json({ error: 'permission_denied' });
  const id = parseInt(req.params.id, 10);
  const p = await portfolioRow(id); if (!p) return res.status(404).json({ error: 'not_found' });
  if (!inScope(await adminClientScope(req), await portfolioLinks(id))) return res.status(403).json({ error: 'permission_denied' });
  // Removes only the combined login; the companies and their own logins stay untouched.
  await db.run(`DELETE FROM users WHERE id=$1 AND role='portfolio'`, [id]);
  await audit(req, 'portfolio_deleted', 'portfolio', id, {});
  res.json({ ok: true });
});

/* ------------------------------ messages inbox ------------------------------ */
// Full message history for the office, unlike the client's view which resets daily.
// Scoped to the clients this admin may chat with.
async function chatScope(req) {
  if (!(await requirePermission(req, null, 'chat'))) return null;
  if (await isOwner(db, req.user.id)) return { sql: '', params: [] };
  return { sql: `AND m.client_id IN (SELECT client_id FROM admin_client_access WHERE admin_id=$1 AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW()))`, params: [req.user.id] };
}

app.get('/api/admin/messages/threads', requireAdmin, async (req, res) => {
  const scope = await chatScope(req); if (!scope) return res.status(403).json({ error: 'permission_denied' });
  const threads = await db.all(`
    SELECT u.id AS client_id, u.name, u.name_ar, u.email, u.phone,
           last.message AS last_message, last.sender_role AS last_sender_role, last.created_at AS last_at,
           (SELECT COUNT(*)::int FROM chat_messages x WHERE x.client_id=u.id AND x.sender_role='client' AND x.read_at IS NULL) AS unread
    FROM (SELECT DISTINCT m.client_id FROM chat_messages m WHERE TRUE ${scope.sql}) c
    JOIN users u ON u.id=c.client_id
    CROSS JOIN LATERAL (SELECT message, sender_role, created_at FROM chat_messages WHERE client_id=u.id ORDER BY created_at DESC, id DESC LIMIT 1) last
    ORDER BY last.created_at DESC`, scope.params);
  res.json({ threads });
});

// Lightweight poll for the badge and new-message notifications.
app.get('/api/admin/messages/poll', requireAdmin, async (req, res) => {
  const scope = await chatScope(req); if (!scope) return res.json({ unread: 0, latest_id: 0, new_messages: [] });
  const after = Math.max(0, parseInt(req.query.after, 10) || 0);
  const totals = await db.get(`SELECT COUNT(*) FILTER (WHERE m.read_at IS NULL)::int AS unread, COALESCE(MAX(m.id),0)::bigint AS latest_id FROM chat_messages m WHERE m.sender_role='client' ${scope.sql}`, scope.params);
  const fresh = after ? await db.all(`SELECT m.id, m.client_id, m.message, m.created_at, u.name, u.name_ar FROM chat_messages m JOIN users u ON u.id=m.client_id WHERE m.sender_role='client' AND m.id > $${scope.params.length + 1} ${scope.sql} ORDER BY m.id ASC LIMIT 20`, [...scope.params, after]) : [];
  res.json({ unread: totals.unread, latest_id: Number(totals.latest_id), new_messages: fresh });
});

app.get('/api/admin/messages/:clientId', requireAdmin, async (req, res) => {
  const cid = parseInt(req.params.clientId, 10);
  if (!(await requirePermission(req, res, 'chat', cid))) return res.status(403).json({ error: 'permission_denied' });
  const client = await db.get(`SELECT id, name, name_ar, email, phone FROM users WHERE id=$1 AND role='client'`, [cid]);
  if (!client) return res.status(404).json({ error: 'not_found' });
  const rows = await db.all(`SELECT * FROM (SELECT m.id, m.sender_role, m.message, m.created_at, m.read_at, u.name AS sender_name, u.name_ar AS sender_name_ar FROM chat_messages m LEFT JOIN users u ON u.id=m.sender_id WHERE m.client_id=$1 ORDER BY m.created_at DESC, m.id DESC LIMIT 300) r ORDER BY created_at ASC, id ASC`, [cid]);
  await db.run(`UPDATE chat_messages SET read_at=NOW() WHERE client_id=$1 AND sender_role='client' AND read_at IS NULL`, [cid]);
  res.json({ client, messages: rows });
});

/* ------------------------------- client groups -------------------------------- */
app.get('/api/admin/client-groups', requireAdmin, async (req,res)=>{
  if(!(await requirePermission(req,res,'settings')) && !(await requirePermission(req,res,'manage_groups')))return res.status(403).json({error:'permission_denied'});
  const groups=await db.all(`SELECT g.id,g.name,g.sort_order,COUNT(u.id)::int AS client_count FROM client_groups g LEFT JOIN users u ON u.group_id=g.id AND u.role='client' GROUP BY g.id ORDER BY g.sort_order,g.name`);
  for(const g of groups){ g.client_ids=(await db.all(`SELECT id FROM users WHERE group_id=$1 AND role='client'`,[g.id])).map(r=>r.id); }
  res.json({groups});
});
app.post('/api/admin/client-groups', requireAdmin, async (req,res)=>{
  if(!(await requirePermission(req,res,'settings')) && !(await requirePermission(req,res,'manage_groups')))return res.status(403).json({error:'permission_denied'});
  const name=U.sanitizeName(req.body?.name||'',120); if(!name)return res.status(400).json({error:'invalid_data'});
  const clientIds=[...new Set((Array.isArray(req.body?.client_ids)?req.body.client_ids:[]).map(Number).filter(Number.isInteger))];
  try {
    const r=await db.run(`INSERT INTO client_groups(name) VALUES($1) RETURNING id`,[name]);
    const id=r.rows[0].id;
    if(clientIds.length) await db.run(`UPDATE users SET group_id=$1 WHERE id=ANY($2::int[]) AND role='client'`,[id,clientIds]);
    await audit(req,'client_group_created','client_group',id,{name,client_ids:clientIds});
    res.json({ok:true,id});
  } catch(e){ if(e.code==='23505')return res.status(409).json({error:'group_exists'}); throw e; }
});
app.put('/api/admin/client-groups/:id', requireAdmin, async (req,res)=>{
  if(!(await requirePermission(req,res,'settings')) && !(await requirePermission(req,res,'manage_groups')))return res.status(403).json({error:'permission_denied'});
  const id=parseInt(req.params.id,10); const g=await db.get(`SELECT id FROM client_groups WHERE id=$1`,[id]); if(!g)return res.status(404).json({error:'not_found'});
  const name=req.body?.name!==undefined?U.sanitizeName(req.body.name,120):undefined;
  if(name!==undefined && !name)return res.status(400).json({error:'invalid_data'});
  try {
    if(name!==undefined) await db.run(`UPDATE client_groups SET name=$1 WHERE id=$2`,[name,id]);
    if(Array.isArray(req.body?.client_ids)){
      const clientIds=[...new Set(req.body.client_ids.map(Number).filter(Number.isInteger))];
      await db.transaction(async ({query})=>{
        await query(`UPDATE users SET group_id=NULL WHERE group_id=$1`,[id]);
        if(clientIds.length) await query(`UPDATE users SET group_id=$1 WHERE id=ANY($2::int[]) AND role='client'`,[id,clientIds]);
      });
    }
    await audit(req,'client_group_updated','client_group',id,{}); res.json({ok:true});
  } catch(e){ if(e.code==='23505')return res.status(409).json({error:'group_exists'}); throw e; }
});
app.delete('/api/admin/client-groups/:id', requireAdmin, async (req,res)=>{
  if(!(await requirePermission(req,res,'settings')) && !(await requirePermission(req,res,'manage_groups')))return res.status(403).json({error:'permission_denied'});
  const id=parseInt(req.params.id,10); const g=await db.get(`SELECT id FROM client_groups WHERE id=$1`,[id]); if(!g)return res.status(404).json({error:'not_found'});
  await db.run(`DELETE FROM client_groups WHERE id=$1`,[id]);
  await audit(req,'client_group_deleted','client_group',id,{}); res.json({ok:true});
});

/* ------------------------------ standard folders ------------------------------ */
// Sections at the top of every client; a yearly section holds one folder per tax year
// and repeats its items inside each. "internal" folders are hidden from the client.
const LAYOUT_KEY = 'folders.layout';
const YEAR_KEY = 'folders.year';
const leaf = (name, internal = false, items = []) => ({ name, internal, items: items.map((n) => leaf(n)) });
// المستندات القانونية بالترتيب: التسجيل ← العقود ← الشركاء والمقر ← الاستيراد والتصدير ← مستندات المهنة.
// كل ممول بياخد منها اللي يخص حالته بس (public/js/folder-case.js)
const LEGAL_DOCS = ['السجل التجاري', 'البطاقة الضريبية', 'شهادة القيمة المضافة', 'عقد التأسيس', 'عقود التعديل', 'التوكيلات',
  'بطاقات الشركاء', 'بطاقة صاحب الشأن', 'عقود الإيجار', 'البطاقة الاستيرادية', 'البطاقة التصديرية', 'شهادة التيسيرات',
  'كارنيه النقابة', 'ترخيص مزاولة المهنة', 'شهادة التخرج', 'شهادات تسجيل وإلغاء العيادات'];
const ANALYSES = 'تحليل الفاتورة الإلكترونية وتحليلات الفترة';
const DEFAULT_LAYOUT = [
  { ...leaf('1. المستندات القانونية', false, LEGAL_DOCS), yearly: false },
  {
    name: '2. السنوات الضريبية', internal: false, yearly: true,
    items: [
      leaf('إقرار الدخل'),
      leaf('إقرارات القيمة المضافة'),
      leaf('إقرارات المرتبات والتأمينات الاجتماعية'),
      leaf('القوائم المالية السنوية'),
      leaf(ANALYSES, true),
      leaf('الفواتير والرسائل الاستيرادية', false, ['فواتير المبيعات', 'فواتير المشتريات', 'الرسائل الاستيرادية']),
    ],
  },
  { ...leaf('3. الفحوصات الضريبية', true, ['فحوصات ضريبة الدخل', 'فحوصات القيمة المضافة', 'فحوصات ضريبة المرتبات', 'فحوصات مكافحة التهرب الضريبي']), yearly: false },
];

const cairoYear = () => Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric' }).format(new Date()));
const currentYearName = (year) => `الحالي ${year}`;

// Compares names regardless of hamza / taa marbuta spelling, leading "1." numbering, Arabic
// digits and the "الحالي" mark, so an existing folder is reused instead of duplicated.
function foldText(s) {
  const v = String(s || '').trim().replace(/\s+/g, ' ').toLowerCase()
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/^\d{1,2}\s*[.)]\s*/, '');
  const year = v.match(/^(?:الحالي[ه]? )?\(?(\d{4})\)?(?: \(?الحالي[ه]?\)?)?$/);
  return year ? year[1] : v;
}

// Documents the missing report expects, until the office marks its own.
const DEFAULT_REQUIRED = new Set([...LEGAL_DOCS, 'إقرار الدخل', 'إقرارات القيمة المضافة', 'إقرارات المرتبات والتأمينات الاجتماعية', 'القوائم المالية السنوية', ANALYSES].map(foldText));
const withRequired = (nodes, level = 0) => nodes.map((n) => ({
  ...n,
  required: level > 0 && (n.required === undefined ? DEFAULT_REQUIRED.has(foldText(n.name)) : !!n.required),
  items: withRequired(n.items || [], level + 1),
}));

// مرة واحدة: لو المكتب حافظ هيكل خاص بيه، المستندات القانونية الجديدة بتتضاف لقسمها في مكانها
// (من غير ما تبقى إلزامية في تقرير المستندات الناقصة). اللي اتحذف بعد كده مش بيرجع تاني.
const LEGAL_ADDED_KEY = 'folders.legal_v2';
const CASE_ADDED_KEY = 'folders.legal_case_v1'; // المستندات اللي بتخص حالات معينة: دي بتتضاف مطلوبة
async function addLegalDocs(key, wanted, required) {
  try {
    if (await db.get(`SELECT 1 FROM portal_settings WHERE key=$1`, [key])) return;
    const row = await db.get(`SELECT value FROM portal_settings WHERE key=$1`, [LAYOUT_KEY]);
    if (row) {
      const layout = JSON.parse(row.value);
      const legal = layout.find((s) => !s.yearly && foldText(s.name) === foldText('المستندات القانونية'));
      if (legal) {
        const items = legal.items || [];
        const have = new Set(items.map((n) => foldText(n.name)));
        const out = [];
        LEGAL_DOCS.forEach((name, i) => {
          if (!wanted(name)) return;
          const at = items.findIndex((n) => foldText(n.name) === foldText(name));
          if (at >= 0) return;
          // يتحط بعد أقرب مستند قبله موجود في القايمة
          let after = -1;
          for (let j = i - 1; j >= 0 && after < 0; j--) after = items.findIndex((n) => foldText(n.name) === foldText(LEGAL_DOCS[j]));
          out.push({ name, after });
        });
        for (const { name, after } of out.reverse()) {
          if (have.has(foldText(name))) continue;
          items.splice(after + 1, 0, { name, internal: false, required, items: [] });
          have.add(foldText(name));
        }
        legal.items = items;
        if (out.length) await db.run(`UPDATE portal_settings SET value=$1, updated_at=NOW() WHERE key=$2`, [JSON.stringify(layout), LAYOUT_KEY]);
      }
    }
    await db.run(`INSERT INTO portal_settings(key,value) VALUES($1,'1') ON CONFLICT(key) DO NOTHING`, [key]);
  } catch (e) { console.error('[folders] legal documents:', e.message); }
}

// مرة واحدة: كل المستندات القانونية تبقى مطلوبة في تقرير المستندات الناقصة (طلب المكتب ديسمبر 2026).
// بعد كده المكتب يقدر يشيل علامة «مطلوب» من المجلدات الموحدة، أو يحدد «لا ينطبق» لممول معين.
const LEGAL_REQUIRED_KEY = 'folders.legal_required_v1';
async function requireLegalDocs() {
  try {
    if (await db.get(`SELECT 1 FROM portal_settings WHERE key=$1`, [LEGAL_REQUIRED_KEY])) return;
    const row = await db.get(`SELECT value FROM portal_settings WHERE key=$1`, [LAYOUT_KEY]);
    if (row) {
      const layout = JSON.parse(row.value);
      const legal = layout.find((s) => !s.yearly && foldText(s.name) === foldText('المستندات القانونية'));
      // الأربعة الأصليين كانوا مطلوبين من الأول؛ لو المكتب شال علامتهم يفضل زي ما هو
      const old = new Set(['السجل التجاري', 'البطاقة الضريبية', 'عقد التأسيس', 'التوكيلات'].map(foldText));
      const names = new Set(LEGAL_DOCS.map(foldText).filter((n) => !old.has(n)));
      let changed = false;
      for (const n of (legal && legal.items) || []) if (names.has(foldText(n.name)) && n.required !== true) { n.required = true; changed = true; }
      if (changed) await db.run(`UPDATE portal_settings SET value=$1, updated_at=NOW() WHERE key=$2`, [JSON.stringify(layout), LAYOUT_KEY]);
    }
    await db.run(`INSERT INTO portal_settings(key,value) VALUES($1,'1') ON CONFLICT(key) DO NOTHING`, [LEGAL_REQUIRED_KEY]);
  } catch (e) { console.error('[folders] legal required:', e.message); }
}

// مرة واحدة: فولدر التحليلات في السنوات الضريبية يبقى مطلوب في «المستندات الناقصة». المكتب يقدر يشيل العلامة بعد كده.
const ANALYSES_REQUIRED_KEY = 'folders.analyses_required_v1';
async function requireAnalyses() {
  try {
    if (await db.get(`SELECT 1 FROM portal_settings WHERE key=$1`, [ANALYSES_REQUIRED_KEY])) return;
    const row = await db.get(`SELECT value FROM portal_settings WHERE key=$1`, [LAYOUT_KEY]);
    if (row) {
      const layout = JSON.parse(row.value);
      let changed = false;
      for (const sec of layout) if (sec.yearly) for (const n of sec.items || []) if (foldText(n.name) === foldText(ANALYSES) && n.required !== true) { n.required = true; changed = true; }
      if (changed) await db.run(`UPDATE portal_settings SET value=$1, updated_at=NOW() WHERE key=$2`, [JSON.stringify(layout), LAYOUT_KEY]);
    }
    await db.run(`INSERT INTO portal_settings(key,value) VALUES($1,'1') ON CONFLICT(key) DO NOTHING`, [ANALYSES_REQUIRED_KEY]);
  } catch (e) { console.error('[folders] analyses required:', e.message); }
}

async function folderLayout() {
  const row = await db.get(`SELECT value FROM portal_settings WHERE key=$1`, [LAYOUT_KEY]);
  if (row) { try { return withRequired(JSON.parse(row.value)); } catch { /* unreadable: use the default */ } }
  return withRequired(DEFAULT_LAYOUT);
}

// The layout as plain nested folders, newest year first.
function layoutTree(layout, from, current) {
  return layout.map((section) => {
    if (!section.yearly) return section;
    const items = [];
    for (let y = current; y >= from; y--) items.push({ name: y === current ? currentYearName(y) : String(y), internal: false, order: 3000 - y, items: section.items });
    return { ...section, items };
  });
}

const templateFrom = (value) => { const y = Number(value); return Number.isInteger(y) && y >= 2000 && y <= cairoYear() ? y : null; };

// Walks the tree over one client's folders. create(node, parent, internal) makes a missing
// folder; without it the missing ones are only counted.
async function walkLayout(tree, folders, create) {
  const key = (parent, name) => `${parent ? parent.id : 0}|${foldText(name)}`;
  const known = new Map();
  for (const f of folders) { const k = `${f.parent_id || 0}|${foldText(f.name)}`; if (!known.has(k)) known.set(k, f); }
  let missing = 0;
  const visit = async (nodes, parent, hidden) => {
    for (const node of nodes) {
      const internal = hidden || !!node.internal;
      let folder = known.get(key(parent, node.name));
      if (!folder) {
        missing++;
        folder = create ? await create(node, parent, internal) : { id: `new${missing}` };
      }
      await visit(node.items || [], folder, internal);
    }
  };
  await visit(tree, null, false);
  return missing;
}

// Drive refuses bursts of writes; wait a little and try again before giving up.
async function driveRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); } catch (e) {
      const status = e && e.response && e.response.status;
      const busy = status === 429 || status >= 500 || (status === 403 && /rate/i.test(JSON.stringify(e.response.data || '')));
      if (!busy || attempt >= 3) throw e;
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

// Only adds what is missing; nothing is moved or deleted. The one rename is ours: last
// year's "الحالي 2026" becomes "2026". Stops at the deadline and reports what is left.
const buildingFolders = new Set();
async function buildStandardFolders(clientId, layout, from, deadline) {
  if (buildingFolders.has(clientId)) throw Object.assign(new Error('template_busy'), { code: 'template_busy' });
  buildingFolders.add(clientId);
  let created = 0;
  try {
    const client = await db.get(`SELECT name, name_ar, drive_folder_id, folder_case FROM users WHERE id=$1`, [clientId]);
    const load = () => db.all(`SELECT id, parent_id, name, drive_id FROM folders WHERE client_id=$1 ORDER BY id`, [clientId]);
    const current = cairoYear();
    const tree = layoutTree(FolderCase.layoutFor(layout, client.folder_case), from, current);
    const folders = await load();

    for (const section of layout.filter((s) => s.yearly)) {
      const home = folders.find((f) => !f.parent_id && foldText(f.name) === foldText(section.name));
      const years = home ? folders.filter((f) => f.parent_id === home.id) : [];
      for (const f of years) {
        const year = foldText(f.name);
        if (f.name !== currentYearName(year) || Number(year) >= current || years.some((x) => x.name === year)) continue;
        await driveRetry(() => renameFolder(f.drive_id, year));
        await db.run(`UPDATE folders SET name=$1, updated_at=NOW() WHERE id=$2`, [year, f.id]);
        f.name = year;
      }
    }

    let home = client.drive_folder_id;
    const outOfTime = {};
    try {
      await walkLayout(tree, folders, async (node, parent, internal) => {
        if (Date.now() > deadline) throw outOfTime;
        if (!parent && !home) {
          home = (await driveRetry(() => createFolder(client.name_ar || client.name, process.env.GOOGLE_DRIVE_FOLDER_ID))).id;
          await db.run(`UPDATE users SET drive_folder_id=$1 WHERE id=$2`, [home, clientId]);
        }
        const drive = await driveRetry(() => createFolder(node.name, parent ? parent.drive_id : home));
        try {
          const r = await db.run(`INSERT INTO folders(client_id,parent_id,name,sort_order,drive_id,staff_only) VALUES($1,$2,$3,COALESCE($5::int,(SELECT COALESCE(MAX(sort_order),0)+1 FROM folders WHERE client_id=$1 AND parent_id IS NOT DISTINCT FROM $2)),$4,$6) RETURNING id, parent_id, name, drive_id`, [clientId, parent ? parent.id : null, node.name, drive.id, node.order || null, internal]);
          created++;
          return r.rows[0];
        } catch (e) {
          try { await deleteFile(drive.id); } catch (cleanErr) { console.error('[Drive] cleanup after folder insert failure:', cleanErr.message); }
          throw e;
        }
      });
    } catch (e) { if (e !== outOfTime) throw e; }
    return { created, remaining: await walkLayout(tree, await load()) };
  } finally {
    buildingFolders.delete(clientId);
  }
}

// On 1 January every client who has the yearly section gets the new year on their own.
// Checked hourly and at startup (the host may be asleep at midnight); unfinished work is retried.
let rollingOver = false;
async function rolloverYear() {
  if (rollingOver) return;
  rollingOver = true;
  try {
    const year = cairoYear();
    const done = await db.get(`SELECT value FROM portal_settings WHERE key=$1`, [YEAR_KEY]);
    if (done && done.value === String(year)) return;
    const yearly = (await folderLayout()).filter((s) => s.yearly);
    const names = new Set(yearly.map((s) => foldText(s.name)));
    const roots = await db.all(`SELECT client_id, name FROM folders WHERE parent_id IS NULL ORDER BY client_id`);
    const clientIds = [...new Set(roots.filter((f) => names.has(foldText(f.name))).map((f) => f.client_id))];
    let failed = 0, created = 0;
    for (const id of clientIds) {
      try { created += (await buildStandardFolders(id, yearly, year, Infinity)).created; } catch (e) { failed++; console.error(`[folders] new year for client ${id}:`, e.message); }
    }
    if (created) await audit({}, 'folder_year_created', 'settings', null, { year, created, clients: clientIds.length, failed });
    if (!failed) await db.run(`INSERT INTO portal_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`, [YEAR_KEY, String(year)]);
  } catch (e) {
    console.error('[folders] year rollover:', e.message);
  } finally {
    rollingOver = false;
  }
}

app.get('/api/admin/folder-template', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'manage_folders'))) return res.status(403).json({ error: 'permission_denied' });
  const from = templateFrom(req.query.from);
  if (!from) return res.status(400).json({ error: 'invalid_data' });
  const layout = await folderLayout();
  const scope = await adminClientScope(req);
  const clients = (await db.all(`SELECT id, folder_case FROM users WHERE role='client' ORDER BY id`)).filter((c) => inScope(scope, [c.id]));
  const byClient = new Map(clients.map((c) => [c.id, []]));
  const folders = clients.length ? await db.all(`SELECT id, client_id, parent_id, name FROM folders WHERE client_id=ANY($1::int[]) ORDER BY id`, [clients.map((c) => c.id)]) : [];
  for (const f of folders) byClient.get(f.client_id).push(f);
  const out = [];
  for (const c of clients) {
    const tree = layoutTree(FolderCase.layoutFor(layout, c.folder_case), from, cairoYear());
    out.push({ id: c.id, case: c.folder_case, missing: await walkLayout(tree, byClient.get(c.id)) });
  }
  res.json({ layout, year: cairoYear(), can_edit: await hasPermission(db, req.user.id, 'settings'), clients: out });
});

// Cleans one level of the layout; null when a name is missing, repeated or there are too many.
function cleanLayout(list, level = 0) {
  if (!Array.isArray(list) || list.length > 30) return null;
  const seen = new Set();
  const out = [];
  for (const node of list) {
    const name = U.sanitizeName(node && node.name, 80).replace(/[\\/:*?"<>|]/g, '').trim();
    const items = level < 2 ? cleanLayout((node && node.items) || [], level + 1) : [];
    if (!name || !items || seen.has(foldText(name))) return null;
    seen.add(foldText(name));
    out.push({ name, internal: !!node.internal, required: node.required, items, ...(level === 0 ? { yearly: !!node.yearly } : {}) });
  }
  return out;
}

app.put('/api/admin/folder-template', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'settings'))) return res.status(403).json({ error: 'permission_denied' });
  const clean = cleanLayout(req.body?.layout);
  if (!clean || !clean.length) return res.status(400).json({ error: 'invalid_template' });
  const layout = withRequired(clean);
  await db.run(`INSERT INTO portal_settings(key,value,updated_by) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_by=EXCLUDED.updated_by,updated_at=NOW()`, [LAYOUT_KEY, JSON.stringify(layout), req.user.id]);
  await audit(req, 'folder_template_updated', 'settings', null, { folders: layout.map((f) => f.name) });
  res.json({ ok: true, layout });
});

// The case of the chosen taxpayers; no folder is created, moved or deleted here.
app.put('/api/admin/folder-case', requireAdmin, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.clients) ? req.body.clients : []).map(Number))];
  const kase = FolderCase.clean(req.body?.case);
  if (!ids.length || ids.length > 5000 || !ids.every((id) => Number.isInteger(id) && id > 0) || kase === undefined) return res.status(400).json({ error: 'invalid_data' });
  if (!(await requirePermission(req, res, 'manage_folders'))) return res.status(403).json({ error: 'permission_denied' });
  const scope = await adminClientScope(req);
  if (!ids.every((id) => inScope(scope, [id]))) return res.status(403).json({ error: 'permission_denied' });
  const r = await db.run(`UPDATE users SET folder_case=$1::jsonb WHERE id=ANY($2::int[]) AND role='client'`, [kase && JSON.stringify(kase), ids]);
  await audit(req, 'folder_case_changed', 'client', ids.length === 1 ? ids[0] : null, { clients: ids.length, case: kase });
  res.json({ ok: true, updated: r.rowCount });
});

app.post('/api/admin/clients/:id/apply-template', requireAdmin, async (req, res) => {
  const cid = parseInt(req.params.id, 10);
  if (!(await requirePermission(req, res, 'manage_folders', cid))) return res.status(403).json({ error: 'permission_denied' });
  const from = templateFrom(req.body?.from);
  if (!from) return res.status(400).json({ error: 'invalid_data' });
  if (!(await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [cid]))) return res.status(404).json({ error: 'not_found' });
  let result;
  try { result = await buildStandardFolders(cid, await folderLayout(), from, Date.now() + 20000); } catch (e) {
    if (e.code === 'template_busy') return res.status(409).json({ error: 'template_busy' });
    throw e;
  }
  if (result.created) await audit(req, 'folder_template_applied', 'client', cid, { from, created: result.created });
  res.json({ ok: true, ...result });
});

// Show or hide one folder (and everything inside it) from the client.
app.put('/api/admin/folders/:id/staff-only', requireAdmin, async (req, res) => {
  const f = await db.get(`SELECT id, client_id, name FROM folders WHERE id=$1`, [req.params.id]);
  if (!f) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'manage_folders', f.client_id))) return res.status(403).json({ error: 'permission_denied' });
  const staffOnly = req.body?.staff_only === true;
  await db.run(`UPDATE folders SET staff_only=$1, updated_at=NOW() WHERE id=$2`, [staffOnly, f.id]);
  await audit(req, 'folder_staff_only_changed', 'folder', f.id, { name: f.name, staff_only: staffOnly });
  res.json({ ok: true, staff_only: staffOnly });
});

/* ----------------------------- incoming register ----------------------------- */
// A non-owner admin sees entries of the clients they can access, plus their own entries.
const INCOMING_SCOPE = (p) => `(r.created_by=${p} OR r.client_id IN (SELECT client_id FROM admin_client_access WHERE admin_id=${p} AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW())))`;
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
// Match names regardless of hamza / taa marbuta / alef maqsura spelling.
const foldName = (expr) => `translate(lower(${expr}), 'أإآةى', 'اااهي')`;

// Full "A / B / C" path of every folder owned by these clients, keyed by folder id.
async function folderPaths(clientIds) {
  const rows = clientIds.length ? await db.all(`SELECT id, parent_id, name FROM folders WHERE client_id=ANY($1::int[])`, [clientIds]) : [];
  const byId = new Map(rows.map((f) => [f.id, f]));
  const paths = new Map();
  for (const f of rows) {
    const parts = [];
    const seen = new Set();
    for (let x = f; x && !seen.has(x.id); x = byId.get(x.parent_id)) { seen.add(x.id); parts.unshift(x.name); }
    paths.set(f.id, parts.join(' / '));
  }
  return paths;
}

// Central account (client group) filter: a group id, or "none" for clients outside every group.
function groupFilter(value, column, add) {
  const v = String(value || '');
  if (!v) return '';
  if (v === 'none') return `${column} IS NULL`;
  return /^\d{1,9}$/.test(v) ? `${column}=${add(Number(v))}` : null;
}

function clientNameFilter(value, add) {
  const name = U.sanitizeName(String(value || ''), 120);
  if (!name) return '';
  const p = foldName(add('%' + name.replace(/[\\%_]/g, '\\$&') + '%'));
  return `(${foldName('c.name')} LIKE ${p} OR ${foldName('c.name_ar')} LIKE ${p})`;
}

app.get('/api/admin/incoming', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const owner = await isOwner(db, req.user.id);
  const where = [];
  const params = [];
  const add = (value) => `$${params.push(value)}`;
  if (!owner) where.push(INCOMING_SCOPE(add(req.user.id)));
  const name = U.sanitizeName(String(req.query.name || ''), 120);
  if (name) where.push(`${foldName('r.taxpayer_name')} LIKE ${foldName(add('%' + name.replace(/[\\%_]/g, '\\$&') + '%'))}`);
  for (const [key, op] of [['from', '>='], ['to', '<=']]) {
    const day = String(req.query[key] || '');
    if (!day) continue;
    if (!isDay(day)) return res.status(400).json({ error: 'invalid_date' });
    where.push(`r.received_date ${op} ${add(day)}::date`);
  }
  const group = groupFilter(req.query.group, 'c.group_id', add);
  if (group === null) return res.status(400).json({ error: 'invalid_data' });
  if (group) where.push(`r.client_id IS NOT NULL AND ${group}`);
  const accountant = groupFilter(req.query.accountant, 'c.accountant_id', add);
  if (accountant === null) return res.status(400).json({ error: 'invalid_data' });
  if (accountant) where.push(accountant);
  if (req.query.doc === 'yes') where.push(`EXISTS (SELECT 1 FROM incoming_files i WHERE i.incoming_id=r.id)`);
  if (req.query.doc === 'no') where.push(`NOT EXISTS (SELECT 1 FROM incoming_files i WHERE i.incoming_id=r.id)`);
  // A central account report reads taxpayer by taxpayer; otherwise newest first.
  const rows = await db.all(`
    SELECT r.id, r.ref_year, r.ref_no, r.last_item, r.client_id, r.taxpayer_name, to_char(r.received_date,'YYYY-MM-DD') AS received_date, r.subject, r.notes, r.created_by,
           u.name AS created_by_name, u.name_ar AS created_by_name_ar, g.name AS group_name, a.name AS accountant_name, a.name_ar AS accountant_name_ar
    FROM incoming_register r LEFT JOIN users u ON u.id=r.created_by
    LEFT JOIN users c ON c.id=r.client_id LEFT JOIN client_groups g ON g.id=c.group_id LEFT JOIN users a ON a.id=c.accountant_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${group ? 'r.taxpayer_name, ' : ''}r.received_date DESC, r.id DESC
  `, params);
  const scope = await adminClientScope(req);
  const canUpload = await hasPermission(db, req.user.id, 'upload_files');
  const linked = rows.length ? await db.all(`
    SELECT i.incoming_id, i.item_no, f.id, f.name, f.mime, f.folder_id, f.inbox, f.client_id
    FROM incoming_files i JOIN files f ON f.id=i.file_id WHERE i.incoming_id=ANY($1::int[]) ORDER BY f.id`, [rows.map((r) => r.id)]) : [];
  const visible = linked.filter((f) => inScope(scope, [f.client_id]));
  const paths = await folderPaths([...new Set(visible.map((f) => f.client_id))]);
  res.json({
    entries: rows.map((r) => ({
      ...r,
      can_delete: owner || r.created_by === req.user.id,
      can_attach: canUpload && (!r.client_id || inScope(scope, [r.client_id])),
      files: visible.filter((f) => f.incoming_id === r.id).map((f) => ({ id: f.id, item_no: f.item_no, name: f.name, mime: f.mime, inbox: f.inbox, folder_path: paths.get(f.folder_id) || '' })),
    })),
  });
});

app.post('/api/admin/incoming', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'upload_files'))) return res.status(403).json({ error: 'permission_denied' });
  const body = req.body || {};
  const day = String(body.received_date || '');
  const list = Array.isArray(body.entries) ? body.entries : [body];
  if (!isDay(day) || !list.length || list.length > 50) return res.status(400).json({ error: 'invalid_incoming' });
  const rows = list.map((e) => ({
    name: U.sanitizeName(String((e && e.taxpayer_name) || ''), 120),
    subject: U.sanitizeName(String((e && e.subject) || ''), 300),
    notes: U.sanitizeName(String((e && e.notes) || ''), 500),
  }));
  if (rows.some((r) => !r.name || !r.subject)) return res.status(400).json({ error: 'invalid_incoming' });
  const scope = await adminClientScope(req);
  const year = Number(day.slice(0, 4));
  const ids = [];
  const refs = [];
  await db.transaction(async (tx) => {
    for (const r of rows) {
      // Link to a client account only when the name matches exactly one accessible client.
      const matches = (await tx.query(`SELECT id FROM users WHERE role='client' AND (${foldName('name')}=${foldName('$1')} OR ${foldName('name_ar')}=${foldName('$1')})`, [r.name])).rows;
      const clientId = matches.length === 1 && inScope(scope, [matches[0].id]) ? matches[0].id : null;
      const no = await nextRef(tx, 'incoming', year);
      const ins = await tx.query(`INSERT INTO incoming_register(client_id,taxpayer_name,received_date,subject,notes,created_by,ref_year,ref_no) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [clientId, r.name, day, r.subject, r.notes, req.user.id, year, no]);
      ids.push(ins.rows[0].id);
      refs.push({ year, no });
    }
  });
  for (let i = 0; i < ids.length; i++) await audit(req, 'incoming_added', 'incoming', ids[i], { taxpayer: rows[i].name });
  res.json({ ok: true, ids, refs });
});

app.delete('/api/admin/incoming/:id', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'upload_files'))) return res.status(403).json({ error: 'permission_denied' });
  const row = await db.get(`SELECT id, created_by, taxpayer_name, ref_year, ref_no FROM incoming_register WHERE id=$1`, [req.params.id]);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (row.created_by !== req.user.id && !(await isOwner(db, req.user.id))) return res.status(403).json({ error: 'permission_denied' });
  // Its documents stay on the portal, so they carry on as completion uploads.
  await db.transaction(async (tx) => {
    const files = (await tx.query(`SELECT file_id FROM incoming_files WHERE incoming_id=$1`, [row.id])).rows.map((f) => f.file_id);
    await tx.query(`DELETE FROM incoming_register WHERE id=$1`, [row.id]);
    if (files.length) await numberCompletions(tx, files);
  });
  await audit(req, 'incoming_deleted', 'incoming', row.id, { taxpayer: row.taxpayer_name, ref_year: row.ref_year, ref_no: row.ref_no });
  res.json({ ok: true });
});

// The entry and the client its documents belong to, or an error already sent to the caller.
async function incomingTarget(req, res) {
  const deny = (code, error) => { res.status(code).json({ error }); return null; };
  const entry = await db.get(`SELECT id, client_id, created_by, taxpayer_name FROM incoming_register WHERE id=$1`, [req.params.id]);
  if (!entry) return deny(404, 'not_found');
  const clientId = entry.client_id || parseInt((req.body || {}).client_id, 10);
  if (!clientId) return deny(400, 'incoming_client');
  if (!(await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [clientId]))) return deny(400, 'incoming_client');
  if (!(await requirePermission(req, res, 'upload_files', clientId))) return deny(403, 'permission_denied');
  // An entry not linked to a client yet belongs to whoever recorded it.
  if (!entry.client_id && entry.created_by !== req.user.id && !(await isOwner(db, req.user.id))) return deny(403, 'permission_denied');
  return { entry, clientId };
}

async function attachToIncoming(entry, clientId, fileIds) {
  await db.transaction(async (tx) => {
    if (!entry.client_id) await tx.query(`UPDATE incoming_register SET client_id=$1 WHERE id=$2 AND client_id IS NULL`, [clientId, entry.id]);
    const { last_item: last } = (await tx.query(`SELECT last_item FROM incoming_register WHERE id=$1 FOR UPDATE`, [entry.id])).rows[0];
    await tx.query(`
      INSERT INTO incoming_files(incoming_id, file_id, item_no)
      SELECT $1::int, x, $3::int + ROW_NUMBER() OVER (ORDER BY x) FROM unnest($2::int[]) x
      WHERE NOT EXISTS (SELECT 1 FROM incoming_files i WHERE i.incoming_id=$1::int AND i.file_id=x)`, [entry.id, fileIds, last]);
    await tx.query(`UPDATE incoming_register SET last_item=GREATEST(last_item, (SELECT COALESCE(MAX(item_no),0) FROM incoming_files WHERE incoming_id=$1)) WHERE id=$1`, [entry.id]);
  });
}

// Upload new documents into the client's chosen folder and attach them to the entry.
app.post('/api/admin/incoming/:id/files', requireAdmin, withUpload, async (req, res) => {
  const target = await incomingTarget(req, res);
  if (!target) return;
  if (!req.files || !req.files.length) return res.status(400).json({ error: 'no_files' });
  const folderId = req.body.folder_id ? parseInt(req.body.folder_id, 10) : null;
  const folder = folderId ? await db.get(`SELECT id, name, drive_id FROM folders WHERE id=$1 AND client_id=$2`, [folderId, target.clientId]) : null;
  if (req.body.folder_id && !folder) return res.status(400).json({ error: 'invalid_folder' });
  const rows = await saveFiles({ client_id: target.clientId, sender_id: req.user.id, inbox: 0, folder: folder ? folder.name : '', note: '', files: req.files, driveParentId: folder ? folder.drive_id : null, folderId,
    onSaved: (fileId) => attachToIncoming(target.entry, target.clientId, [fileId]) });
  await recordTiming(req, rows.map((r) => r.id));
  await audit(req, 'incoming_file_uploaded', 'incoming', target.entry.id, { taxpayer: target.entry.taxpayer_name, files: rows.map((r) => r.name) });
  res.json({ ok: true, saved: rows.length });
});

// Attach documents that are already on the portal.
app.post('/api/admin/incoming/:id/link', requireAdmin, async (req, res) => {
  const target = await incomingTarget(req, res);
  if (!target) return;
  if (!(await requirePermission(req, res, 'view_files', target.clientId))) return res.status(403).json({ error: 'permission_denied' });
  const ids = [...new Set((Array.isArray(req.body.file_ids) ? req.body.file_ids : []).map(Number).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 100);
  const files = ids.length ? await db.all(`SELECT id, name FROM files WHERE id=ANY($1::int[]) AND client_id=$2 AND inbox=0`, [ids, target.clientId]) : [];
  if (!files.length || files.length !== ids.length) return res.status(400).json({ error: 'no_files' });
  await attachToIncoming(target.entry, target.clientId, ids);
  await audit(req, 'incoming_file_linked', 'incoming', target.entry.id, { taxpayer: target.entry.taxpayer_name, files: files.map((f) => f.name) });
  res.json({ ok: true, linked: files.length });
});

// Detach only; the document stays on the portal.
app.delete('/api/admin/incoming/:id/files/:fileId', requireAdmin, async (req, res) => {
  const fileId = Number(req.params.fileId);
  if (!Number.isInteger(fileId) || fileId <= 0) return res.status(400).json({ error: 'invalid_id' });
  const target = await incomingTarget(req, res);
  if (!target) return;
  await db.transaction(async (tx) => {
    const r = await tx.query(`DELETE FROM incoming_files WHERE incoming_id=$1 AND file_id=$2 RETURNING file_id`, [target.entry.id, fileId]);
    if (r.rows.length) await numberCompletions(tx, [fileId]);
  });
  await audit(req, 'incoming_file_unlinked', 'incoming', target.entry.id, { taxpayer: target.entry.taxpayer_name, file_id: fileId });
  res.json({ ok: true });
});

/* ---------------------------- daily uploads report ---------------------------- */
// incoming = attached to a register entry; completion = put straight on the client's file;
// client = sent by the taxpayer; old = uploaded before numbering started.
const UPLOAD_KIND = `(CASE WHEN EXISTS (SELECT 1 FROM incoming_files i WHERE i.file_id=f.id) THEN 'incoming'
  WHEN f.ref_no IS NOT NULL THEN 'completion' WHEN s.role IN ('client','portfolio') THEN 'client'
  WHEN f.legacy THEN 'old' ELSE 'completion' END)`;

app.get('/api/admin/uploads-report', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const from = String(req.query.from || ''), to = String(req.query.to || '');
  if (!isDay(from) || !isDay(to)) return res.status(400).json({ error: 'invalid_date' });
  const params = [];
  const add = (value) => `$${params.push(value)}`;
  const where = [
    `f.created_at >= (${add(from)}::date)::timestamp AT TIME ZONE 'Africa/Cairo'`,
    `f.created_at < (${add(to)}::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo'`,
  ];
  const scope = await adminClientScope(req);
  if (scope) where.push(`f.client_id=ANY(${add([...scope])}::int[])`);
  const group = groupFilter(req.query.group, 'c.group_id', add);
  if (group === null) return res.status(400).json({ error: 'invalid_data' });
  if (group) where.push(group);
  const name = clientNameFilter(req.query.name, add);
  if (name) where.push(name);
  if (req.query.by === 'office') where.push(`s.role='admin'`);
  if (req.query.by === 'client') where.push(`s.role IN ('client','portfolio')`);
  if (/^\d{1,9}$/.test(String(req.query.by || ''))) where.push(`f.sender_id=${add(Number(req.query.by))}`);
  const accountant = groupFilter(req.query.accountant, 'c.accountant_id', add);
  if (accountant === null) return res.status(400).json({ error: 'invalid_data' });
  if (accountant) where.push(accountant);
  if (req.query.kind) where.push(`${UPLOAD_KIND}=${add(String(req.query.kind))}`);
  const rows = await db.all(`
    SELECT f.id, f.name, f.size, f.mime, f.inbox, f.folder_id, f.client_id, c.name AS client_name, c.name_ar AS client_name_ar, g.name AS group_name,
           f.sender_id, s.name AS sender_name, s.name_ar AS sender_name_ar, s.role AS sender_role, a.name AS accountant_name, a.name_ar AS accountant_name_ar, ${UPLOAD_KIND} AS kind, f.ref_year, f.ref_no,
           to_char(f.created_at AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS day, to_char(f.created_at AT TIME ZONE 'Africa/Cairo','HH24:MI') AS time
    FROM files f JOIN users c ON c.id=f.client_id LEFT JOIN client_groups g ON g.id=c.group_id LEFT JOIN users s ON s.id=f.sender_id LEFT JOIN users a ON a.id=c.accountant_id
    WHERE ${where.join(' AND ')}
    ORDER BY day DESC, c.name, f.created_at, f.id
  `, params);
  res.json({ uploads: await withPlaces(rows) });
});

// Adds each upload's folder path and its incoming-register numbers.
async function withPlaces(rows) {
  const paths = await folderPaths([...new Set(rows.map((r) => r.client_id))]);
  const links = rows.length ? await db.all(`
    SELECT i.file_id, i.item_no, r.ref_year, r.ref_no, r.last_item FROM incoming_files i JOIN incoming_register r ON r.id=i.incoming_id
    WHERE i.file_id=ANY($1::int[]) ORDER BY r.id`, [rows.map((r) => r.id)]) : [];
  const entries = new Map();
  for (const { file_id, ...l } of links) entries.set(file_id, [...(entries.get(file_id) || []), l]);
  return rows.map((r) => ({ ...r, folder_path: paths.get(r.folder_id) || '', entries: entries.get(r.id) || [] }));
}

/* ------------------------------ daily work report ------------------------------ */
// Everyone sees their own work; the owner and staff with view_files see everyone's.
app.get('/api/admin/work-report', requireAdmin, async (req, res) => {
  const from = String(req.query.from || ''), to = String(req.query.to || '');
  if (!isDay(from) || !isDay(to) || from > to) return res.status(400).json({ error: 'invalid_date' });
  const all = await can(db, req.user, 'view_files');
  const params = [];
  const add = (value) => `$${params.push(value)}`;
  const range = (col) => `${col} >= (${add(from)}::date)::timestamp AT TIME ZONE 'Africa/Cairo' AND ${col} < (${add(to)}::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo'`;
  const where = [range('f.created_at'), `s.role='admin'`];
  let staffId = null;
  if (!all) staffId = req.user.id;
  else if (/^\d{1,9}$/.test(String(req.query.staff || ''))) staffId = Number(req.query.staff);
  if (staffId) where.push(`f.sender_id=${add(staffId)}`);
  if (all) {
    const scope = await adminClientScope(req);
    if (scope) where.push(`f.client_id=ANY(${add([...scope])}::int[])`);
  }
  const rows = await db.all(`
    SELECT f.id, f.name, f.size, f.mime, f.inbox, f.folder_id, f.client_id, c.name AS client_name, c.name_ar AS client_name_ar,
           f.sender_id, s.name AS sender_name, s.name_ar AS sender_name_ar, ${UPLOAD_KIND} AS kind, f.ref_year, f.ref_no, f.prep_sec, f.upload_sec,
           to_char(f.created_at AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS day, to_char(f.created_at AT TIME ZONE 'Africa/Cairo','HH24:MI') AS time
    FROM files f JOIN users c ON c.id=f.client_id JOIN users s ON s.id=f.sender_id
    WHERE ${where.join(' AND ')}
    ORDER BY f.created_at, f.id
  `, params);
  const activity = await db.all(`
    SELECT a.user_id, u.name, u.name_ar, to_char(a.day,'YYYY-MM-DD') AS day,
           to_char(a.first_seen AT TIME ZONE 'Africa/Cairo','HH24:MI') AS first_seen, to_char(a.last_seen AT TIME ZONE 'Africa/Cairo','HH24:MI') AS last_seen
    FROM staff_activity a JOIN users u ON u.id=a.user_id
    WHERE a.day BETWEEN $1::date AND $2::date ${staffId ? 'AND a.user_id=$3' : ''}
    ORDER BY a.day, u.name`, staffId ? [from, to, staffId] : [from, to]);
  const staff = all ? await db.all(`SELECT id, name, name_ar FROM users WHERE role='admin' ORDER BY name, id`) : [];
  res.json({ all, me: req.user.id, rows: await withPlaces(rows), activity, staff });
});

/* ------------------------------ missing documents ------------------------------ */
// The layout's required folders: legal ones once, yearly ones for each chosen year (newest first).
// A returns folder gives one document per return it holds (payroll and insurance share a folder).
function requiredDocs(layout, years) {
  const docs = [], returnsSeen = new Set();
  const visit = (nodes, path, docYear, hidden) => nodes.forEach((n) => {
    const here = [...path, n.name], internal = hidden || !!n.internal;
    if (n.required) {
      const key = here.map(foldText).join('|'), ret = docYear ? ReturnsRules.folderOf(here) : null;
      if (!ret) docs.push({ key, label: n.name, year: docYear, path: here, internal });
      else for (const kind of ret.kinds) {
        if (returnsSeen.has(`${docYear}|${kind}`)) continue;
        returnsSeen.add(`${docYear}|${kind}`);
        docs.push({ key: ret.kinds.length > 1 ? `${key}#${kind}` : key, base: key, label: n.name, year: docYear, path: here, internal, kind, split: ret.kinds.length > 1 });
      }
    }
    visit(n.items, here, docYear, internal);
  });
  for (const section of layout) if (!section.yearly) visit(section.items, [section.name], null, section.internal);
  for (const year of years) for (const section of layout) if (section.yearly) visit(section.items, [section.name, String(year)], year, section.internal);
  return docs;
}
// The returns stay with the office, so they are never asked from a taxpayer.
const isReturnDoc = (label) => /^(ال)?اقرار/.test(foldText(label));
const isAnalysis = (label) => foldText(label).includes('تحليل');
// Returns and analyses are the office's own work: never asked from a taxpayer, nor shown to them as missing.
const isOfficeDoc = (label) => isReturnDoc(label) || isAnalysis(label);
const missingIn = (value) => (value === 0 ? 1 : value && value.gaps ? value.gaps.length : 0);
const vatCaseOff = (kind, folderCase) => kind === 'vat' && !!folderCase && !FolderCase.legalOn(folderCase, 'شهادة القيمة المضافة');
const cairoDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());

// What is there and what is missing for these clients (rows with id, folder_case, returns_info). year null = every year of their files.
// Each client gets docs[key] (a file count, 0 = missing, a reason, or a cell of ReturnsRules), missing, last[key] = day of the newest file, and
// filed = the years with any file. A year is owed after the last tax inspection of its tax, even with no folder; when no
// inspection is recorded, from the oldest year folder. Insurance is not inspected with the taxes, so it keeps the oldest folder.
async function missingDocs(clients, year) {
  const ids = clients.map((c) => c.id), current = cairoYear(), today = cairoDay();
  const layout = await folderLayout();
  const folders = ids.length ? await db.all(`SELECT f.id, f.client_id, f.parent_id, f.name, x.n, x.day FROM folders f
    CROSS JOIN LATERAL (SELECT COUNT(*)::int AS n, to_char(MAX(created_at) AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS day FROM files WHERE folder_id=f.id AND inbox=0) x WHERE f.client_id=ANY($1::int[])`, [ids]) : [];
  // Each client's oldest year folder, so years before it are not counted as missing.
  const yearlySections = new Set(layout.filter((s) => s.yearly).map((s) => foldText(s.name)));
  const sectionIds = new Set(folders.filter((f) => !f.parent_id && yearlySections.has(foldText(f.name))).map((f) => f.id));
  const firstYear = new Map();
  for (const f of folders) {
    if (!sectionIds.has(f.parent_id) || !/^\d{4}$/.test(foldText(f.name))) continue;
    const y = Number(foldText(f.name));
    if (y >= 2000 && y <= current && !(firstYear.get(f.client_id) <= y)) firstYear.set(f.client_id, y);
  }
  const oldest = (c) => firstYear.get(c.id) || current - 1;
  let years = [year];
  if (!year) {
    const first = Math.max(2000, Math.min(current - 1, ...clients.flatMap((c) => [oldest(c), ...ReturnsRules.TAXES.map((x) => ReturnsRules.owedFrom(c.returns_info, x)).filter(Boolean)])));
    years = [];
    for (let y = current; y >= first; y--) years.push(y);
  }
  const docs = requiredDocs(layout, years);
  const exempt = new Set(ids.length ? (await db.all(`SELECT client_id, doc_key FROM client_doc_exempt WHERE client_id=ANY($1::int[])`, [ids])).map((r) => `${r.client_id}|${r.doc_key}`) : []);

  const children = new Map();
  for (const f of folders) { const k = `${f.client_id}|${f.parent_id || 0}`; if (!children.has(k)) children.set(k, []); children.get(k).push(f); }
  const under = (clientId, id) => children.get(`${clientId}|${id}`) || [];
  const count = (f) => under(f.client_id, f.id).map(count).reduce((s, x) => ({ n: s.n + x.n, day: x.day > s.day ? x.day : s.day }), { n: f.n, day: f.day || '' });
  // Every folder that matches the path counts, in case two are spelled alike.
  const filesAt = (clientId, path) => {
    let level = [0];
    let found = [];
    for (const part of path) { found = level.flatMap((id) => under(clientId, id)).filter((f) => foldText(f.name) === foldText(part)); level = found.map((f) => f.id); }
    return found.map(count).reduce((s, x) => ({ n: s.n + x.n, day: x.day > s.day ? x.day : s.day }), { n: 0, day: '' });
  };
  // The months of the returns, as on the returns follow-up page.
  const returns = docs.some((d) => d.kind) ? (await returnFolders(ids)).folders : new Map();
  const filed = new Map();
  const got = (clientId, y, kind) => {
    const k = `${clientId}|${y}|${kind}`;
    if (!filed.has(k)) filed.set(k, { has: new Set(), n: 0, untagged: 0 });
    return filed.get(k);
  };
  if (returns.size) for (const f of await db.all(`SELECT client_id, folder_id, ret_kind, ret_from, ret_to FROM files WHERE inbox=0 AND folder_id=ANY($1::int[])`, [[...returns.keys()]])) {
    const at = returns.get(f.folder_id), p = filePeriod(f, at);
    if (!p) for (const kind of at.kinds) got(f.client_id, at.year, kind).untagged++;
    else if (p.kind !== 'none') { const g = got(f.client_id, at.year, p.kind); g.n++; for (let m = p.from; m <= p.to; m++) g.has.add(m); }
  }
  for (const c of clients) {
    c.docs = {};
    c.last = {};
    c.missing = 0;
    c.filed = years.filter((y) => layout.some((x) => x.yearly && filesAt(c.id, [x.name, String(y)]).n));
    const applies = new Set(requiredDocs(FolderCase.layoutFor(layout, c.folder_case), years).map((d) => d.key));
    for (const d of docs) {
      const state = !d.year ? 'owed' : d.kind === 'ins' ? 'unknown' : ReturnsRules.yearState(c.returns_info, d.kind || 'income', d.year);
      if (state === 'unknown' && !year && d.year < oldest(c)) { c.docs[d.key] = 'na'; continue; }
      if (state !== 'owed' && state !== 'unknown') {
        if (!d.kind) { const { n, day } = filesAt(c.id, d.path); if (n) c.last[d.key] = day; }
        c.docs[d.key] = state === 'off' ? 'case' : state;
        continue;
      }
      const off = exempt.has(`${c.id}|${d.key}`) || (d.base && exempt.has(`${c.id}|${d.base}`));
      let value;
      if (d.kind) {
        value = ReturnsRules.cell(c.returns_info, d.kind, d.year, got(c.id, d.year, d.kind), { today, firstYear: state === 'unknown' ? firstYear.get(c.id) : null, caseOff: vatCaseOff(d.kind, c.folder_case) });
        if (missingIn(value)) { if (!applies.has(d.key)) value = 'case'; else if (off) value = 'exempt'; }
      } else {
        const { n, day } = filesAt(c.id, d.path);
        if (n) c.last[d.key] = day;
        // Not part of this taxpayer's case; documents of other cases (e.g. a doctor's) are just left blank.
        const other = FolderCase.isSpecial(d.label) ? 'na' : 'case';
        value = n || (!applies.has(d.key) ? other : off ? 'exempt' : d.year === current ? 'later' : 0);
      }
      c.docs[d.key] = value;
      c.missing += missingIn(value);
    }
  }
  return docs;
}
// What a taxpayer can be asked for: missing documents, without the office's own work and its internal folders.
const canAsk = (d) => !d.kind && !d.internal && !isOfficeDoc(d.label);
const askable = (docs, c) => docs.filter((d) => canAsk(d) && c.docs[d.key] === 0);

app.get('/api/admin/missing-docs', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  // year=all shows every year from the oldest year folder up to the current one.
  const allYears = req.query.year === 'all';
  const year = allYears ? null : templateFrom(req.query.year);
  if (!allYears && !year) return res.status(400).json({ error: 'invalid_data' });
  const params = [];
  const add = (value) => `$${params.push(value)}`;
  const where = [`c.role='client'`];
  const scope = await adminClientScope(req);
  if (scope) where.push(`c.id=ANY(${add([...scope])}::int[])`);
  const group = groupFilter(req.query.group, 'c.group_id', add);
  if (group === null) return res.status(400).json({ error: 'invalid_data' });
  if (group) where.push(group);
  const name = clientNameFilter(req.query.name, add);
  if (name) where.push(name);
  const clients = await db.all(`SELECT c.id, c.name AS client_name, c.name_ar AS client_name_ar, g.name AS group_name, c.folder_case, c.returns_info FROM users c LEFT JOIN client_groups g ON g.id=c.group_id WHERE ${where.join(' AND ')} ORDER BY g.name NULLS LAST, c.name`, params);
  const docs = await missingDocs(clients, year);
  const requests = await docRequests(clients.map((c) => c.id));
  const shown = docs.filter((d) => !FolderCase.isSpecial(d.label) || clients.some((c) => c.docs[d.key] !== 'na'));
  res.json({ today: cairoDay(), docs: shown.map((d) => ({ key: d.key, label: d.label, year: d.year, kind: d.kind, split: d.split, analysis: isAnalysis(d.label), ask: canAsk(d) })), clients: clients.map((c) => {
    const open = requests.find((r) => r.client_id === c.id && r.state !== 'done');
    return { id: c.id, client_name: c.client_name, client_name_ar: c.client_name_ar, group_name: c.group_name, docs: c.docs, missing: c.missing, filed: c.filed, case: c.folder_case,
      exams: Object.fromEntries(ReturnsRules.TAXES.map((x) => [x, { last: ReturnsRules.examOf(c.returns_info, x).last, from: ReturnsRules.owedFrom(c.returns_info, x) }])),
      askable: askable(docs, c).length, request: open ? { state: open.state, days: open.days } : null };
  }) });
});

app.put('/api/admin/missing-docs/exempt', requireAdmin, async (req, res) => {
  const clientId = Number(req.body?.client_id);
  const key = U.sanitizeName(req.body?.key, 300);
  if (!Number.isInteger(clientId) || clientId <= 0 || !key) return res.status(400).json({ error: 'invalid_data' });
  if (!(await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [clientId]))) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'upload_files', clientId))) return res.status(403).json({ error: 'permission_denied' });
  const exempt = req.body.exempt === true;
  if (exempt) await db.run(`INSERT INTO client_doc_exempt(client_id,doc_key,created_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [clientId, key, req.user.id]);
  // Payroll and insurance were one document before they were told apart, so its old mark goes too.
  else await db.run(`DELETE FROM client_doc_exempt WHERE client_id=$1 AND doc_key=ANY($2::text[])`, [clientId, [key, key.replace(/#\w+$/, '')]]);
  await audit(req, 'doc_exempt_changed', 'client', clientId, { document: key, exempt });
  res.json({ ok: true });
});

/* --------------------------- requests for missing documents --------------------------- */
// طلب النواقص: الموظف بيبعت الرسالة بنفسه من الواتساب، وبعد ما يأكد إنها اتبعتت بتتسجل هنا.
// Whether a document arrived is never stored: it is read from the taxpayer's files each time.
const REQUEST_LATE_DAYS = 7;
const REQUEST_CLIENT = `c.id, c.name AS client_name, c.name_ar AS client_name_ar, g.name AS group_name, c.folder_case, c.returns_info, c.accountant_id, a.name AS accountant_name, a.name_ar AS accountant_name_ar`;

// Every request of these clients, newest first: items with what arrived, the log of messages, and
// state: done | inbox (the taxpayer uploaded something still waiting in the inbox) | late | wait.
async function docRequests(clientIds) {
  const rows = clientIds.length ? await db.all(`SELECT r.id, r.client_id, EXISTS (SELECT 1 FROM files f WHERE f.client_id=r.client_id AND f.sender_id=r.client_id AND f.inbox=1 AND f.created_at >= r.created_at) AS inbox
    FROM doc_requests r WHERE r.client_id=ANY($1::int[]) ORDER BY r.id DESC`, [clientIds]) : [];
  if (!rows.length) return [];
  const clients = await db.all(`SELECT ${REQUEST_CLIENT} FROM users c LEFT JOIN client_groups g ON g.id=c.group_id LEFT JOIN users a ON a.id=c.accountant_id WHERE c.id=ANY($1::int[])`, [[...new Set(rows.map((r) => r.client_id))]]);
  await missingDocs(clients, null);
  const byId = new Map(clients.map((c) => [c.id, c])), ids = rows.map((r) => r.id);
  const items = await db.all(`SELECT request_id, doc_key, label, year FROM doc_request_items WHERE request_id=ANY($1::int[]) ORDER BY year DESC NULLS LAST, label`, [ids]);
  const log = await db.all(`SELECT l.request_id, l.items, to_char(l.sent_at AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS day, (${CAIRO_TODAY} - (l.sent_at AT TIME ZONE 'Africa/Cairo')::date)::int AS days, u.name AS by_name, u.name_ar AS by_name_ar
    FROM doc_request_log l LEFT JOIN users u ON u.id=l.sent_by WHERE l.request_id=ANY($1::int[]) ORDER BY l.id DESC`, [ids]);
  return rows.map((r) => {
    const c = byId.get(r.client_id), sent = log.filter((l) => l.request_id === r.id);
    const list = items.filter((i) => i.request_id === r.id).map((i) => ({ key: i.doc_key, label: i.label, year: i.year, arrived: c.docs[i.doc_key] !== 0, day: c.last[i.doc_key] || null }));
    const left = list.filter((i) => !i.arrived).length, days = sent.length ? sent[0].days : 0;
    return { id: r.id, client_id: c.id, client_name: c.client_name, client_name_ar: c.client_name_ar, group_name: c.group_name, accountant_name: c.accountant_name, accountant_name_ar: c.accountant_name_ar,
      items: list, log: sent.map(({ day, items: n, by_name, by_name_ar }) => ({ day, items: n, by_name, by_name_ar })), days, state: !left ? 'done' : r.inbox ? 'inbox' : days > REQUEST_LATE_DAYS ? 'late' : 'wait' };
  });
}

app.get('/api/admin/doc-requests', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const params = [], add = (value) => `$${params.push(value)}`;
  const where = [`c.role='client'`, `c.id IN (SELECT client_id FROM doc_requests)`];
  const scope = await adminClientScope(req);
  if (scope) where.push(`c.id=ANY(${add([...scope])}::int[])`);
  for (const [key, column] of [['group', 'c.group_id'], ['accountant', 'c.accountant_id']]) {
    const sql = groupFilter(req.query[key], column, add);
    if (sql === null) return res.status(400).json({ error: 'invalid_data' });
    if (sql) where.push(sql);
  }
  const name = clientNameFilter(req.query.name, add);
  if (name) where.push(name);
  const ids = (await db.all(`SELECT c.id FROM users c WHERE ${where.join(' AND ')}`, params)).map((c) => c.id);
  res.json({ late_days: REQUEST_LATE_DAYS, requests: await docRequests(ids) });
});

// What the request window offers for one taxpayer, with the number to send to.
app.get('/api/admin/doc-requests/draft', requireAdmin, async (req, res) => {
  const clientId = parseInt(req.query.client, 10);
  if (!(clientId > 0)) return res.status(400).json({ error: 'invalid_data' });
  if (!(await requirePermission(req, res, 'view_files', clientId))) return res.status(403).json({ error: 'permission_denied' });
  const c = await db.get(`SELECT id, name, name_ar, folder_case, returns_info, COALESCE(NULLIF(whatsapp,''), phone) AS wa FROM users WHERE id=$1 AND role='client'`, [clientId]);
  if (!c) return res.status(404).json({ error: 'not_found' });
  const docs = await missingDocs([c], null);
  const open = (await docRequests([clientId])).find((r) => r.state !== 'done');
  const asked = new Set(open ? open.items.map((i) => i.key) : []);
  res.json({ id: c.id, name: c.name, name_ar: c.name_ar, phone: c.wa, first: open ? open.log[open.log.length - 1].day : null,
    items: askable(docs, c).map((d) => ({ key: d.key, label: d.label, year: d.year, asked: asked.has(d.key) })) });
});

app.post('/api/admin/doc-requests', requireAdmin, async (req, res) => {
  const clientId = Number(req.body?.client_id), keys = [...new Set(Array.isArray(req.body?.keys) ? req.body.keys.slice(0, 200).map(String) : [])];
  if (!Number.isInteger(clientId) || clientId <= 0 || !keys.length) return res.status(400).json({ error: 'invalid_data' });
  if (!(await requirePermission(req, res, 'view_files', clientId))) return res.status(403).json({ error: 'permission_denied' });
  const c = await db.get(`SELECT id, folder_case, returns_info FROM users WHERE id=$1 AND role='client'`, [clientId]);
  if (!c) return res.status(404).json({ error: 'not_found' });
  const docs = new Map((await missingDocs([c], null)).filter(canAsk).map((d) => [d.key, d]));
  if (keys.some((k) => !docs.has(k))) return res.status(400).json({ error: 'invalid_data' });
  const open = (await docRequests([clientId])).find((r) => r.state !== 'done');
  await db.transaction(async (tx) => {
    const id = open ? open.id : (await tx.query(`INSERT INTO doc_requests(client_id, created_by) VALUES($1,$2) RETURNING id`, [clientId, req.user.id])).rows[0].id;
    for (const k of keys) await tx.query(`INSERT INTO doc_request_items(request_id, doc_key, label, year) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [id, k, docs.get(k).label, docs.get(k).year]);
    await tx.query(`INSERT INTO doc_request_log(request_id, items, sent_by) VALUES($1,$2,$3)`, [id, keys.length, req.user.id]);
  });
  await audit(req, 'docs_requested', 'client', clientId, { documents: keys.map((k) => docs.get(k).label), reminder: !!open });
  res.json({ ok: true });
});

/* ------------------------------ periodic returns ------------------------------ */
// متابعة الإقرارات: المطلوب من كل ممول (من بياناته الضريبية) قصاد الإقرارات المرفوعة. القواعد في public/js/returns-rules.js
// Every folder of these clients that holds returns: id -> { year, kinds }.
async function returnFolders(clientIds) {
  const rows = clientIds.length ? await db.all(`SELECT id, client_id, parent_id, name FROM folders WHERE client_id=ANY($1::int[])`, [clientIds]) : [];
  const byId = new Map(rows.map((f) => [f.id, f])), out = new Map(), firstYear = new Map();
  for (const f of rows) {
    const names = [], seen = new Set();
    for (let x = f; x && !seen.has(x.id); x = byId.get(x.parent_id)) { seen.add(x.id); names.unshift(x.name); }
    const hit = ReturnsRules.folderOf(names);
    if (!hit) continue;
    out.set(f.id, hit);
    if (!(firstYear.get(f.client_id) <= hit.year)) firstYear.set(f.client_id, hit.year);
  }
  return { folders: out, firstYear };
}
const setPeriod = (id, p) => db.run(`UPDATE files SET ret_kind=$1, ret_from=$2, ret_to=$3 WHERE id=$4`, [p && p.kind, p && p.from, p && p.to, id]);

// The periods chosen in the upload window, in the order of its files. The upload stands even if they are not readable.
async function saveUploadPeriods(clientId, folderId, rows, raw) {
  if (!raw || !folderId) return;
  try {
    const list = JSON.parse(String(raw)), folder = (await returnFolders([clientId])).folders.get(folderId);
    if (!folder || !Array.isArray(list)) return;
    for (let i = 0; i < rows.length; i++) { const p = ReturnsRules.clean(list[i], folder); if (p) await setPeriod(rows[i].id, p); }
  } catch (e) { console.error('[returns] upload periods:', e.message); }
}
// A file whose period does not fit its folder any more (moved elsewhere) counts as not chosen.
const filePeriod = (f, folder) => ReturnsRules.clean(f.ret_kind && { kind: f.ret_kind, from: f.ret_from, to: f.ret_to }, folder);

app.get('/api/admin/returns', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const kind = String(req.query.kind || ''), year = templateFrom(req.query.year);
  if (!ReturnsRules.KINDS.includes(kind) || !year) return res.status(400).json({ error: 'invalid_data' });
  const params = [], add = (value) => `$${params.push(value)}`;
  // A paused taxpayer owes nothing new, so only the active ones are followed.
  const where = [`c.role='client'`, `c.active=1`];
  const scope = await adminClientScope(req);
  if (scope) where.push(`c.id=ANY(${add([...scope])}::int[])`);
  for (const [key, column] of [['group', 'c.group_id'], ['accountant', 'c.accountant_id']]) {
    const sql = groupFilter(req.query[key], column, add);
    if (sql === null) return res.status(400).json({ error: 'invalid_data' });
    if (sql) where.push(sql);
  }
  const name = clientNameFilter(req.query.name, add);
  if (name) where.push(name);
  const clients = await db.all(`SELECT c.id, c.name AS client_name, c.name_ar AS client_name_ar, g.name AS group_name, c.folder_case, c.returns_info
    FROM users c LEFT JOIN client_groups g ON g.id=c.group_id WHERE ${where.join(' AND ')} ORDER BY g.name NULLS LAST, c.name`, params);
  const { folders, firstYear } = await returnFolders(clients.map((c) => c.id));
  const here = [...folders].filter(([, f]) => f.year === year && f.kinds.includes(kind)).map(([id]) => id);
  const files = here.length ? await db.all(`SELECT client_id, folder_id, ret_kind, ret_from, ret_to FROM files WHERE inbox=0 AND folder_id=ANY($1::int[])`, [here]) : [];
  const has = new Map(), untagged = new Map(), filed = new Map();
  for (const f of files) {
    const p = filePeriod(f, folders.get(f.folder_id));
    if (!p) { untagged.set(f.client_id, (untagged.get(f.client_id) || 0) + 1); continue; }
    if (p.kind !== kind) continue;
    filed.set(f.client_id, (filed.get(f.client_id) || 0) + 1);
    if (!has.has(f.client_id)) has.set(f.client_id, new Set());
    for (let m = p.from; m <= p.to; m++) has.get(f.client_id).add(m);
  }
  const today = cairoDay();
  res.json({ today, year, kind, can_edit: await hasPermission(db, req.user.id, 'upload_files'),
    clients: clients.map((c) => ({ id: c.id, client_name: c.client_name, client_name_ar: c.client_name_ar, group_name: c.group_name,
      untagged: untagged.get(c.id) || 0, filed: filed.get(c.id) || 0,
      ...ReturnsRules.plan(c.returns_info, kind, year, has.get(c.id) || new Set(), { today, firstYear: firstYear.get(c.id),
        caseOff: vatCaseOff(kind, c.folder_case) }) })) });
});

// One taxpayer's files of one return and year, to choose or correct their months.
app.get('/api/admin/returns/files', requireAdmin, async (req, res) => {
  const clientId = parseInt(req.query.client, 10), kind = String(req.query.kind || ''), year = templateFrom(req.query.year);
  if (!(clientId > 0) || !ReturnsRules.KINDS.includes(kind) || !year) return res.status(400).json({ error: 'invalid_data' });
  if (!(await requirePermission(req, res, 'view_files', clientId))) return res.status(403).json({ error: 'permission_denied' });
  const { folders } = await returnFolders([clientId]);
  const here = [...folders].filter(([, f]) => f.year === year && f.kinds.includes(kind)).map(([id]) => id);
  const rows = here.length ? await db.all(`SELECT id, name, mime, folder_id, ret_kind, ret_from, ret_to FROM files WHERE client_id=$1 AND inbox=0 AND folder_id=ANY($2::int[]) ORDER BY name, id`, [clientId, here]) : [];
  res.json({ files: rows.map((f) => ({ id: f.id, name: f.name, mime: f.mime, folder: folders.get(f.folder_id), period: filePeriod(f, folders.get(f.folder_id)) })) });
});

app.put('/api/admin/returns/files', requireAdmin, async (req, res) => {
  const clientId = parseInt((req.body || {}).client_id, 10), list = Array.isArray((req.body || {}).files) ? req.body.files.slice(0, 500) : [];
  if (!(clientId > 0) || !list.length) return res.status(400).json({ error: 'invalid_data' });
  if (!(await requirePermission(req, res, 'upload_files', clientId))) return res.status(403).json({ error: 'permission_denied' });
  const { folders } = await returnFolders([clientId]);
  const rows = new Map((await db.all(`SELECT id, folder_id FROM files WHERE client_id=$1 AND inbox=0 AND id=ANY($2::int[])`, [clientId, list.map((x) => parseInt(x && x.id, 10) || 0)])).map((f) => [f.id, f]));
  const out = [];
  for (const x of list) {
    const f = rows.get(parseInt(x && x.id, 10)), folder = f && folders.get(f.folder_id);
    const p = x && x.period ? ReturnsRules.clean(x.period, folder) : null;
    if (!folder || (x.period && !p)) return res.status(400).json({ error: 'invalid_data' });
    out.push([f.id, p]);
  }
  for (const [id, p] of out) await setPeriod(id, p);
  await audit(req, 'return_periods_set', 'client', clientId, { files: out.length });
  res.json({ ok: true, saved: out.length });
});

/* ------------------------------ client file report ----------------------------- */
// تقرير بيتبعت للممول: حالة المستندات القانونية، موقف السنوات، تطور الملف، آخر المرفوع والمطلوب.
// الفولدرات الداخلية (staff only) وكل اللي جواها مش بتظهر فيه خالص.
const FR_MAX_CLIENTS = 60, FR_RECENT = 15, FR_YEARS = 4;
// اسم المستند في «تواريخ الانتهاء» بيتكتب بأشكال مختلفة (عقد الإيجار / عقود الإيجار)، فبنقارن بأول حروف آخر كلمة
const docRoot = (s) => { const w = foldText(s).split(' ').filter(Boolean); return (w[w.length - 1] || '').replace(/^ال/, '').slice(0, 4); };

// canSee (اختياري): لما الممول نفسه بيشوف تقريره، بنحسب بس الملفات اللي مسموح له يشوفها
async function clientFileReport(c, layout, from, to, canSee = null) {
  const folders = await db.all(`SELECT id, parent_id, name, staff_only FROM folders WHERE client_id=$1`, [c.id]);
  const byId = new Map(folders.map((f) => [f.id, f]));
  const hidden = (id) => { for (let f = byId.get(id); f; f = byId.get(f.parent_id)) if (f.staff_only) return true; return false; };
  const files = (await db.all(`SELECT id, name, folder_id, ret_kind, ret_from, ret_to, to_char(created_at AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS day FROM files WHERE client_id=$1 AND inbox=0 ORDER BY created_at DESC, id DESC`, [c.id]))
    .filter((f) => f.folder_id && byId.has(f.folder_id) && !hidden(f.folder_id) && (!canSee || canSee(f.folder_id)));
  const inPeriod = (d) => d >= from && d <= to;
  const children = new Map();
  for (const f of folders) { const k = f.parent_id || 0; if (!children.has(k)) children.set(k, []); children.get(k).push(f); }
  const filesIn = new Map();
  for (const f of files) { if (!filesIn.has(f.folder_id)) filesIn.set(f.folder_id, []); filesIn.get(f.folder_id).push(f); }
  const deep = (id) => [...(filesIn.get(id) || []), ...(children.get(id) || []).flatMap((x) => deep(x.id))];
  const at = (path) => {
    let level = [0], found = [];
    for (const part of path) { found = level.flatMap((id) => children.get(id) || []).filter((f) => foldText(f.name) === foldText(part) && !f.staff_only); level = found.map((f) => f.id); }
    return found.flatMap((f) => deep(f.id));
  };
  const exempt = new Set((await db.all(`SELECT doc_key FROM client_doc_exempt WHERE client_id=$1`, [c.id])).map((r) => r.doc_key));
  const expiries = await db.all(`SELECT doc_name, to_char(expires_on,'YYYY-MM-DD') AS expires_on, (expires_on - ${CAIRO_TODAY})::int AS days_left FROM client_expiries WHERE client_id=$1 ORDER BY expires_on DESC`, [c.id]);
  const keyOf = (path) => path.map(foldText).join('|');
  const { folder_case: kase = null, returns_info: owed = null } = (await db.get(`SELECT folder_case, returns_info FROM users WHERE id=$1`, [c.id])) || {};
  const keysOf = (nodes, path) => nodes.flatMap((n) => [keyOf([...path, n.name]), ...keysOf(n.items || [], [...path, n.name])]);
  const applies = new Set(keysOf(FolderCase.layoutFor(layout, kase), []));

  // ١) المستندات القانونية (الأقسام الثابتة اللي مش داخلية)
  const legal = [];
  for (const section of layout.filter((x) => !x.yearly && !x.internal)) {
    for (const item of section.items.filter((x) => !x.internal)) {
      const path = [section.name, item.name], list = at(path), key = keyOf(path);
      const off = !applies.has(key);
      if (off && !list.length && FolderCase.isSpecial(item.name)) continue; // a document of another case
      const exp = expiries.find((e) => docRoot(e.doc_name) && docRoot(e.doc_name) === docRoot(item.name));
      legal.push({ label: item.name, count: list.length, fresh: list.filter((f) => inPeriod(f.day)).length, last: list[0] ? list[0].day : null,
        required: !!item.required, off, exempt: off || exempt.has(key), expires_on: exp ? exp.expires_on : null, days_left: exp ? exp.days_left : null });
    }
  }
  // ٢) السنوات الضريبية: من أقدم فولدر سنة (آخر 4 سنين بالكتير) لحد السنة الحالية
  const current = cairoYear();
  const yearlySecs = layout.filter((x) => x.yearly && !x.internal);
  let first = null;
  for (const sec of yearlySecs) {
    const home = (children.get(0) || []).filter((f) => foldText(f.name) === foldText(sec.name));
    for (const h of home) for (const y of children.get(h.id) || []) { const v = Number(foldText(y.name)); if (v >= 2000 && v <= current && !(first <= v && first)) first = v; }
  }
  // Same start as the missing documents report (missingDocs), when there is no year folder or no inspection recorded.
  const owedYear = ReturnsRules.owedFrom(owed, 'income');
  first = Math.min(current, first || owedYear || current - 1, owedYear || current);
  const years = [];
  for (let y = Math.max(first, current - FR_YEARS + 1); y <= current; y++) years.push(y);
  const yearRows = [];
  for (const sec of yearlySecs) for (const item of sec.items.filter((x) => !x.internal)) {
    const holds = ReturnsRules.folderOf([sec.name, String(current), item.name]);
    // التقرير بيروح للممول والإقرارات عند المكتب: بيظهر المرفوع منها بس (office)، والناقص مكانه «متابعة الإقرارات» و«المستندات الناقصة»
    for (const kind of holds ? holds.kinds : [null]) yearRows.push({ label: item.name, kind, split: !!holds && holds.kinds.length > 1, required: !!item.required, cells: years.map((y) => {
      const path = [sec.name, String(y), item.name], list = at(path), off = (!kind && !['owed', 'unknown'].includes(ReturnsRules.yearState(owed, 'income', y))) || !applies.has(keyOf([sec.name, item.name])) || exempt.has(keyOf(path)) || (!!kind && exempt.has(`${keyOf(path)}#${kind}`));
      if (!kind) return { n: list.length, exempt: off, office: isOfficeDoc(item.name) };
      const got = { has: new Set(), n: 0, untagged: 0 };
      for (const f of list) {
        const p = filePeriod(f, { year: y, kinds: holds.kinds });
        if (!p) got.untagged++;
        else if (p.kind === kind) { got.n++; for (let m = p.from; m <= p.to; m++) got.has.add(m); }
      }
      const value = ReturnsRules.cell(owed, kind, y, got, { today: cairoDay(), firstYear: first, caseOff: vatCaseOff(kind, kase) });
      return { n: got.n + got.untagged, exempt: off || value === 'case', office: true };
    }) });
  }
  // ٣) المطلوب من الممول: الإلزامي الناقص (القانوني + السنين اللي فاتت بس، مش السنة الحالية).
  // الإقرارات مش بتتطلب منه ومش بتدخل في نسبة الاكتمال
  const needed = [];
  let reqTotal = 0, reqDone = 0;
  for (const d of legal) if (d.required) { reqTotal++; if (d.count || d.exempt) reqDone++; else needed.push({ label: d.label, year: null }); }
  yearRows.forEach((r) => r.required && r.cells.forEach((cell, i) => {
    if (years[i] >= current || cell.office) return;
    reqTotal++; if (cell.n || cell.exempt) reqDone++; else needed.push({ label: r.label, year: years[i] });
  }));
  // ٤) تطور الملف شهر بشهر في الفترة
  const months = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7) && months.length < 24;) {
    months.push({ month: m, n: files.filter((f) => f.day.startsWith(m) && inPeriod(f.day)).length });
    const [y, mm] = m.split('-').map(Number); m = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
  }
  const pathOf = (id) => { const out = []; for (let f = byId.get(id); f; f = byId.get(f.parent_id)) out.unshift(f.name); return out.join(' / '); };
  const fresh = files.filter((f) => inPeriod(f.day));
  return {
    id: c.id, name: c.name, name_ar: c.name_ar, group_name: c.group_name,
    totals: { files: files.length, fresh: fresh.length, legal_have: legal.filter((d) => d.count).length, legal_total: legal.filter((d) => !d.off || d.count).length,
      needed: needed.length, expiring: legal.filter((d) => d.days_left !== null && d.days_left <= EXPIRY_ALERT_DAYS).length,
      complete: reqTotal ? Math.round(reqDone / reqTotal * 100) : 100 },
    legal, years, year_rows: yearRows, needed, months,
    recent: fresh.slice(0, FR_RECENT).map((f) => ({ day: f.day, name: f.name, folder: pathOf(f.folder_id) })), more: Math.max(0, fresh.length - FR_RECENT),
  };
}

app.get('/api/admin/file-report', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const from = String(req.query.from || ''), to = String(req.query.to || '');
  if (!isDay(from) || !isDay(to) || from > to) return res.status(400).json({ error: 'invalid_data' });
  const params = [], add = (v) => `$${params.push(v)}`, where = [`c.role='client'`];
  const clientId = parseInt(req.query.client, 10);
  if (clientId > 0) where.push(`c.id=${add(clientId)}`);
  else {
    const group = groupFilter(req.query.group, 'c.group_id', add);
    if (!group || req.query.group === 'none') return res.status(400).json({ error: 'invalid_data' });
    where.push(group);
  }
  const scope = await adminClientScope(req);
  const clients = (await db.all(`SELECT c.id, c.name, c.name_ar, g.name AS group_name FROM users c LEFT JOIN client_groups g ON g.id=c.group_id WHERE ${where.join(' AND ')} ORDER BY c.name`, params))
    .filter((c) => inScope(scope, [c.id])).slice(0, FR_MAX_CLIENTS);
  if (!clients.length) return res.status(404).json({ error: 'not_found' });
  const layout = await folderLayout();
  const out = [];
  for (const c of clients) out.push(await clientFileReport(c, layout, from, to));
  await audit(req, 'file_report_viewed', 'client', clientId > 0 ? clientId : null, { clients: out.length, from, to });
  res.json({ from, to, today: new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date()), group: clientId > 0 ? null : (clients[0].group_name || ''), clients: out });
});

// تقارير الممول في صفحته: نفس تقرير ملف الممول، لكن لحسابه هو بس (req.user من الجلسة، مفيش أي id من الطلب)
app.get('/api/me/report', requireClient, async (req, res) => {
  const me = req.user;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
  const [y, m] = today.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 12, 1)).toISOString().slice(0, 10);   // آخر ١٢ شهر
  const c = await db.get(`SELECT c.id, c.name, c.name_ar, g.name AS group_name FROM users c LEFT JOIN client_groups g ON g.id=c.group_id WHERE c.id=$1 AND c.role='client'`, [me.id]);
  if (!c) return res.status(404).json({ error: 'not_found' });
  const report = await clientFileReport(c, await folderLayout(), start, today, await clientFolderFilter(me.id));
  const expiries = await db.all(`SELECT doc_name, to_char(expires_on,'YYYY-MM-DD') AS expires_on, (expires_on - ${CAIRO_TODAY})::int AS days_left
    FROM client_expiries WHERE client_id=$1 ORDER BY expires_on, id`, [me.id]);
  res.json({ from: start, to: today, today, group: null, clients: [report], expiries, alert_days: EXPIRY_ALERT_DAYS });
});

/* -------------------------------- expiry dates -------------------------------- */
const EXPIRY_ALERT_DAYS = 30;
const CAIRO_TODAY = `(NOW() AT TIME ZONE 'Africa/Cairo')::date`;

async function listExpiries(req, { group, name, state, client }) {
  const params = [];
  const add = (value) => `$${params.push(value)}`;
  const where = [];
  const scope = await adminClientScope(req);
  if (scope) where.push(`e.client_id=ANY(${add([...scope])}::int[])`);
  const inGroup = groupFilter(group, 'c.group_id', add);
  if (inGroup === null) return null;
  if (inGroup) where.push(inGroup);
  const byName = clientNameFilter(name, add);
  if (byName) where.push(byName);
  if (client) where.push(`e.client_id=${add(Number(client) || 0)}`);
  if (state === 'expired') where.push(`e.expires_on < ${CAIRO_TODAY}`);
  if (state === 'soon') where.push(`e.expires_on BETWEEN ${CAIRO_TODAY} AND ${CAIRO_TODAY} + ${EXPIRY_ALERT_DAYS}`);
  if (state === 'alert') where.push(`e.expires_on <= ${CAIRO_TODAY} + ${EXPIRY_ALERT_DAYS}`);
  return db.all(`
    SELECT e.id, e.client_id, e.doc_name, to_char(e.expires_on,'YYYY-MM-DD') AS expires_on, (e.expires_on - ${CAIRO_TODAY})::int AS days_left, e.notes, c.name AS client_name, c.name_ar AS client_name_ar, g.name AS group_name
    FROM client_expiries e JOIN users c ON c.id=e.client_id LEFT JOIN client_groups g ON g.id=c.group_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY e.expires_on, c.name, e.id`, params);
}

function expiryInput(body) {
  const doc = U.sanitizeName(body?.doc_name, 120);
  const day = String(body?.expires_on || '');
  return doc && isDay(day) ? { doc, day, notes: U.sanitizeName(body?.notes, 300) } : null;
}

app.get('/api/admin/expiries', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const rows = await listExpiries(req, req.query);
  if (!rows) return res.status(400).json({ error: 'invalid_data' });
  const canEdit = await hasPermission(db, req.user.id, 'upload_files');
  res.json({ expiries: rows.map((r) => ({ ...r, can_edit: canEdit })) });
});

app.post('/api/admin/expiries', requireAdmin, async (req, res) => {
  const clientId = Number(req.body?.client_id);
  const input = expiryInput(req.body);
  if (!Number.isInteger(clientId) || clientId <= 0 || !input) return res.status(400).json({ error: 'invalid_expiry' });
  if (!(await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [clientId]))) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'upload_files', clientId))) return res.status(403).json({ error: 'permission_denied' });
  const r = await db.run(`INSERT INTO client_expiries(client_id,doc_name,expires_on,notes,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id`, [clientId, input.doc, input.day, input.notes, req.user.id]);
  await audit(req, 'expiry_added', 'client', clientId, { document: input.doc, expires_on: input.day });
  res.json({ ok: true, id: r.rows[0].id });
});

// إضافة كل مستندات الممول مرة واحدة: المستند المسجل قبل كده بنفس الاسم بيتحدث بدل ما يتكرر
app.post('/api/admin/expiries/bulk', requireAdmin, async (req, res) => {
  const clientId = Number(req.body?.client_id);
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 60) : [];
  const inputs = items.map(expiryInput);
  if (!Number.isInteger(clientId) || clientId <= 0 || !inputs.length || inputs.some((x) => !x)) return res.status(400).json({ error: 'invalid_expiry' });
  if (!(await db.get(`SELECT id FROM users WHERE id=$1 AND role='client'`, [clientId]))) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'upload_files', clientId))) return res.status(403).json({ error: 'permission_denied' });
  const seen = new Set();
  const list = inputs.filter((x) => { const k = x.doc.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  const done = await db.transaction(async (tx) => {
    let added = 0, updated = 0;
    for (const x of list) {
      const old = (await tx.query(`SELECT id FROM client_expiries WHERE client_id=$1 AND lower(doc_name)=lower($2) ORDER BY id LIMIT 1`, [clientId, x.doc])).rows[0];
      if (old) { await tx.query(`UPDATE client_expiries SET expires_on=$1, notes=$2, updated_at=NOW() WHERE id=$3`, [x.day, x.notes, old.id]); updated++; }
      else { await tx.query(`INSERT INTO client_expiries(client_id,doc_name,expires_on,notes,created_by) VALUES($1,$2,$3,$4,$5)`, [clientId, x.doc, x.day, x.notes, req.user.id]); added++; }
    }
    return { added, updated };
  });
  await audit(req, 'expiry_bulk_saved', 'client', clientId, { documents: list.map((x) => `${x.doc}: ${x.day}`), ...done });
  res.json({ ok: true, ...done });
});

app.put('/api/admin/expiries/:id', requireAdmin, async (req, res) => {
  const row = await db.get(`SELECT id, client_id, to_char(expires_on,'YYYY-MM-DD') AS expires_on FROM client_expiries WHERE id=$1`, [req.params.id]);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'upload_files', row.client_id))) return res.status(403).json({ error: 'permission_denied' });
  const input = expiryInput(req.body);
  if (!input) return res.status(400).json({ error: 'invalid_expiry' });
  await db.run(`UPDATE client_expiries SET doc_name=$1, expires_on=$2, notes=$3, updated_at=NOW() WHERE id=$4`, [input.doc, input.day, input.notes, row.id]);
  await audit(req, 'expiry_updated', 'client', row.client_id, { document: input.doc, from: row.expires_on, to: input.day });
  res.json({ ok: true });
});

app.delete('/api/admin/expiries/:id', requireAdmin, async (req, res) => {
  const row = await db.get(`SELECT id, client_id, doc_name FROM client_expiries WHERE id=$1`, [req.params.id]);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (!(await requirePermission(req, res, 'upload_files', row.client_id))) return res.status(403).json({ error: 'permission_denied' });
  await db.run(`DELETE FROM client_expiries WHERE id=$1`, [row.id]);
  await audit(req, 'expiry_deleted', 'client', row.client_id, { document: row.doc_name });
  res.json({ ok: true });
});

/* ------------------------------------ today ------------------------------------ */
app.get('/api/admin/today', requireAdmin, async (req, res) => {
  if (!(await requirePermission(req, res, 'view_files'))) return res.status(403).json({ error: 'permission_denied' });
  const scope = await adminClientScope(req);
  const ids = scope ? [[...scope]] : [];
  const mine = scope ? `AND f.client_id=ANY($1::int[])` : '';
  const incoming = await db.all(`
    SELECT r.id, r.taxpayer_name, r.subject, to_char(r.received_date,'YYYY-MM-DD') AS received_date FROM incoming_register r
    WHERE NOT EXISTS (SELECT 1 FROM incoming_files i WHERE i.incoming_id=r.id) ${scope ? `AND ${INCOMING_SCOPE('$1')}` : ''}
    ORDER BY r.received_date DESC, r.id DESC`, scope ? [req.user.id] : []);
  const files = (filter) => db.all(`
    SELECT f.id, f.name, f.folder_id, f.client_id, to_char(f.created_at AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS day, c.name AS client_name, c.name_ar AS client_name_ar
    FROM files f JOIN users c ON c.id=f.client_id WHERE ${filter} ${mine} ORDER BY f.created_at DESC, f.id DESC`, ids);
  const uploads = await files(`f.inbox=0 AND f.created_at >= ${CAIRO_TODAY}::timestamp AT TIME ZONE 'Africa/Cairo'`);
  const paths = await folderPaths([...new Set(uploads.map((f) => f.client_id))]);
  const chat = await chatScope(req);
  const messages = chat ? await db.all(`SELECT DISTINCT ON (m.client_id) m.client_id, u.name AS client_name, u.name_ar AS client_name_ar, m.message FROM chat_messages m JOIN users u ON u.id=m.client_id
    WHERE m.sender_role='client' AND m.read_at IS NULL ${chat.sql} ORDER BY m.client_id, m.id DESC`, chat.params) : [];
  const asked = (await db.all(`SELECT DISTINCT client_id FROM doc_requests`)).map((r) => r.client_id).filter((id) => inScope(scope, [id]));
  const late = (await docRequests(asked)).filter((r) => r.state === 'late').map((r) => ({ client_id: r.client_id, client_name: r.client_name, client_name_ar: r.client_name_ar, days: r.days, docs: r.items.filter((i) => !i.arrived).length }));
  res.json({
    incoming,
    uploads: uploads.map((f) => ({ ...f, folder_path: paths.get(f.folder_id) || '' })),
    inbox: await files('f.inbox=1'),
    expiring: await listExpiries(req, { state: 'alert' }),
    messages, late,
  });
});

/* ------------------------------ performance report (owner only) ------------------------------ */
// One period (a day, 7 days or 30 days) against the one before it and the best of the 12 before it.
// The score is out of 100; a part with nothing to measure in that period is left out and the rest are scaled up.
const PERF_LEN = { day: 1, week: 7, month: 30 };
const PERF_WEIGHTS = { incoming: 25, replies: 25, inbox: 15, volume: 20, expiry: 15 };
const PERF_STAFF_WEIGHTS = { incoming: 25, replies: 25, volume: 20 };
const PERF_PERIODS = 13; // the period itself and the 12 before it
const shiftDay = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const perfScore = (rates, weights) => {
  let sum = 0, w = 0;
  for (const [k, wt] of Object.entries(weights)) if (rates[k] != null) { sum += wt * rates[k]; w += wt; }
  return w ? Math.round((sum / w) * 100) : null;
};

app.get('/api/admin/performance', requireAdmin, async (req, res) => {
  if (!(await isOwner(db, req.user.id))) return res.status(403).json({ error: 'permission_denied' });
  const period = PERF_LEN[req.query.period] ? String(req.query.period) : 'day';
  const len = PERF_LEN[period];
  const today = (await db.get(`SELECT to_char(${CAIRO_TODAY},'YYYY-MM-DD') AS d`)).d;
  const end = String(req.query.end || '') || shiftDay(today, -1);
  if (!isDay(end) || end > today) return res.status(400).json({ error: 'invalid_date' });
  const range = (i) => ({ from: shiftDay(end, -i * len - len + 1), to: shiftDay(end, -i * len) });
  const first = range(PERF_PERIODS - 1 + 4).from; // 4 more periods: the volume baseline of the oldest one
  const span = (col) => `${col} >= ($1::date)::timestamp AT TIME ZONE 'Africa/Cairo' AND ${col} < ($2::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo'`;
  const cairoDay = (col) => `to_char(${col} AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD')`;
  const win = [first, end];

  const [incoming, messages, files, activity, expiries, staff] = await Promise.all([
    // Registered on time = a document linked to it by the end of the second day after it arrived.
    db.all(`SELECT to_char(r.received_date,'YYYY-MM-DD') AS d, r.created_by AS who,
              EXISTS (SELECT 1 FROM incoming_files i WHERE i.incoming_id=r.id AND i.created_at < (r.received_date + 3)::timestamp AT TIME ZONE 'Africa/Cairo') AS ok,
              r.received_date + 3 <= ${CAIRO_TODAY} AS due
            FROM incoming_register r WHERE r.received_date BETWEEN $1::date AND $2::date`, win),
    // Each taxpayer message and the office's first reply after it.
    db.all(`SELECT ${cairoDay('m.created_at')} AS d, rp.sender_id AS who, EXTRACT(EPOCH FROM rp.created_at - m.created_at) / 60 AS mins,
              NOW() - m.created_at >= interval '24 hours' AS due
            FROM chat_messages m
            LEFT JOIN LATERAL (SELECT a.sender_id, a.created_at FROM chat_messages a
                               WHERE a.client_id=m.client_id AND a.sender_role='admin' AND a.created_at > m.created_at ORDER BY a.created_at LIMIT 1) rp ON TRUE
            WHERE m.sender_role='client' AND ${span('m.created_at')}`, win),
    db.all(`SELECT ${cairoDay('f.created_at')} AS d, f.sender_id AS who, s.role, f.inbox
            FROM files f LEFT JOIN users s ON s.id=f.sender_id WHERE ${span('f.created_at')}`, win),
    db.all(`SELECT to_char(day,'YYYY-MM-DD') AS d, user_id AS who, GREATEST(EXTRACT(EPOCH FROM last_seen - first_seen) / 60, 0) AS mins
            FROM staff_activity WHERE day BETWEEN $1::date AND $2::date`, win),
    db.all(`SELECT to_char(expires_on,'YYYY-MM-DD') AS e, to_char(created_at AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS c FROM client_expiries`),
    db.all(`SELECT id, name, name_ar FROM users WHERE role='admin' AND active=1 ORDER BY name, id`),
  ]);

  const inRange = (rows, r, who) => rows.filter((x) => x.d >= r.from && x.d <= r.to && (who == null || x.who === who));
  const office = files.filter((f) => f.role === 'admin' && Number(f.inbox) === 0);
  const fromClients = files.filter((f) => f.role === 'client' || f.role === 'portfolio');
  const uploadsIn = (i, who) => inRange(office, range(i), who).length;

  function measure(i, who = null) {
    const r = range(i);
    const inc = inRange(incoming, r, who);
    const incDue = inc.filter((x) => x.ok || x.due);
    const msgAll = inRange(messages, r);
    const msg = who == null ? msgAll : msgAll.filter((x) => x.who === who);
    const replied = msg.filter((x) => x.mins != null);
    const fast = replied.filter((x) => Number(x.mins) <= 1440);
    const msgDue = who == null ? msg.filter((x) => x.mins != null || x.due) : replied;
    const cf = who == null ? inRange(fromClients, r) : [];
    const uploads = uploadsIn(i, who);
    const base = [1, 2, 3, 4].map((k) => uploadsIn(i + k, who));
    const baseAvg = base.reduce((s, n) => s + n, 0) / base.length;
    const exp = who == null ? expiries.filter((x) => x.c <= r.to) : [];
    const rates = {
      incoming: incDue.length ? inc.filter((x) => x.ok).length / incDue.length : null,
      replies: msgDue.length ? fast.length / msgDue.length : null,
      inbox: cf.length ? cf.filter((f) => Number(f.inbox) === 0).length / cf.length : null,
      volume: baseAvg > 0 ? Math.min(1, uploads / baseAvg) : uploads > 0 ? 1 : null,
      expiry: exp.length ? exp.filter((x) => x.e >= r.to).length / exp.length : null,
    };
    if (who != null) { delete rates.inbox; delete rates.expiry; }
    return {
      ...r,
      score: perfScore(rates, who == null ? PERF_WEIGHTS : PERF_STAFF_WEIGHTS),
      rates,
      incoming: inc.length,
      incoming_ok: inc.filter((x) => x.ok).length,
      messages: msg.length,
      replied: replied.length,
      reply_avg_min: replied.length ? Math.round(replied.reduce((s, x) => s + Number(x.mins), 0) / replied.length) : null,
      client_files: cf.length,
      client_files_filed: cf.filter((f) => Number(f.inbox) === 0).length,
      uploads,
      uploads_base: Math.round(baseAvg * 10) / 10,
      active_min: Math.round(inRange(activity, r, who).reduce((s, x) => s + Number(x.mins), 0)),
    };
  }

  const periods = Array.from({ length: PERF_PERIODS }, (_, i) => measure(i));
  let best = null;
  // Only a period with real work in it can be the best one (not a quiet one scored on expiry dates alone).
  const worked = (p) => p.incoming + p.messages + p.uploads + p.client_files > 0;
  for (let i = 1; i < periods.length; i++) if (periods[i].score != null && worked(periods[i]) && (best == null || periods[i].score > periods[best].score)) best = i;

  // What is still waiting now, whatever the period.
  const [noDocs, inbox, unanswered] = await Promise.all([
    db.all(`SELECT r.id, r.ref_year, r.ref_no, r.taxpayer_name, r.subject, to_char(r.received_date,'YYYY-MM-DD') AS received_date, (${CAIRO_TODAY} - r.received_date)::int AS days
            FROM incoming_register r WHERE NOT EXISTS (SELECT 1 FROM incoming_files i WHERE i.incoming_id=r.id) ORDER BY r.received_date, r.id`),
    db.all(`SELECT f.id, f.name, c.name AS client_name, c.name_ar AS client_name_ar, ${cairoDay('f.created_at')} AS day
            FROM files f JOIN users c ON c.id=f.client_id WHERE f.inbox=1 ORDER BY f.created_at`),
    db.all(`SELECT * FROM (SELECT DISTINCT ON (m.client_id) m.client_id, c.name AS client_name, c.name_ar AS client_name_ar, m.sender_role,
              ${cairoDay('m.created_at')} AS day, to_char(m.created_at AT TIME ZONE 'Africa/Cairo','HH24:MI') AS time, left(m.message, 140) AS message
            FROM chat_messages m JOIN users c ON c.id=m.client_id ORDER BY m.client_id, m.created_at DESC) z WHERE sender_role='client' ORDER BY day, time`),
  ]);
  const cur = range(0);
  const done = await db.all(`SELECT r.ref_year, r.ref_no, r.taxpayer_name, r.subject, to_char(r.received_date,'YYYY-MM-DD') AS received_date, u.name AS by_name, u.name_ar AS by_name_ar,
            (SELECT count(*) FROM incoming_files i WHERE i.incoming_id=r.id)::int AS docs
          FROM incoming_register r LEFT JOIN users u ON u.id=r.created_by WHERE r.received_date BETWEEN $1::date AND $2::date ORDER BY r.received_date, r.id`, [cur.from, cur.to]);

  res.json({
    period, len, today, weights: PERF_WEIGHTS, staff_weights: PERF_STAFF_WEIGHTS,
    periods, best,
    staff: staff.map((s) => ({ id: s.id, name: s.name, name_ar: s.name_ar, now: measure(0, s.id), before: measure(1, s.id) }))
      .filter((s) => s.now.incoming + s.now.replied + s.now.uploads + s.now.active_min + s.before.incoming + s.before.replied + s.before.uploads > 0),
    incoming: done,
    waiting: { no_docs: noDocs, inbox, unanswered, expiring: await listExpiries(req, { state: 'alert' }) },
  });
});

/* ------------------------------ portal settings ------------------------------ */
app.get('/api/settings', requireAdmin, async (req,res)=>{
  if(!(await requirePermission(req,res,'settings')))return res.status(403).json({error:'permission_denied'}); const rows=await db.all(`SELECT key,value,updated_at FROM portal_settings WHERE key LIKE 'brand.%' ORDER BY key`); res.json({settings:Object.fromEntries(rows.map(r=>[r.key,r.value]))});
});
app.put('/api/settings', requireAdmin, async (req,res)=>{
  if(!(await requirePermission(req,res,'settings')))return res.status(403).json({error:'permission_denied'}); const allowed=['brand.name_en','brand.name_ar','brand.tagline_en','brand.tagline_ar'];
  for(const key of allowed){if(req.body && req.body[key]!==undefined){const value=U.sanitizeName(String(req.body[key]),200);await db.run(`INSERT INTO portal_settings(key,value,updated_by) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[key,value,req.user.id]);}}
  await audit(req,'settings_updated','settings',null,{keys:allowed.filter(k=>req.body&&req.body[k]!==undefined)}); res.json({ok:true});
});

/* -------------------------------- file notes -------------------------------- */
app.get('/api/admin/files/:id/notes', requireAdmin, async (req,res)=>{
  const id=Number(req.params.id);
  const f=await db.get(`SELECT id,client_id,name FROM files WHERE id=$1`,[id]);
  if(!f)return res.status(404).json({error:'not_found'});
  if(!(await requirePermission(req,res,'view_files',f.client_id)))return res.status(403).json({error:'permission_denied'});
  const notes=await db.all(`
    SELECT n.id,n.file_id,n.note,n.created_at,n.author_id,u.name AS author_name,
           EXISTS(SELECT 1 FROM file_note_reads r WHERE r.note_id=n.id AND r.admin_id=$2) AS is_read
    FROM file_notes n LEFT JOIN users u ON u.id=n.author_id
    WHERE n.file_id=$1 ORDER BY n.created_at ASC
  `,[id,req.user.id]);
  await db.run(`INSERT INTO file_note_reads(note_id,admin_id) SELECT n.id,$2 FROM file_notes n WHERE n.file_id=$1 ON CONFLICT(note_id,admin_id) DO NOTHING`,[id,req.user.id]);
  res.json({file:f,notes});
});

app.post('/api/admin/files/:id/notes', requireAdmin, async (req,res)=>{
  const id=Number(req.params.id);
  const f=await db.get(`SELECT id,client_id,name FROM files WHERE id=$1`,[id]);
  if(!f)return res.status(404).json({error:'not_found'});
  if(!(await requirePermission(req,res,'view_files',f.client_id)))return res.status(403).json({error:'permission_denied'});
  const note=String(req.body?.note||'').trim().slice(0,2000);
  if(!note)return res.status(400).json({error:'empty_note'});
  const r=await db.run(`INSERT INTO file_notes(file_id,author_id,note) VALUES($1,$2,$3) RETURNING id,created_at`,[id,req.user.id,note]);
  await audit(req,'file_note_created','file',id,{});
  res.json({ok:true,note:{id:r.rows[0].id,created_at:r.rows[0].created_at}});
});

app.delete('/api/admin/files/:id/notes/:noteId', requireAdmin, async (req,res)=>{
  const id=Number(req.params.id), noteId=Number(req.params.noteId);
  if(!Number.isInteger(noteId) || noteId<=0) return res.status(400).json({error:'invalid_id'});
  const f=await db.get(`SELECT id,client_id FROM files WHERE id=$1`,[id]);
  if(!f)return res.status(404).json({error:'not_found'});
  if(!(await requirePermission(req,res,'view_files',f.client_id)))return res.status(403).json({error:'permission_denied'});
  if(!(await requirePermission(req,res,'delete_notes',f.client_id)))return res.status(403).json({error:'permission_denied'});
  const r=await db.run(`DELETE FROM file_notes WHERE id=$1 AND file_id=$2`,[noteId,id]);
  if(!r.rowCount)return res.status(404).json({error:'not_found'});
  await audit(req,'file_note_deleted','file',id,{note_id:noteId});
  res.json({ok:true});
});

/* --------------------------------- download ---------------------------------- */
app.get('/api/download-status/:dl', requireAuth, (req, res) => {
  const d = downloads.get(req.params.dl);
  res.json({ state: d && d.uid === req.user.id ? d.state : 'wait' });
});
app.get('/api/file/:id/download', async (req, res) => {
  const f = await db.get(`SELECT * FROM files WHERE id=$1`, [req.params.id]);
  if (!f) return res.status(404).json({ error: 'not_found' });

  const u = req.user;
  const allowed =
    u && ((u.role === 'admin' && await can(db, u, 'view_files', f.client_id)) || (u.role === 'client' && ((f.inbox === 0 && f.client_id === u.id && (await clientFolderFilter(u.id))(f.folder_id)) || f.sender_id === u.id)));

  if (!allowed) return res.status(403).json({ error: 'not_allowed' });

  const wantsInline = req.query.disposition === 'inline' && PREVIEWABLE_MIMES.has(String(f.mime || '').toLowerCase());
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // The site-wide X-Frame-Options:DENY (set above for every response) also blocks
  // our own preview <iframe> from loading a PDF here. Relax it to same-origin only,
  // and only for an actual inline preview response — plain downloads keep the default.
  if (wantsInline) res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (u.role === 'admin') await auditOpened(req, f, wantsInline ? 'file_opened' : 'file_downloaded');
  await downloadFile(f.stored, res, f.name, f.mime, wantsInline ? 'inline' : 'attachment');
});

/* -------------------------------- OAuth2 Callbacks --------------------------- */
// Connecting Drive decides where every future upload is stored, so only the owner
// may do it, and the callback must carry the state issued to this owner's session.
const DRIVE_TOKEN_KEY = 'google.refresh_token';
const OWNER_ONLY_DRIVE_MSG ='Only the portal owner can connect Google Drive. Log in as the owner and try again.';

// Google requires an absolute URL; fall back to this server's own callback when the
// configured value isn't one. Google still only accepts URIs registered for the client.
function driveRedirectUri(req) {
  const configured = String(process.env.GOOGLE_REDIRECT_URI || '').trim();
  if (/^https?:\/\//i.test(configured)) return configured;
  return `${req.protocol}://${req.get('host')}/auth/google/callback`;
}

app.get('/auth/google/connect', async (req, res) => {
  if (!req.user || req.user.role !== 'admin' || !(await isOwner(db, req.user.id))) return res.status(403).send(OWNER_ONLY_DRIVE_MSG);
  req.session.oauthState = crypto.randomBytes(24).toString('hex');
  req.session.oauthRedirect = driveRedirectUri(req);
  res.redirect(getAuthUrl(req.session.oauthState, req.session.oauthRedirect));
});

app.get('/auth/google/callback', async (req, res) => {
  if (!req.user || req.user.role !== 'admin' || !(await isOwner(db, req.user.id))) return res.status(403).send(OWNER_ONLY_DRIVE_MSG);
  const expected = req.session.oauthState;
  const redirectUri = req.session.oauthRedirect;
  req.session.oauthState = null;
  req.session.oauthRedirect = null;
  if (!expected || req.query.state !== expected) return res.status(400).send('This Google Drive connection link is invalid or expired. Start again from /auth/google/connect.');
  const code = req.query.code;
  if (!code) return res.status(400).send('Missing authorization code');
  try {
    const tokens = await getTokens(code, redirectUri);
    const refreshToken = tokens.refresh_token;
    if (!refreshToken) {
      return res.status(400).send(`<div style="font-family:sans-serif;max-width:560px;margin:50px auto;line-height:1.5;">Google did not return a new token. Remove this app's access at myaccount.google.com/permissions, then open /auth/google/connect again.</div>`);
    }
    // Stored in the database so it survives restarts; env vars can't be changed from here.
    await db.run(`INSERT INTO portal_settings(key,value,updated_by) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_by=EXCLUDED.updated_by,updated_at=NOW()`, [DRIVE_TOKEN_KEY, refreshToken, req.user.id]);
    process.env.GOOGLE_REFRESH_TOKEN = refreshToken;
    await audit(req, 'google_drive_connected', 'settings', null, {});
    res.send(`
      <div style="font-family:sans-serif;max-width:560px;margin:50px auto;padding:24px;border:1px solid #e0e0e0;border-radius:8px;text-align:center;">
        <h2 style="color:#10b981;margin-bottom:10px;">✓ Google Drive Connected!</h2>
        <p style="color:#4b5563;line-height:1.5;">Uploads will now be stored in your Google Drive folder. The connection is saved and stays active after restarts.</p>
        <a href="/admin" style="display:inline-block;margin-top:15px;padding:10px 20px;background:#4f46e5;color:#fff;text-decoration:none;border-radius:6px;font-weight:600;">Return to Admin Panel</a>
      </div>
    `);
  } catch (err) {
    res.status(500).send('OAuth Error: ' + err.message);
  }
});

/* -------------------------------- static & page routes ----------------------- */
// The link in a report sent on WhatsApp: the report itself, with a button to save it as PDF.
app.get('/r/:token', async (req, res, next) => {
  const r = /^[\w-]{20,40}$/.test(req.params.token) ? await db.get(`SELECT title, lang, html FROM report_shares WHERE token=$1`, [req.params.token]) : null;
  if (!r) return next();
  const ar = r.lang !== 'en';
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  const brand = Object.fromEntries((await db.all(`SELECT key, value FROM portal_settings WHERE key LIKE 'brand.%'`)).map((x) => [x.key.slice(6), x.value])), l = ar ? 'ar' : 'en';
  const office = `${brand['name_' + l] || ''} — ${brand['tagline_' + l] || ''}`.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  res.type('html').send(`<!doctype html>
<html lang="${ar ? 'ar' : 'en'}" dir="${ar ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=840">
<meta name="robots" content="noindex">
<title>${String(r.title).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)} — ${office}</title>
<link rel="icon" type="image/png" href="/assets/favicon.png">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Alexandria:wght@300;400;500;600;700&display=swap">
<link rel="stylesheet" href="/css/style.css">
</head>
<body class="app-body report-view">
<div class="rv-bar"><span>${office}</span><button type="button" class="btn primary" id="rvPdf">${ar ? '⬇ تحميل PDF / طباعة' : '⬇ Download PDF / Print'}</button></div>
<main class="content">${r.html}</main>
<script src="/js/report-view.js"></script>
</body>
</html>`);
});
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/client', (req, res) => res.sendFile(path.join(__dirname, 'public', 'client.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Scripts and styles are checked with the server on every load, so a new version reaches everyone at once.
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], setHeaders: (res, file) => { if (/\.(js|css|html)$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); } }));

app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

function driveErrorCode(err) {
  const msg = String((err && err.message) || '');
  const googleErr = err && err.response && err.response.data && err.response.data.error;
  if (/GOOGLE_REFRESH_TOKEN|GOOGLE_DRIVE_FOLDER_ID/.test(msg) || ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(googleErr || msg)) return 'drive_auth_failed';
  if (err && err.config && String(err.config.url || '').includes('googleapis.com')) return 'drive_error';
  return null;
}

app.use((err, req, res, next) => {
  const driveCode = driveErrorCode(err);
  console.error(driveCode ? `[drive] ${driveCode} on ${req.method} ${req.path}: ${err.message}` : err);
  if (res.headersSent) return next(err);
  if (driveCode) return res.status(driveCode === 'drive_auth_failed' ? 503 : 502).json({ error: driveCode });
  res.status(500).json({ error: 'server_error' });
});

/* -------------------------------- start -------------------------------------- */
// The key that signs login cookies. SESSION_SECRET from the host wins. Without it the
// portal makes a random one once and keeps it in the database, so it survives restarts
// and is never the old fallback that was written in this (public) code.
const OLD_DEFAULT_SECRET = '2p184p5y0q2e3h0l3w52200a462n3b1n474j0g2j';
const SESSION_SECRET_KEY = 'session.secret';
async function loadSessionSecret() {
  const env = String(process.env.SESSION_SECRET || '');
  if (env.length >= 16 && env !== OLD_DEFAULT_SECRET) return env;
  console.warn('[boot] SESSION_SECRET is missing or too short; using the secret stored in the database.');
  await db.run(`INSERT INTO portal_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING`, [SESSION_SECRET_KEY, crypto.randomBytes(48).toString('hex')]);
  return (await db.get(`SELECT value FROM portal_settings WHERE key=$1`, [SESSION_SECRET_KEY])).value;
}

async function startServer() {
  await initDb();
  sessionKeys.push(await loadSessionSecret());
  await bootstrapAdmin();
  // A token saved by reconnecting from the portal is newer than the one in the env.
  const saved = await db.get(`SELECT value FROM portal_settings WHERE key=$1`, [DRIVE_TOKEN_KEY]);
  if (saved && saved.value) process.env.GOOGLE_REFRESH_TOKEN = saved.value;

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Consulting Office Portal running on http://0.0.0.0:${PORT}`);
  });
  addLegalDocs(LEGAL_ADDED_KEY, (n) => !FolderCase.isSpecial(n), false).then(requireLegalDocs).then(requireAnalyses)
    .then(() => addLegalDocs(CASE_ADDED_KEY, FolderCase.isSpecial, true)).then(rolloverYear);
  setInterval(rolloverYear, 60 * 60 * 1000).unref();
}

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

// Exit so the host restarts us, instead of idling with no port bound.
startServer().catch((err) => {
  console.error('[boot] Failed to start:', err);
  process.exit(1);
});
