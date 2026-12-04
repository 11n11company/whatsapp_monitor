const db = require('../config/db');

class MediaModel {
  /**
   * Register a private media attachment
   * @param {Object} data
   * @param {string} data.fileName
   * @param {string} data.filePath
   * @param {string} data.mimeType
   * @param {number} [data.fileSizeBytes=0]
   * @param {string} [data.checksum]
   * @returns {Promise<Object>}
   */
  static async create({ fileName, filePath, mimeType, fileSizeBytes = 0, checksum = null }) {
    const queryText = `
      INSERT INTO media_attachments (file_name, file_path, mime_type, file_size_bytes, checksum)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at;
    `;

    const result = await db.query(queryText, [fileName, filePath, mimeType, fileSizeBytes, checksum]);
    return result.rows[0];
  }

  /**
   * Find a media attachment by SHA-256 checksum (deduplication)
   * @param {string} checksum
   * @returns {Promise<Object|null>}
   */
  static async findByChecksum(checksum) {
    if (!checksum) return null;
    const queryText = `
      SELECT id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at
      FROM media_attachments
      WHERE checksum = $1
      LIMIT 1;
    `;
    const result = await db.query(queryText, [checksum]);
    return result.rows[0] || null;
  }

  /**
   * Find a media attachment by UUID
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async findById(id) {
    const queryText = `
      SELECT id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at
      FROM media_attachments
      WHERE id = $1
      LIMIT 1;
    `;
    const result = await db.query(queryText, [id]);
    return result.rows[0] || null;
  }

  /**
   * Update an existing pending media record once background download completes
   * @param {string} id
   * @param {Object} data
   * @returns {Promise<Object|null>}
   */
  static async updateDownloadedFile(id, { fileName, filePath, mimeType, fileSizeBytes, checksum }) {
    const queryText = `
      UPDATE media_attachments
      SET file_name = COALESCE($1, file_name),
          file_path = $2,
          mime_type = COALESCE($3, mime_type),
          file_size_bytes = COALESCE($4, file_size_bytes),
          checksum = COALESCE($5, checksum)
      WHERE id = $6
      RETURNING id, file_name, file_path, mime_type, file_size_bytes, checksum, created_at;
    `;
    const result = await db.query(queryText, [fileName, filePath, mimeType, fileSizeBytes, checksum, id]);
    return result.rows[0] || null;
  }
}

module.exports = MediaModel;

