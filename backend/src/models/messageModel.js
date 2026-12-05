const db = require('../config/db');

class MessageModel {
  /**
   * Insert a new message record with idempotent conflict handling
   * @param {Object} data
   * @param {string} data.conversationId
   * @param {string} data.salespersonId
   * @param {string} data.customerId
   * @param {string} data.whatsappMessageId
   * @param {'incoming'|'outgoing'} data.direction
   * @param {string} [data.messageType='text']
   * @param {string} [data.messageText]
   * @param {string} [data.mediaId]
   * @param {string} [data.participantJid]
   * @param {string} [data.participantName]
   * @param {string|Date} data.messageTimestamp
   * @returns {Promise<Object|null>} Returns inserted message or null if duplicate
   */
  static async create({
    conversationId,
    salespersonId,
    customerId,
    whatsappMessageId,
    direction,
    messageType = 'text',
    messageText = '',
    mediaId = null,
    participantJid = null,
    participantName = null,
    messageTimestamp,
  }) {
    const queryText = `
      INSERT INTO messages (
        conversation_id,
        salesperson_id,
        customer_id,
        whatsapp_message_id,
        direction,
        message_type,
        message_text,
        media_id,
        participant_jid,
        participant_name,
        message_timestamp
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (salesperson_id, whatsapp_message_id) DO NOTHING
      RETURNING 
        id, conversation_id, salesperson_id, customer_id, whatsapp_message_id,
        direction, message_type, message_text, media_id, participant_jid, participant_name,
        message_timestamp, created_at;
    `;

    const params = [
      conversationId,
      salespersonId,
      customerId,
      whatsappMessageId,
      direction,
      messageType,
      messageText || null,
      mediaId || null,
      participantJid || null,
      participantName || null,
      messageTimestamp,
    ];

    const result = await db.query(queryText, params);
    return result.rows[0] || null;
  }

  /**
   * Bulk check which whatsapp_message_id values already exist for a salesperson.
   * Avoids creating unnecessary media rows or re-inserting duplicates.
   * @param {string} salespersonId
   * @param {Array<string>} whatsappMessageIds
   * @param {Object|null} [client]
   * @returns {Promise<Set<string>>}
   */
  static async findExistingWhatsAppIdsBatch(salespersonId, whatsappMessageIds = [], client = null) {
    const existingSet = new Set();
    const uniqueIds = [...new Set(whatsappMessageIds.filter(Boolean))];
    if (!salespersonId || uniqueIds.length === 0) return existingSet;

    const queryText = `
      SELECT whatsapp_message_id
      FROM messages
      WHERE salesperson_id = $1 AND whatsapp_message_id = ANY($2::varchar[]);
    `;
    const result = await db.query(queryText, [salespersonId, uniqueIds], client);
    for (const row of result.rows) {
      if (row.whatsapp_message_id) existingSet.add(row.whatsapp_message_id);
    }
    return existingSet;
  }

  /**
   * Bulk insert messages using parameterized PostgreSQL UNNEST + ON CONFLICT DO NOTHING.
   * Deduplicates conflicting input rows cleanly before executing SQL.
   * Returns only newly inserted rows (never counting ignored DB duplicates).
   *
   * @param {string} salespersonId
   * @param {Array<Object>} items
   * @param {Object|null} [client]
   * @returns {Promise<{ insertedRows: Array<Object>, insertedCount: number, duplicatesSkipped: number }>}
   */
  static async createBatch(salespersonId, items = [], client = null) {
    if (!salespersonId || !Array.isArray(items) || items.length === 0) {
      return { insertedRows: [], insertedCount: 0, duplicatesSkipped: 0 };
    }

    const dedupMap = new Map();
    let batchInputDuplicates = 0;

    for (const raw of items) {
      if (!raw || !raw.whatsappMessageId) continue;
      const waMsgId = String(raw.whatsappMessageId).slice(0, 255);
      if (dedupMap.has(waMsgId)) {
        batchInputDuplicates++;
        continue;
      }
      dedupMap.set(waMsgId, {
        conversationId: raw.conversationId,
        customerId: raw.customerId,
        whatsappMessageId: waMsgId,
        direction: raw.direction === 'outgoing' ? 'outgoing' : 'incoming',
        messageType: String(raw.messageType || 'text').slice(0, 50),
        messageText: raw.messageText || null,
        mediaId: raw.mediaId || null,
        participantJid: raw.participantJid ? String(raw.participantJid).slice(0, 100) : null,
        participantName: raw.participantName ? String(raw.participantName).slice(0, 100) : null,
        messageTimestamp: raw.messageTimestamp,
      });
    }

    const uniqueItems = Array.from(dedupMap.values());
    if (uniqueItems.length === 0) {
      return { insertedRows: [], insertedCount: 0, duplicatesSkipped: batchInputDuplicates };
    }

    const conversationIds = [];
    const customerIds = [];
    const whatsappMessageIds = [];
    const directions = [];
    const messageTypes = [];
    const messageTexts = [];
    const mediaIds = [];
    const participantJids = [];
    const participantNames = [];
    const messageTimestamps = [];

    for (const item of uniqueItems) {
      conversationIds.push(item.conversationId);
      customerIds.push(item.customerId);
      whatsappMessageIds.push(item.whatsappMessageId);
      directions.push(item.direction);
      messageTypes.push(item.messageType);
      messageTexts.push(item.messageText);
      mediaIds.push(item.mediaId);
      participantJids.push(item.participantJid);
      participantNames.push(item.participantName);
      messageTimestamps.push(item.messageTimestamp);
    }

    const queryText = `
      INSERT INTO messages (
        conversation_id,
        salesperson_id,
        customer_id,
        whatsapp_message_id,
        direction,
        message_type,
        message_text,
        media_id,
        participant_jid,
        participant_name,
        message_timestamp
      )
      SELECT
        v.conversation_id,
        $1::uuid,
        v.customer_id,
        v.whatsapp_message_id,
        v.direction,
        v.message_type,
        v.message_text,
        v.media_id,
        v.participant_jid,
        v.participant_name,
        v.message_timestamp
      FROM UNNEST(
        $2::uuid[],
        $3::uuid[],
        $4::varchar[],
        $5::varchar[],
        $6::varchar[],
        $7::text[],
        $8::uuid[],
        $9::varchar[],
        $10::varchar[],
        $11::timestamptz[]
      ) AS v(
        conversation_id,
        customer_id,
        whatsapp_message_id,
        direction,
        message_type,
        message_text,
        media_id,
        participant_jid,
        participant_name,
        message_timestamp
      )
      ON CONFLICT (salesperson_id, whatsapp_message_id) DO NOTHING
      RETURNING
        id, conversation_id, salesperson_id, customer_id, whatsapp_message_id,
        direction, message_type, message_text, media_id, participant_jid, participant_name,
        message_timestamp, created_at;
    `;

    const result = await db.query(
      queryText,
      [
        salespersonId,
        conversationIds,
        customerIds,
        whatsappMessageIds,
        directions,
        messageTypes,
        messageTexts,
        mediaIds,
        participantJids,
        participantNames,
        messageTimestamps,
      ],
      client
    );

    const insertedRows = result.rows || [];
    const dbConflictDuplicates = Math.max(0, uniqueItems.length - insertedRows.length);

    return {
      insertedRows,
      insertedCount: insertedRows.length,
      duplicatesSkipped: batchInputDuplicates + dbConflictDuplicates,
    };
  }

  /**
   * Find message by salesperson ID and WhatsApp message ID
   * @param {string} salespersonId
   * @param {string} whatsappMessageId
   * @returns {Promise<Object|null>}
   */
  static async findBySalespersonAndWhatsAppMessageId(salespersonId, whatsappMessageId) {
    const queryText = `
      SELECT id, conversation_id, salesperson_id, customer_id, whatsapp_message_id,
             direction, message_type, message_text, media_id, participant_jid, participant_name,
             message_timestamp, created_at
      FROM messages
      WHERE salesperson_id = $1 AND whatsapp_message_id = $2
      LIMIT 1;
    `;
    const result = await db.query(queryText, [salespersonId, whatsappMessageId]);
    return result.rows[0] || null;
  }

  /**
   * List paginated messages for a conversation.
   * Retrieves the most recent messages for the conversation and orders them chronologically.
   * @param {string} conversationId
   * @param {Object} options
   * @param {number} [options.limit=20]
   * @param {number} [options.offset=0]
   * @returns {Promise<Array<Object>>}
   */
  static async findByConversationId(conversationId, { limit = 20, offset = 0 } = {}) {
    const queryText = `
      SELECT * FROM (
        SELECT m.id, m.conversation_id, m.salesperson_id, m.customer_id, m.whatsapp_message_id,
               m.direction, m.message_type, m.message_text, m.media_id, m.participant_jid, m.participant_name,
               m.message_timestamp, m.created_at,
               med.file_name AS media_file_name, med.mime_type AS media_mime_type, med.file_size_bytes AS media_file_size
        FROM messages m
        LEFT JOIN media_attachments med ON med.id = m.media_id
        WHERE m.conversation_id = $1
        ORDER BY m.message_timestamp DESC, m.created_at DESC, m.id DESC
        LIMIT $2 OFFSET $3
      ) sub
      ORDER BY sub.message_timestamp ASC, sub.created_at ASC, sub.id ASC;
    `;
    const result = await db.query(queryText, [conversationId, limit, offset]);
    return result.rows;
  }

  /**
   * Count total messages in a conversation
   * @param {string} conversationId
   * @returns {Promise<number>}
   */
  static async countByConversationId(conversationId) {
    const queryText = `
      SELECT COUNT(*) AS total
      FROM messages
      WHERE conversation_id = $1;
    `;
    const result = await db.query(queryText, [conversationId]);
    return parseInt(result.rows[0]?.total || '0', 10);
  }
}

module.exports = MessageModel;
