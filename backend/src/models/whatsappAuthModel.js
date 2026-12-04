const db = require('../config/db');

class WhatsAppAuthModel {
  /**
   * Retrieve encrypted Baileys auth payload from PostgreSQL
   * @param {string} salespersonId
   * @param {string} keyName
   * @returns {Promise<Buffer|null>}
   */
  static async getEncryptedKey(salespersonId, keyName) {
    if (!salespersonId || !keyName) return null;
    try {
      const result = await db.query(
        `SELECT encrypted_payload FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = $2 LIMIT 1;`,
        [salespersonId, keyName]
      );
      const raw = result.rows[0]?.encrypted_payload || null;
      if (!raw) return null;
      return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    } catch {
      return null;
    }
  }

  /**
   * Check if persisted credentials ('creds') exist in PostgreSQL for a salesperson
   * @param {string} salespersonId
   * @returns {Promise<boolean>}
   */
  static async hasCredentials(salespersonId) {
    if (!salespersonId) return false;
    try {
      const result = await db.query(
        `SELECT 1 AS exists_flag FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = 'creds' LIMIT 1;`,
        [salespersonId]
      );
      return result.rows.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Persist encrypted Baileys auth payload into PostgreSQL
   * @param {string} salespersonId
   * @param {string} keyName
   * @param {Buffer} encryptedPayload
   */
  static async upsertEncryptedKey(salespersonId, keyName, encryptedPayload) {
    if (!salespersonId || !keyName || !Buffer.isBuffer(encryptedPayload)) return;
    await db.query(
      `INSERT INTO whatsapp_auth_keys (salesperson_id, key_name, encrypted_payload, updated_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (salesperson_id, key_name) DO UPDATE SET
         encrypted_payload = EXCLUDED.encrypted_payload,
         updated_at = CURRENT_TIMESTAMP;`,
      [salespersonId, keyName, encryptedPayload]
    );
  }

  /**
   * Delete a specific encrypted auth key from PostgreSQL
   * @param {string} salespersonId
   * @param {string} keyName
   */
  static async deleteEncryptedKey(salespersonId, keyName) {
    if (!salespersonId || !keyName) return;
    try {
      await db.query(
        `DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1 AND key_name = $2;`,
        [salespersonId, keyName]
      );
    } catch {
      // Ignore cleanup errors
    }
  }

  /**
   * Purge all encrypted auth keys for a salesperson
   * @param {string} salespersonId
   */
  static async clearAllForSalesperson(salespersonId) {
    if (!salespersonId) return;
    try {
      await db.query(`DELETE FROM whatsapp_auth_keys WHERE salesperson_id = $1;`, [salespersonId]);
    } catch {
      // Ignore cleanup errors
    }
  }
}

module.exports = WhatsAppAuthModel;
