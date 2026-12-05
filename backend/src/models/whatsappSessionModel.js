const db = require('../config/db');

class WhatsAppSessionModel {
  /**
   * Find session record by salesperson UUID
   * @param {string} salespersonId
   * @returns {Promise<Object|null>}
   */
  static async findBySalespersonId(salespersonId) {
    const queryText = `
      SELECT 
        id, salesperson_id, status, provider, is_demo, 
        qr_code, qr_expires_at, last_connected_at, last_disconnected_at, 
        error_message, metadata, sync_status, sync_progress,
        COALESCE(account_epoch, 1) AS account_epoch, paired_jid, owner_instance_id, owner_lease_expires_at,
        created_at, updated_at
      FROM whatsapp_sessions
      WHERE salesperson_id = $1
      LIMIT 1;
    `;
    const result = await db.query(queryText, [salespersonId]);
    return result.rows[0] || null;
  }

  /**
   * One-time initial customer selection (NULL until decided). See WA_INITIAL_CUSTOMER_LIMIT.
   * @returns {Promise<Object|null>}
   */
  static async getInitialCustomerSelection(salespersonId) {
    const result = await db.query(
      'SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id = $1',
      [salespersonId]
    );
    return result.rows[0]?.initial_customer_selection || null;
  }

  /**
   * Compare-and-set: writes the selection only while it is still NULL, then returns the STORED selection
   * (ours or one a concurrent chunk already won). Returns null when the session row does not exist.
   */
  static async claimInitialCustomerSelection(salespersonId, selection) {
    const claimed = await db.query(
      `UPDATE whatsapp_sessions
         SET initial_customer_selection = $2::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE salesperson_id = $1 AND initial_customer_selection IS NULL
       RETURNING initial_customer_selection`,
      [salespersonId, JSON.stringify(selection)]
    );
    if (claimed.rows[0]) return claimed.rows[0].initial_customer_selection;
    const existing = await db.query(
      'SELECT initial_customer_selection FROM whatsapp_sessions WHERE salesperson_id = $1',
      [salespersonId]
    );
    return existing.rows[0]?.initial_customer_selection || null;
  }

  /**
   * Compare-and-set replace: writes `next` only if the stored value still equals `expected`.
   * @returns {Promise<Object|null>} the stored value on success, null if another writer changed it first
   */
  static async replaceInitialCustomerSelection(salespersonId, expected, next) {
    const result = await db.query(
      `UPDATE whatsapp_sessions
         SET initial_customer_selection = $3::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE salesperson_id = $1 AND initial_customer_selection = $2::jsonb
       RETURNING initial_customer_selection`,
      [salespersonId, JSON.stringify(expected), JSON.stringify(next)]
    );
    return result.rows[0]?.initial_customer_selection || null;
  }

  static async setInitialCustomerSelection(salespersonId, selection) {
    await db.query(
      `UPDATE whatsapp_sessions
         SET initial_customer_selection = $2::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE salesperson_id = $1`,
      [salespersonId, JSON.stringify(selection)]
    );
  }

  /**
   * Atomically bump account_epoch for a salesperson on authorized QR reset / logout / account swap.
   */
  static async bumpAccountEpoch(salespersonId, { clearPairedJid = false, pairedJid = undefined } = {}) {
    if (!salespersonId) return { accountEpoch: 1, pairedJid: null };
    const result = await db.query(
      `INSERT INTO whatsapp_sessions (salesperson_id, status, provider, is_demo, account_epoch, paired_jid)
       VALUES ($1, 'Initializing', 'baileys', false, 2, $2)
       ON CONFLICT (salesperson_id) DO UPDATE SET
         account_epoch = COALESCE(whatsapp_sessions.account_epoch, 1) + 1,
         paired_jid = CASE
           WHEN $3::boolean THEN NULL
           WHEN $2::varchar IS NOT NULL THEN $2::varchar
           ELSE whatsapp_sessions.paired_jid
         END,
         updated_at = CURRENT_TIMESTAMP
       RETURNING COALESCE(account_epoch, 1) AS account_epoch, paired_jid;`,
      [salespersonId, pairedJid === undefined ? null : pairedJid, Boolean(clearPairedJid)]
    );
    const row = result.rows[0] || {};
    return {
      accountEpoch: Number(row.account_epoch || 1),
      pairedJid: row.paired_jid || null,
    };
  }

  /**
   * Acquire or renew single-worker ownership lease in PostgreSQL for a salesperson session.
   */
  static async acquireSessionLease(salespersonId, ownerInstanceId, leaseMs = 45000) {
    if (!salespersonId || !ownerInstanceId) return { acquired: false };
    const result = await db.query(
      `INSERT INTO whatsapp_sessions (salesperson_id, status, provider, is_demo, owner_instance_id, owner_lease_expires_at)
       VALUES ($1, 'Initializing', 'baileys', false, $2, CURRENT_TIMESTAMP + ($3::bigint * INTERVAL '1 millisecond'))
       ON CONFLICT (salesperson_id) DO UPDATE SET
         owner_instance_id = EXCLUDED.owner_instance_id,
         owner_lease_expires_at = EXCLUDED.owner_lease_expires_at,
         updated_at = CURRENT_TIMESTAMP
       WHERE whatsapp_sessions.owner_instance_id IS NULL
          OR whatsapp_sessions.owner_instance_id = EXCLUDED.owner_instance_id
          OR whatsapp_sessions.owner_lease_expires_at IS NULL
          OR whatsapp_sessions.owner_lease_expires_at < CURRENT_TIMESTAMP
       RETURNING COALESCE(account_epoch, 1) AS account_epoch, paired_jid, owner_instance_id, owner_lease_expires_at;`,
      [salespersonId, String(ownerInstanceId).slice(0, 128), Number(leaseMs || 45000)]
    );
    if (result.rowCount === 0) {
      return { acquired: false };
    }
    return {
      acquired: true,
      accountEpoch: Number(result.rows[0].account_epoch || 1),
      pairedJid: result.rows[0].paired_jid || null,
      ownerInstanceId: result.rows[0].owner_instance_id,
      leaseExpiresAt: result.rows[0].owner_lease_expires_at,
    };
  }

  static async releaseSessionLease(salespersonId, ownerInstanceId) {
    if (!salespersonId || !ownerInstanceId) return;
    await db.query(
      `UPDATE whatsapp_sessions
       SET owner_instance_id = NULL, owner_lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE salesperson_id = $1 AND owner_instance_id = $2;`,
      [salespersonId, String(ownerInstanceId).slice(0, 128)]
    ).catch(() => {});
  }

  /**
   * Upsert a WhatsApp session record for a salesperson
   */
  static async upsertSession({
    salespersonId,
    status = 'Not Connected',
    provider = 'demo',
    isDemo = true,
    qrCode = null,
    qrExpiresAt = null,
    lastConnectedAt = null,
    lastDisconnectedAt = null,
    errorMessage = null,
    metadata = {},
    syncStatus = null,
    syncProgress = null,
    accountEpoch = null,
    pairedJid = undefined,
  }) {
    const queryText = `
      INSERT INTO whatsapp_sessions (
        salesperson_id, status, provider, is_demo, qr_code, 
        qr_expires_at, last_connected_at, last_disconnected_at, 
        error_message, metadata, sync_status, sync_progress,
        account_epoch, paired_jid
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11, 'Waiting for device pairing'), COALESCE($12, '{"messagesProcessed": 0, "customersDiscovered": 0, "startDate": null, "endDate": null, "lastSyncAt": null, "error": null}'::jsonb), COALESCE($13, 1), $14)
      ON CONFLICT (salesperson_id) DO UPDATE SET
        status = EXCLUDED.status,
        provider = EXCLUDED.provider,
        is_demo = EXCLUDED.is_demo,
        qr_code = EXCLUDED.qr_code,
        qr_expires_at = EXCLUDED.qr_expires_at,
        last_connected_at = COALESCE(EXCLUDED.last_connected_at, whatsapp_sessions.last_connected_at),
        last_disconnected_at = COALESCE(EXCLUDED.last_disconnected_at, whatsapp_sessions.last_disconnected_at),
        error_message = EXCLUDED.error_message,
        metadata = EXCLUDED.metadata,
        sync_status = COALESCE(EXCLUDED.sync_status, whatsapp_sessions.sync_status),
        sync_progress = COALESCE(EXCLUDED.sync_progress, whatsapp_sessions.sync_progress),
        account_epoch = GREATEST(COALESCE(whatsapp_sessions.account_epoch, 1), COALESCE($13, 1)),
        paired_jid = COALESCE($14, whatsapp_sessions.paired_jid),
        updated_at = CURRENT_TIMESTAMP
      RETURNING 
        id, salesperson_id, status, provider, is_demo, 
        qr_code, qr_expires_at, last_connected_at, last_disconnected_at, 
        error_message, metadata, sync_status, sync_progress,
        COALESCE(account_epoch, 1) AS account_epoch, paired_jid, created_at, updated_at;
    `;

    const params = [
      salespersonId,
      status,
      provider,
      isDemo,
      qrCode,
      qrExpiresAt,
      lastConnectedAt,
      lastDisconnectedAt,
      errorMessage,
      JSON.stringify(metadata || {}),
      syncStatus,
      syncProgress ? JSON.stringify(syncProgress) : null,
      accountEpoch !== null && accountEpoch !== undefined ? Number(accountEpoch) : null,
      pairedJid === undefined ? null : pairedJid,
    ];

    const result = await db.query(queryText, params);
    return result.rows[0];
  }

  static async updateStatus(salespersonId, status, errorMessage = null) {
    const queryText = `
      UPDATE whatsapp_sessions
      SET 
        status = $1,
        error_message = $2,
        updated_at = CURRENT_TIMESTAMP
      WHERE salesperson_id = $3
      RETURNING id, salesperson_id, status, provider, is_demo, COALESCE(account_epoch, 1) AS account_epoch, updated_at;
    `;
    const result = await db.query(queryText, [status, errorMessage, salespersonId]);
    return result.rows[0] || null;
  }

  static async updateSyncStatus(salespersonId, syncStatus, syncProgress = null) {
    const queryText = `
      UPDATE whatsapp_sessions
      SET 
        sync_status = $1,
        sync_progress = COALESCE($2, sync_progress),
        updated_at = CURRENT_TIMESTAMP
      WHERE salesperson_id = $3
      RETURNING id, salesperson_id, status, sync_status, sync_progress, updated_at;
    `;
    const result = await db.query(queryText, [
      syncStatus,
      syncProgress ? JSON.stringify(syncProgress) : null,
      salespersonId,
    ]);
    return result.rows[0] || null;
  }

  static async findActiveSessions() {
    const queryText = `
      SELECT 
        ws.id, ws.salesperson_id, ws.status, ws.provider, ws.is_demo, 
        ws.qr_code, ws.qr_expires_at, ws.last_connected_at, ws.last_disconnected_at, 
        ws.error_message, ws.metadata, ws.sync_status, ws.sync_progress,
        COALESCE(ws.account_epoch, 1) AS account_epoch, ws.paired_jid,
        ws.created_at, ws.updated_at,
        s.name AS salesperson_name, s.phone_number AS salesperson_phone, s.is_active AS salesperson_is_active
      FROM whatsapp_sessions ws
      JOIN salespersons s ON s.id = ws.salesperson_id
      WHERE ws.status = 'Connected' 
        AND s.is_active = TRUE 
        AND s.deleted_at IS NULL
      ORDER BY ws.last_connected_at DESC NULLS LAST;
    `;
    const result = await db.query(queryText);
    return result.rows;
  }

  static async markDisconnected(salespersonId) {
    const queryText = `
      UPDATE whatsapp_sessions
      SET 
        status = 'Disconnected',
        qr_code = NULL,
        qr_expires_at = NULL,
        last_disconnected_at = CURRENT_TIMESTAMP,
        error_message = NULL,
        owner_instance_id = NULL,
        owner_lease_expires_at = NULL,
        updated_at = CURRENT_TIMESTAMP
      WHERE salesperson_id = $1
      RETURNING id, salesperson_id, status, provider, is_demo, last_disconnected_at;
    `;
    const result = await db.query(queryText, [salespersonId]);
    return result.rows[0] || null;
  }
}

module.exports = WhatsAppSessionModel;
