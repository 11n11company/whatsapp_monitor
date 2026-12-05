const crypto = require('crypto');
const config = require('../../src/config/env');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const FORBIDDEN_HOST_RE = /supabase\.com|pooler|railway|amazonaws\.com|render\.com|neon\.tech|prod/i;

/**
 * Enforces an explicit non-production database safety guard before executing
 * real PostgreSQL integration, crash, or recovery tests.
 * Never prints passwords or full connection URLs.
 */
function assertSafeTestDatabase({ requiredDatabase = 'whatsapp_monitor_test' } = {}) {
  const host = String(config.db.host || '').trim();
  const port = Number(config.db.port || 5432);
  const database = String(config.db.database || '').trim();
  const rawUrl = String(config.db.url || '');

  if (config.env === 'production') {
    throw new Error('[TestDBGuard] Refusing to run destructive test when NODE_ENV=production.');
  }
  if (!LOCAL_HOSTS.has(host.toLowerCase()) || FORBIDDEN_HOST_RE.test(host) || FORBIDDEN_HOST_RE.test(rawUrl)) {
    throw new Error(`[TestDBGuard] Refusing non-local or cloud database host "${host}".`);
  }
  if (requiredDatabase && database !== requiredDatabase) {
    throw new Error(
      `[TestDBGuard] Refusing destructive test on database "${database}". Expected isolated DB "${requiredDatabase}".`
    );
  }
  if (!database || database === 'postgres') {
    throw new Error(`[TestDBGuard] Refusing destructive test against system database "${database}".`);
  }

  return {
    host,
    port,
    database,
    user: config.db.user,
    safe: true,
    fingerprint: crypto.createHash('sha256').update(`${host}:${port}/${database}`).digest('hex').slice(0, 12),
  };
}

module.exports = { assertSafeTestDatabase };
