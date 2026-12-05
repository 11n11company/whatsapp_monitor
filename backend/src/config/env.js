const dotenv = require('dotenv');
const path = require('path');

// Load environment variables from .env file (support both root and backend directory)
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

// Safe URL parsing for DATABASE_URL with percent-decoded credentials
function parseDatabaseUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return {
      host: parsed.hostname,
      port: parsed.port ? parseInt(parsed.port, 10) : 5432,
      database: parsed.pathname ? parsed.pathname.replace(/^\//, '') : 'postgres',
      user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      sslRequired:
        parsed.searchParams.get('sslmode') === 'require' ||
        rawUrl.includes('supabase') ||
        rawUrl.includes('pooler'),
    };
  } catch {
    return null;
  }
}

const parsedDbUrl = parseDatabaseUrl(process.env.DATABASE_URL);

const VALID_HISTORY_SYNC_MODES = ['recent', 'compatibility'];

function parseHistorySyncConfig() {
  const rawMode = (process.env.WA_HISTORY_SYNC_MODE || 'recent').trim().toLowerCase();
  const mode = VALID_HISTORY_SYNC_MODES.includes(rawMode) ? rawMode : 'recent';
  if (process.env.WA_HISTORY_SYNC_MODE && !VALID_HISTORY_SYNC_MODES.includes(rawMode)) {
    console.warn(`[Config] Invalid WA_HISTORY_SYNC_MODE="${process.env.WA_HISTORY_SYNC_MODE}", falling back to "recent".`);
  }

  let hours = 72;
  if (process.env.WA_HISTORY_SYNC_HOURS !== undefined && process.env.WA_HISTORY_SYNC_HOURS !== '') {
    const parsedHours = parseInt(process.env.WA_HISTORY_SYNC_HOURS, 10);
    if (Number.isFinite(parsedHours) && parsedHours > 0 && parsedHours <= 8760) {
      hours = parsedHours;
    } else {
      console.warn(`[Config] Invalid WA_HISTORY_SYNC_HOURS="${process.env.WA_HISTORY_SYNC_HOURS}", falling back to 72.`);
    }
  } else if (process.env.HISTORY_SYNC_DAYS !== undefined && process.env.HISTORY_SYNC_DAYS !== '') {
    const parsedDays = parseInt(process.env.HISTORY_SYNC_DAYS, 10);
    if (Number.isFinite(parsedDays) && parsedDays > 0 && parsedDays <= 365) {
      hours = parsedDays * 24;
    }
  }

  let batchSize = 100;
  if (process.env.WA_HISTORY_BATCH_SIZE !== undefined && process.env.WA_HISTORY_BATCH_SIZE !== '') {
    const parsedBatch = parseInt(process.env.WA_HISTORY_BATCH_SIZE, 10);
    if (Number.isFinite(parsedBatch) && parsedBatch >= 1 && parsedBatch <= 500) {
      batchSize = parsedBatch;
    } else {
      console.warn(`[Config] Invalid WA_HISTORY_BATCH_SIZE="${process.env.WA_HISTORY_BATCH_SIZE}", falling back to 100.`);
    }
  }

  return {
    mode,
    hours,
    batchSize,
    maxFutureSkewMs: 5 * 60 * 1000,
    syncFullHistory: mode === 'compatibility',
  };
}

function parseIntInRange(envName, fallback, min, max) {
  const raw = process.env[envName];
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
    return parsed;
  }
  console.warn(`[Config] Invalid ${envName}="${raw}", falling back to ${fallback}.`);
  return fallback;
}

function parseQueueConfig() {
  const maxPendingBytesMb = parseIntInRange('WA_HISTORY_QUEUE_MAX_MB', 32, 1, 256);
  const explicitBytes = process.env.WA_HISTORY_QUEUE_MAX_BYTES;
  let maxPendingBytes = maxPendingBytesMb * 1024 * 1024;
  if (explicitBytes !== undefined && explicitBytes !== '') {
    const parsedBytes = parseInt(explicitBytes, 10);
    if (Number.isFinite(parsedBytes) && parsedBytes >= 65536 && parsedBytes <= 268435456) {
      maxPendingBytes = parsedBytes;
    } else {
      console.warn(`[Config] Invalid WA_HISTORY_QUEUE_MAX_BYTES="${explicitBytes}", falling back to ${maxPendingBytes}.`);
    }
  }

  const highWaterPct = parseIntInRange('WA_HISTORY_QUEUE_HIGH_WATER_PCT', 80, 30, 95);
  const lowWaterPctRaw = parseIntInRange('WA_HISTORY_QUEUE_LOW_WATER_PCT', 50, 10, 90);
  const lowWaterPct = Math.min(lowWaterPctRaw, Math.max(10, highWaterPct - 10));

  return {
    historyWorkerConcurrency: parseIntInRange('WA_HISTORY_WORKER_CONCURRENCY', 2, 1, 8),
    historyMaxActivePerSession: parseIntInRange('WA_HISTORY_MAX_ACTIVE_PER_SESSION', 1, 1, 2),
    historyQueueMaxChunks: parseIntInRange('WA_HISTORY_QUEUE_MAX_CHUNKS', 32, 2, 500),
    historyQueueMaxMessages: parseIntInRange('WA_HISTORY_QUEUE_MAX_MESSAGES', 25000, 50, 250000),
    historyQueueMaxBytes: maxPendingBytes,
    historyQueueHighWaterPct: highWaterPct,
    historyQueueLowWaterPct: lowWaterPct,
    historyStarvationMaxWaitMs: parseIntInRange('WA_HISTORY_STARVATION_MAX_WAIT_MS', 5000, 200, 60000),
    historyLiveYieldMs: parseIntInRange('WA_HISTORY_LIVE_YIELD_MS', 10, 0, 500),
    mediaWorkerConcurrency: parseIntInRange('WA_MEDIA_WORKER_CONCURRENCY', 2, 1, 8),
    mediaQueueMaxJobs: parseIntInRange('WA_MEDIA_QUEUE_MAX_JOBS', 500, 10, 10000),
    mediaDownloadTimeoutMs: parseIntInRange('WA_MEDIA_DOWNLOAD_TIMEOUT_MS', 15000, 500, 120000),
    mediaMaxRetries: parseIntInRange('WA_MEDIA_MAX_RETRIES', 2, 0, 5),
    shutdownGraceMs: parseIntInRange('WA_SHUTDOWN_GRACE_MS', 4000, 250, 25000),
    durableQueueMaxJobs: parseIntInRange('WA_DURABLE_QUEUE_MAX_JOBS', 2000, 10, 50000),
    durableQueueMaxBytes: parseIntInRange('WA_DURABLE_QUEUE_MAX_BYTES', 134217728, 65536, 1073741824),
    durableQueueHighWaterPct: parseIntInRange('WA_DURABLE_QUEUE_HIGH_WATER_PCT', 80, 30, 95),
    durableQueueLowWaterPct: parseIntInRange('WA_DURABLE_QUEUE_LOW_WATER_PCT', 50, 10, 90),
    durableJobLeaseMs: parseIntInRange('WA_DURABLE_JOB_LEASE_MS', 60000, 1000, 600000),
    durableJobMaxAttempts: parseIntInRange('WA_DURABLE_JOB_MAX_ATTEMPTS', 5, 1, 20),
    durableCompletedRetentionHours: parseIntInRange('WA_DURABLE_COMPLETED_RETENTION_HOURS', 24, 1, 720),
    durableMediaMaxJobs: parseIntInRange('WA_DURABLE_MEDIA_MAX_JOBS', 2000, 10, 50000),
    durableMediaTtlHours: parseIntInRange('WA_DURABLE_MEDIA_TTL_HOURS', 168, 1, 720),
    sessionLeaseMs: parseIntInRange('WA_SESSION_LEASE_MS', 45000, 2000, 300000),
  };
}

function parseBooleanFlag(envName, fallback) {
  const raw = process.env[envName];
  if (raw === undefined || raw === '') return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  console.warn(`[Config] Invalid boolean ${envName}="${raw}", falling back to ${fallback}.`);
  return fallback;
}

function parseAuthPersistenceConfig() {
  const coalesceMs = parseIntInRange('WA_AUTH_COALESCE_MS', 100, 0, 2000);
  const maxFlushDelayMsRaw = parseIntInRange('WA_AUTH_MAX_FLUSH_DELAY_MS', 500, 20, 5000);
  const maxFlushDelayMs = Math.max(coalesceMs, maxFlushDelayMsRaw);
  return {
    coalesceEnabled: parseBooleanFlag('WA_AUTH_COALESCE_ENABLED', false),
    coalesceMs,
    maxFlushDelayMs,
    maxRetries: parseIntInRange('WA_AUTH_MAX_RETRIES', 2, 0, 5),
    flushTimeoutMs: parseIntInRange('WA_AUTH_FLUSH_TIMEOUT_MS', 5000, 200, 30000),
    maxPendingWritesPerSession: parseIntInRange('WA_AUTH_MAX_PENDING_WRITES', 128, 8, 2048),
  };
}

const historySyncConfig = parseHistorySyncConfig();
const queueConfig = parseQueueConfig();
const authPersistenceConfig = parseAuthPersistenceConfig();

const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '5000', 10),
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  jwt: {
    secret: process.env.JWT_SECRET || 'dev_jwt_secret_whatsapp_monitor_phase1',
    expiresIn: process.env.JWT_EXPIRES_IN || '24h',
  },
  db: {
    host: parsedDbUrl?.host || process.env.DB_HOST || 'localhost',
    port: parsedDbUrl?.port || parseInt(process.env.DB_PORT || '5432', 10),
    database: parsedDbUrl?.database || process.env.DB_NAME || 'whatsapp_monitor',
    user: parsedDbUrl?.user || process.env.DB_USER || 'postgres',
    password: parsedDbUrl?.password || process.env.DB_PASSWORD || 'postgres',
    ssl:
      process.env.DB_SSL === 'true' ||
      parsedDbUrl?.sslRequired ||
      (process.env.DATABASE_URL &&
        (process.env.DATABASE_URL.includes('supabase') ||
          process.env.DATABASE_URL.includes('sslmode=require'))) ||
      (process.env.DB_HOST &&
        (process.env.DB_HOST.includes('supabase') || process.env.DB_HOST.includes('pooler')))
        ? { rejectUnauthorized: false }
        : false,
    url: process.env.DATABASE_URL || null,
  },
  adminSeed: {
    username: process.env.ADMIN_USERNAME || 'admin',
    password: process.env.ADMIN_PASSWORD || 'Admin@WhatsApp2025!',
    email: process.env.ADMIN_EMAIL || 'admin@whatsappmonitor.local',
    fullName: process.env.ADMIN_FULL_NAME || 'Super Admin',
  },
  sessionEncryptionKey: process.env.SESSION_ENCRYPTION_KEY || 'whatsapp_monitor_aes_256_gcm_session_key_secret_2025',
  whatsappProvider: process.env.WHATSAPP_PROVIDER || 'baileys',
  historySyncDays: Math.max(1, Math.round(historySyncConfig.hours / 24)),
  historySync: historySyncConfig,
  parseHistorySyncConfig,
  queues: queueConfig,
  parseQueueConfig,
  authPersistence: authPersistenceConfig,
  parseAuthPersistenceConfig,
  validateProductionConfig: () => {
    const issues = [];
    if (config.env === 'production') {
      const insecureJwtSecrets = [
        'dev_jwt_secret_whatsapp_monitor_phase1',
        'whatsapp_monitor_jwt_secret_dev_key_phase1_testing_only_2025',
      ];
      if (insecureJwtSecrets.includes(config.jwt.secret) || config.jwt.secret.length < 32) {
        issues.push('JWT_SECRET must be set to a secure random string of at least 32 characters in production.');
      }

      const insecureSessionKeys = [
        'whatsapp_monitor_aes_256_gcm_session_key_secret_2025',
      ];
      if (insecureSessionKeys.includes(config.sessionEncryptionKey) || config.sessionEncryptionKey.length < 32) {
        issues.push('SESSION_ENCRYPTION_KEY must be set to a unique, secure 32+ character key in production.');
      }

      if (config.adminSeed.password === 'Admin@WhatsApp2025!') {
        issues.push('ADMIN_PASSWORD must be changed from default before production use.');
      }
    }
    return issues;
  },
};

module.exports = config;

