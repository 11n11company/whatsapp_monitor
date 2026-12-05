/**
 * Persistent, encrypted, file-based staging for live WhatsApp messages (independent of PostgreSQL).
 *
 * - Atomic writes: write `<id>.tmp` (exclusive), fsync file, rename to `<id>.spool`, fsync directory.
 * - Startup recovery: leftover `.tmp` files are decrypted and validated; complete records are promoted
 *   to `.spool`, anything invalid is moved to `corrupt/`. Nothing is deleted.
 * - Encrypted at rest (AES-256-GCM via sessionCrypto) with a key HKDF-derived from an explicit env secret
 *   (LIVE_SPOOL_ENCRYPTION_KEY or SESSION_ENCRYPTION_KEY) with its own salt and info label.
 *   Missing, short or known-insecure secrets make the spool unavailable; the secret is never logged.
 * - Bounded: all files (pending, temporary, quarantined) count toward WA_LIVE_SPOOL_MAX_MB.
 * - Durable only inside the Railway volume (RAILWAY_VOLUME_MOUNT_PATH) when running on Railway.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sessionCrypto = require('./sessionCrypto');

const SPOOL_EXT = '.spool';
const TMP_EXT = '.tmp';
const KEY_SALT = 'whatsapp-monitor-live-spool-v1';
const KEY_INFO = 'aes-256-gcm-live-spool';
const MIN_KEY_LENGTH = 32;
const INSECURE_DEFAULT_KEYS = ['whatsapp_monitor_aes_256_gcm_session_key_secret_2025'];
const DEFAULT_MAX_MB = 256;
const UUID_RE = /^[0-9a-f-]{36}$/i;
const DIR_SYNC_IGNORED = new Set(['EISDIR', 'EPERM', 'EACCES', 'EINVAL']);

/** Explicit secret only (no implicit config defaults). Returns a reason code instead of the value. */
function keyStatus() {
  const secret = process.env.LIVE_SPOOL_ENCRYPTION_KEY || process.env.SESSION_ENCRYPTION_KEY || '';
  if (!secret) return { ok: false, reason: 'encryption_key_missing' };
  if (secret.length < MIN_KEY_LENGTH || INSECURE_DEFAULT_KEYS.includes(secret)) return { ok: false, reason: 'encryption_key_invalid' };
  return { ok: true, secret };
}

let cachedKey = null;
let cachedKeySource = null;
function spoolKey() {
  const ks = keyStatus();
  if (!ks.ok) throw Object.assign(new Error('live spool encryption key unavailable'), { code: ks.reason });
  if (cachedKey && cachedKeySource === ks.secret) return cachedKey;
  cachedKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(ks.secret, 'utf8'), Buffer.from(KEY_SALT), Buffer.from(KEY_INFO), 32));
  cachedKeySource = ks.secret;
  return cachedKey;
}

function fsyncDir(dir) {
  let fd = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    // Directory fsync is unsupported on some platforms (e.g. Windows); file fsync still applies
    if (!DIR_SYNC_IGNORED.has(err.code)) throw err;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function writeDurable(file, buffer) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

class LiveMessageSpool {
  constructor({ dir = process.env.WA_LIVE_SPOOL_DIR, enabled = process.env.WA_LIVE_SPOOL_ENABLED !== 'false', maxBytes, requireVolume = Boolean(process.env.RAILWAY_ENVIRONMENT) } = {}) {
    this.dir = dir ? path.resolve(dir) : null;
    this.enabled = enabled;
    const mb = parseInt(process.env.WA_LIVE_SPOOL_MAX_MB || '', 10);
    this.maxBytes = maxBytes ?? (Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_MB) * 1024 * 1024;
    this.requireVolume = requireVolume;
    this.leftoversRecovered = false;
  }

  /**
   * Explicit availability. Never claims durability for storage outside the configured volume.
   * @returns {{available: boolean, reason: string|null}}
   */
  status() {
    if (!this.enabled) return { available: false, reason: 'disabled' };
    const ks = keyStatus();
    if (!ks.ok) return { available: false, reason: ks.reason };
    if (!this.dir) return { available: false, reason: 'dir_not_configured' };
    if (this.requireVolume) {
      if (!process.env.RAILWAY_VOLUME_MOUNT_PATH) return { available: false, reason: 'volume_not_configured' };
      try {
        const mount = fs.realpathSync(process.env.RAILWAY_VOLUME_MOUNT_PATH);
        fs.mkdirSync(this.dir, { recursive: true });
        const real = fs.realpathSync(this.dir);
        if (!(real === mount || real.startsWith(mount + path.sep))) {
          return { available: false, reason: 'dir_outside_volume' };
        }
        if (!this._volumeLogged) {
          // Diagnostic only: volume name is not a secret; mount path is logged as a location, not content
          console.log(`[LiveMessageSpool] Railway volume "${process.env.RAILWAY_VOLUME_NAME || 'unnamed'}" verified for live spool`);
          this._volumeLogged = true;
        }
      } catch {
        return { available: false, reason: 'volume_mount_missing' };
      }
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const probe = path.join(this.dir, `.probe-${process.pid}${TMP_EXT}`);
      writeDurable(probe, Buffer.from('ok'));
      fs.unlinkSync(probe);
      return { available: true, reason: null };
    } catch (err) {
      return { available: false, reason: err.code === 'ENOSPC' ? 'disk_full' : 'dir_unavailable' };
    }
  }

  _accountDir(salespersonId) {
    if (!UUID_RE.test(String(salespersonId))) {
      throw Object.assign(new Error('invalid salesperson id'), { code: 'SPOOL_INVALID_ID' });
    }
    return path.join(this.dir, salespersonId);
  }

  /** Counts every file in the spool: pending, temporary and quarantined. */
  _bytesUsed(dir = this.dir) {
    let total = 0;
    if (!fs.existsSync(dir)) return 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += this._bytesUsed(full);
      } else {
        try {
          total += fs.statSync(full).size;
        } catch {
          // removed concurrently
        }
      }
    }
    return total;
  }

  /** A record is complete only if every field replay relies on is present and consistent with its location. */
  static _isComplete(rec, salespersonId, id) {
    return Boolean(
      rec &&
        typeof rec === 'object' &&
        rec.id === id &&
        rec.salespersonId === salespersonId &&
        Number.isInteger(rec.accountEpoch) &&
        rec.accountEpoch >= 1 &&
        typeof rec.createdAt === 'string' &&
        rec.rawMsg &&
        rec.rawMsg.key &&
        typeof rec.rawMsg.key.id === 'string' &&
        typeof rec.rawMsg.key.remoteJid === 'string'
    );
  }

  /**
   * Durably stage one record. Resolves only after file fsync, rename and directory fsync.
   * @param {Object} record {salespersonId, accountEpoch, pairedJid, rawMsg}
   * @returns {string} record id
   */
  stage(record) {
    const id = crypto.randomUUID();
    const dir = this._accountDir(record.salespersonId);
    const payload = sessionCrypto.encrypt(
      Buffer.from(JSON.stringify({ ...record, id, createdAt: new Date().toISOString(), attempts: 0, nextAttemptAt: 0 }), 'utf8'),
      spoolKey()
    );
    if (this._bytesUsed() + payload.length > this.maxBytes) {
      throw Object.assign(new Error('live spool capacity exceeded'), { code: 'SPOOL_FULL' });
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${id}${TMP_EXT}`);
    const finalPath = path.join(dir, `${id}${SPOOL_EXT}`);
    writeDurable(tmp, payload);
    fs.renameSync(tmp, finalPath);
    fsyncDir(dir);
    return id;
  }

  /** Reads and decrypts one record file. Invalid files are quarantined to `corrupt/`, never deleted. */
  _read(salespersonId, file) {
    const full = path.join(this._accountDir(salespersonId), file);
    const id = file.slice(0, -SPOOL_EXT.length);
    let rec = null;
    try {
      rec = JSON.parse(sessionCrypto.decrypt(fs.readFileSync(full), spoolKey()).toString('utf8'));
    } catch (err) {
      if (err.code === 'encryption_key_missing' || err.code === 'encryption_key_invalid') throw err;
      this.quarantine(salespersonId, file, 'unreadable', 'corrupt');
      return null;
    }
    if (!LiveMessageSpool._isComplete(rec, salespersonId, id)) {
      this.quarantine(salespersonId, file, 'incomplete_record', 'corrupt');
      return null;
    }
    return rec;
  }

  /**
   * Promotes complete leftover `.tmp` files from an interrupted write; quarantines invalid ones.
   * Safe to run repeatedly: a record id is only ever present once as `.spool`.
   * @returns {{promoted: number, quarantined: number}}
   */
  recoverLeftovers() {
    const out = { promoted: 0, quarantined: 0 };
    if (!this.dir || !fs.existsSync(this.dir)) return out;
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
      const accountDir = path.join(this.dir, entry.name);
      for (const file of fs.readdirSync(accountDir).filter((f) => f.endsWith(TMP_EXT))) {
        const id = file.slice(0, -TMP_EXT.length);
        try {
          const rec = JSON.parse(sessionCrypto.decrypt(fs.readFileSync(path.join(accountDir, file)), spoolKey()).toString('utf8'));
          if (!LiveMessageSpool._isComplete(rec, entry.name, id)) throw new Error('incomplete');
          // Same id replaces the older .spool atomically: never two copies of one record
          fs.renameSync(path.join(accountDir, file), path.join(accountDir, `${id}${SPOOL_EXT}`));
          fsyncDir(accountDir);
          out.promoted++;
        } catch (err) {
          if (err.code === 'encryption_key_missing' || err.code === 'encryption_key_invalid') throw err;
          this.quarantine(entry.name, file, 'leftover_invalid', 'corrupt');
          out.quarantined++;
        }
      }
    }
    this.leftoversRecovered = true;
    return out;
  }

  /**
   * Returns at most one due record per salesperson (fair round-robin across accounts).
   */
  listDue(now = Date.now()) {
    const out = [];
    if (!this.dir || !fs.existsSync(this.dir)) return out;
    for (const acct of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!acct.isDirectory() || !UUID_RE.test(acct.name)) continue;
      const files = fs.readdirSync(path.join(this.dir, acct.name)).filter((f) => f.endsWith(SPOOL_EXT)).sort();
      for (const file of files) {
        const rec = this._read(acct.name, file);
        if (!rec) continue;
        if ((rec.nextAttemptAt || 0) > now) continue;
        out.push({ ...rec, _file: file });
        break;
      }
    }
    return out;
  }

  /** Diagnostics: count pending spool files for one salesperson (names only; nothing is decrypted). */
  countPending(salespersonId) {
    try {
      if (!this.dir || !UUID_RE.test(String(salespersonId))) return 0;
      return fs.readdirSync(this._accountDir(salespersonId)).filter((f) => f.endsWith(SPOOL_EXT)).length;
    } catch {
      return 0;
    }
  }

  /** Remove a record only after a successful database commit (or explicit rejection). */
  remove(salespersonId, id) {
    try {
      fs.unlinkSync(path.join(this._accountDir(salespersonId), `${id}${SPOOL_EXT}`));
      fsyncDir(this._accountDir(salespersonId));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  /** Records a failed replay attempt with bounded exponential backoff (atomic rewrite). */
  markAttempt(record) {
    const attempts = (record.attempts || 0) + 1;
    const delayMs = Math.min(300000, 2000 * Math.pow(2, Math.min(attempts, 8)));
    const next = { ...record, attempts, nextAttemptAt: Date.now() + delayMs };
    delete next._file;
    const dir = this._accountDir(record.salespersonId);
    const tmp = path.join(dir, `${record.id}${TMP_EXT}`);
    writeDurable(tmp, sessionCrypto.encrypt(Buffer.from(JSON.stringify(next), 'utf8'), spoolKey()));
    fs.renameSync(tmp, path.join(dir, `${record.id}${SPOOL_EXT}`));
    fsyncDir(dir);
    return attempts;
  }

  /** Move a record aside for inspection instead of discarding it. */
  quarantine(salespersonId, file, reason, bucket = 'rejected') {
    const from = path.join(this._accountDir(salespersonId), file);
    const to = path.join(this.dir, bucket, salespersonId);
    fs.mkdirSync(to, { recursive: true });
    try {
      fs.renameSync(from, path.join(to, `${Date.now()}-${file}`));
      fsyncDir(to);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return reason;
  }
}

let spoolInstance = null;
function getLiveSpool() {
  if (!spoolInstance) spoolInstance = new LiveMessageSpool();
  return spoolInstance;
}
function setLiveSpool(instance) {
  spoolInstance = instance;
}

module.exports = { LiveMessageSpool, getLiveSpool, setLiveSpool, keyStatus };
