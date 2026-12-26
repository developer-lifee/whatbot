'use strict';

let _tableReady = false;

async function ensureAdjustmentTable(pool) {
  if (_tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cash_flow_adjustment_requests (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      cash_flow_entry_id INT NOT NULL,
      action ENUM('edit', 'delete') NOT NULL,
      new_amount DECIMAL(14,2) DEFAULT NULL,
      new_description VARCHAR(500) DEFAULT NULL,
      reason VARCHAR(500) NOT NULL,
      original_snapshot_json LONGTEXT NOT NULL,
      requested_by VARCHAR(120) DEFAULT 'admin',
      status ENUM('auto_approved', 'pending_review', 'approved', 'rejected') NOT NULL DEFAULT 'pending_review',
      auto_decision_note VARCHAR(500) DEFAULT NULL,
      reviewed_by VARCHAR(120) DEFAULT NULL,
      reviewed_at DATETIME DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_entry_id (cash_flow_entry_id),
      INDEX idx_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  _tableReady = true;
}

/**
 * Envía una solicitud de ajuste/eliminación de un asiento de cash_flow_entries.
 * - Exige razón escrita (mín. 8 caracteres).
 * - Guarda siempre snapshot completo del asiento original antes de modificar nada.
 * - Auto-aprueba SOLO casos seguros:
 *   1. Eliminación de duplicado exacto en <= 24h (mismo type, platform y ROUND(amount)).
 *   2. Edición menor documentada (razón >= 12 chars y diferencia <= max($5.000, 25% del original)).
 * - Cualquier otro caso queda en 'pending_review' sin tocar cash_flow_entries.
 */
async function submitAdjustmentRequest(pool, payload = {}) {
  await ensureAdjustmentTable(pool);

  const entryId = Number(payload.entryId || payload.cash_flow_entry_id);
  const action = String(payload.action || '').trim().toLowerCase();
  const reason = String(payload.reason || '').trim();
  const requestedBy = String(payload.requestedBy || payload.agentName || 'admin').trim().slice(0, 120);
  const hasNewAmount = payload.newAmount !== undefined && payload.newAmount !== null && String(payload.newAmount).trim() !== '';
  const newAmount = hasNewAmount ? Number(String(payload.newAmount).replace(/[^\d.]/g, '')) : null;
  const newDescription = payload.newDescription !== undefined && payload.newDescription !== null
    ? String(payload.newDescription).trim().slice(0, 500)
    : null;

  if (!Number.isInteger(entryId) || entryId <= 0) {
    return { success: false, statusCode: 400, message: 'ID de movimiento inválido.' };
  }
  if (!['edit', 'delete'].includes(action)) {
    return { success: false, statusCode: 400, message: 'Acción inválida (usa edit o delete).' };
  }
  if (reason.length < 8) {
    return { success: false, statusCode: 400, message: 'Debes escribir una razón clara (mínimo 8 caracteres) antes de solicitar el cambio.' };
  }
  if (action === 'edit' && (!Number.isFinite(newAmount) || newAmount <= 0)) {
    return { success: false, statusCode: 400, message: 'Para editar debes indicar un nuevo monto válido mayor a $0.' };
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[original]] = await conn.query(
      'SELECT * FROM cash_flow_entries WHERE id = ? FOR UPDATE',
      [entryId]
    );
    if (!original) {
      await conn.rollback();
      return { success: false, statusCode: 404, message: `No se encontró el asiento #${entryId} en cash_flow_entries.` };
    }

    const originalSnapshot = JSON.stringify(original);
    const origAmount = Number(original.amount || 0);

    let status = 'pending_review';
    let autoNote = 'Requiere revisión manual/admin antes de afectar finanzas.';

    if (action === 'delete') {
      const [dups] = await conn.query(
        `SELECT id, amount, created_at
         FROM cash_flow_entries
         WHERE id != ?
           AND type = ?
           AND LOWER(TRIM(COALESCE(platform, ''))) = LOWER(TRIM(COALESCE(?, '')))
           AND ROUND(amount) = ROUND(?)
           AND ABS(TIMESTAMPDIFF(HOUR, created_at, ?)) <= 24
         LIMIT 3`,
        [original.id, original.type, original.platform, origAmount, original.created_at]
      );
      if (dups.length > 0) {
        status = 'auto_approved';
        autoNote = `Auto-aprobado: duplicado exacto en 24h (coincide con asiento #${dups[0].id}).`;
        await conn.query('DELETE FROM cash_flow_entries WHERE id = ?', [original.id]);
      } else {
        autoNote = 'Pendiente de revisión: no se detectó duplicado exacto en 24h.';
      }
    } else if (action === 'edit') {
      const diff = Math.abs(newAmount - origAmount);
      const maxAutoDiff = Math.max(5000, origAmount * 0.25);
      if (reason.length >= 12 && diff <= maxAutoDiff) {
        status = 'auto_approved';
        autoNote = `Auto-aprobado: ajuste menor documentado (dif. $${Math.round(diff).toLocaleString('es-CO')} <= $${Math.round(maxAutoDiff).toLocaleString('es-CO')}).`;
        if (newDescription) {
          await conn.query(
            'UPDATE cash_flow_entries SET amount = ?, description = ? WHERE id = ?',
            [newAmount, newDescription, original.id]
          );
        } else {
          await conn.query(
            'UPDATE cash_flow_entries SET amount = ? WHERE id = ?',
            [newAmount, original.id]
          );
        }
      } else {
        autoNote = `Pendiente de revisión: cambio de monto significativo (dif. $${Math.round(diff).toLocaleString('es-CO')} vs máx. auto $${Math.round(maxAutoDiff).toLocaleString('es-CO')}).`;
      }
    }

    const [ins] = await conn.query(
      `INSERT INTO cash_flow_adjustment_requests
        (cash_flow_entry_id, action, new_amount, new_description, reason, original_snapshot_json, requested_by, status, auto_decision_note, reviewed_by, reviewed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        original.id,
        action,
        action === 'edit' ? newAmount : null,
        newDescription,
        reason,
        originalSnapshot,
        requestedBy,
        status,
        autoNote,
        status === 'auto_approved' ? 'auto-cli-policy' : null,
        status === 'auto_approved' ? new Date() : null
      ]
    );

    await conn.commit();
    return {
      success: true,
      requestId: ins.insertId,
      status,
      autoDecisionNote: autoNote,
      original,
      notifyErrorsBot: status === 'pending_review',
      message: status === 'auto_approved'
        ? `Cambio aplicado automáticamente (respaldo #${ins.insertId} guardado): ${autoNote}`
        : `Solicitud #${ins.insertId} creada con respaldo y enviada a revisión (no se modificó Finanzas todavía): ${autoNote}`
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function listAdjustmentRequests(pool, limit = 50) {
  await ensureAdjustmentTable(pool);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const [rows] = await pool.query(
    `SELECT id, cash_flow_entry_id, action, new_amount, new_description, reason,
            requested_by, status, auto_decision_note, reviewed_by, reviewed_at, created_at
     FROM cash_flow_adjustment_requests
     ORDER BY id DESC LIMIT ?`,
    [safeLimit]
  );
  return rows;
}

async function reviewAdjustmentRequest(pool, { id, decision, reviewedBy = 'Esteban' }) {
  await ensureAdjustmentTable(pool);
  const reqId = Number(id);
  const dec = String(decision || '').trim().toLowerCase();
  if (!Number.isInteger(reqId) || reqId <= 0) {
    return { success: false, statusCode: 400, message: 'ID de solicitud inválido.' };
  }
  if (!['approve', 'reject'].includes(dec)) {
    return { success: false, statusCode: 400, message: 'Decisión inválida (approve o reject).' };
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[adj]] = await conn.query(
      'SELECT * FROM cash_flow_adjustment_requests WHERE id = ? FOR UPDATE',
      [reqId]
    );
    if (!adj) {
      await conn.rollback();
      return { success: false, statusCode: 404, message: `No se encontró solicitud #${reqId}.` };
    }
    if (adj.status !== 'pending_review') {
      await conn.rollback();
      return { success: false, statusCode: 409, message: `La solicitud #${reqId} ya está en estado '${adj.status}'.` };
    }

    if (dec === 'approve') {
      if (adj.action === 'delete') {
        await conn.query('DELETE FROM cash_flow_entries WHERE id = ?', [adj.cash_flow_entry_id]);
      } else if (adj.action === 'edit') {
        if (adj.new_description) {
          await conn.query(
            'UPDATE cash_flow_entries SET amount = ?, description = ? WHERE id = ?',
            [adj.new_amount, adj.new_description, adj.cash_flow_entry_id]
          );
        } else {
          await conn.query(
            'UPDATE cash_flow_entries SET amount = ? WHERE id = ?',
            [adj.new_amount, adj.cash_flow_entry_id]
          );
        }
      }
      await conn.query(
        "UPDATE cash_flow_adjustment_requests SET status = 'approved', reviewed_by = ?, reviewed_at = NOW() WHERE id = ?",
        [reviewedBy, reqId]
      );
    } else {
      await conn.query(
        "UPDATE cash_flow_adjustment_requests SET status = 'rejected', reviewed_by = ?, reviewed_at = NOW() WHERE id = ?",
        [reviewedBy, reqId]
      );
    }

    await conn.commit();
    return {
      success: true,
      requestId: reqId,
      status: dec === 'approve' ? 'approved' : 'rejected',
      message: dec === 'approve'
        ? `Solicitud #${reqId} aprobada y aplicada (respaldo conservado).`
        : `Solicitud #${reqId} rechazada. Finanzas no fue modificado.`
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = {
  ensureAdjustmentTable,
  submitAdjustmentRequest,
  listAdjustmentRequests,
  reviewAdjustmentRequest
};
