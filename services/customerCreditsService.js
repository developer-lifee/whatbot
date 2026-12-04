const { pool } = require('../database');

let tableReady = false;

function normalizePhone10(rawPhone) {
    const digits = String(rawPhone || '').replace(/\D/g, '');
    if (!digits) return '';
    return digits.length >= 10 ? digits.slice(-10) : digits;
}

async function ensureCustomerCreditsTable() {
    if (tableReady) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS customer_credits (
            id INT AUTO_INCREMENT PRIMARY KEY,
            phone VARCHAR(30) NOT NULL,
            client_name VARCHAR(255) DEFAULT '',
            amount DECIMAL(12,2) NOT NULL,
            remaining_amount DECIMAL(12,2) NOT NULL,
            platform_hint VARCHAR(180) DEFAULT '',
            reason VARCHAR(255) NOT NULL,
            status ENUM('active', 'partially_used', 'consumed', 'cancelled') NOT NULL DEFAULT 'active',
            created_by VARCHAR(150) DEFAULT 'admin',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            consumed_at TIMESTAMP NULL,
            INDEX idx_cc_phone_status (phone, status)
        )
    `);
    tableReady = true;
}

async function getAvailableCredit(rawPhone) {
    const tail = normalizePhone10(rawPhone);
    if (!tail || tail.length < 7) {
        return { totalAvailable: 0, credits: [] };
    }
    await ensureCustomerCreditsTable();
    const [rows] = await pool.query(
        `SELECT id, phone, client_name, amount, remaining_amount, platform_hint, reason, status, created_by, created_at
         FROM customer_credits
         WHERE status IN ('active', 'partially_used')
           AND remaining_amount > 0
           AND RIGHT(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '+', ''), '-', ''), 10) = ?
         ORDER BY id ASC`,
        [tail]
    );
    const totalAvailable = rows.reduce((sum, r) => sum + Math.round(Number(r.remaining_amount || 0)), 0);
    return { totalAvailable, credits: rows };
}

async function listCustomerCredits({ phone = '', status = '' } = {}) {
    await ensureCustomerCreditsTable();
    const tail = normalizePhone10(phone);
    const clauses = [];
    const params = [];

    if (tail && tail.length >= 7) {
        clauses.push(`RIGHT(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '+', ''), '-', ''), 10) = ?`);
        params.push(tail);
    }
    if (status === 'active') {
        clauses.push(`status IN ('active', 'partially_used') AND remaining_amount > 0`);
    } else if (status) {
        clauses.push(`status = ?`);
        params.push(status);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const [rows] = await pool.query(
        `SELECT id, phone, client_name, amount, remaining_amount, platform_hint, reason, status, created_by, created_at, updated_at, consumed_at
         FROM customer_credits
         ${whereSql}
         ORDER BY id DESC
         LIMIT 250`,
        params
    );

    const byPhone10 = {};
    let totalAvailable = 0;
    for (const r of rows) {
        const rem = Math.round(Number(r.remaining_amount || 0));
        if ((r.status === 'active' || r.status === 'partially_used') && rem > 0) {
            totalAvailable += rem;
            const p10 = normalizePhone10(r.phone);
            if (p10) {
                if (!byPhone10[p10]) byPhone10[p10] = { total: 0, credits: [] };
                byPhone10[p10].total += rem;
                byPhone10[p10].credits.push(r);
            }
        }
    }

    return { credits: rows, totalAvailable, byPhone10 };
}

async function addCustomerCredit({ phone, clientName = '', amount, platformHint = '', reason = '', createdBy = 'admin' }) {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    const numAmount = Math.round(Number(amount || 0));
    if (!cleanPhone || cleanPhone.length < 7) {
        throw new Error('Número de teléfono inválido');
    }
    if (!numAmount || numAmount <= 0) {
        throw new Error('El monto del saldo a favor debe ser mayor a 0');
    }
    const cleanReason = String(reason || '').trim() || 'Saldo a favor registrado manualmente';
    await ensureCustomerCreditsTable();

    const [ins] = await pool.query(
        `INSERT INTO customer_credits (phone, client_name, amount, remaining_amount, platform_hint, reason, status, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
        [
            cleanPhone,
            String(clientName || '').trim(),
            numAmount,
            numAmount,
            String(platformHint || '').trim(),
            cleanReason,
            String(createdBy || 'admin').trim()
        ]
    );

    return {
        id: ins.insertId,
        phone: cleanPhone,
        client_name: String(clientName || '').trim(),
        amount: numAmount,
        remaining_amount: numAmount,
        platform_hint: String(platformHint || '').trim(),
        reason: cleanReason,
        status: 'active'
    };
}

async function consumeCustomerCredit(rawPhone, amountToConsume, note = '') {
    const targetConsume = Math.round(Number(amountToConsume || 0));
    if (targetConsume <= 0) return { consumed: 0, remainingAfter: 0 };

    const { totalAvailable, credits } = await getAvailableCredit(rawPhone);
    if (totalAvailable <= 0 || credits.length === 0) {
        return { consumed: 0, remainingAfter: 0 };
    }

    let leftToConsume = Math.min(targetConsume, totalAvailable);
    let totalConsumed = 0;

    for (const c of credits) {
        if (leftToConsume <= 0) break;
        const currentRem = Math.round(Number(c.remaining_amount || 0));
        if (currentRem <= 0) continue;

        const take = Math.min(currentRem, leftToConsume);
        const newRem = Math.max(0, currentRem - take);
        const newStatus = newRem === 0 ? 'consumed' : 'partially_used';
        const updatedReason = note ? `${c.reason} · [${note}]`.slice(0, 255) : c.reason;

        await pool.query(
            `UPDATE customer_credits
             SET remaining_amount = ?, status = ?, reason = ?, consumed_at = CASE WHEN ? = 0 THEN NOW() ELSE consumed_at END
             WHERE id = ?`,
            [newRem, newStatus, updatedReason, newRem, c.id]
        );

        leftToConsume -= take;
        totalConsumed += take;
    }

    return {
        consumed: totalConsumed,
        remainingAfter: Math.max(0, totalAvailable - totalConsumed)
    };
}

async function cancelCustomerCredit(id) {
    const numId = parseInt(id, 10);
    if (!numId) throw new Error('ID inválido');
    await ensureCustomerCreditsTable();
    const [upd] = await pool.query(
        `UPDATE customer_credits
         SET status = 'cancelled', remaining_amount = 0, consumed_at = NOW()
         WHERE id = ?`,
        [numId]
    );
    return { cancelled: upd.affectedRows > 0, id: numId };
}

module.exports = {
    normalizePhone10,
    ensureCustomerCreditsTable,
    getAvailableCredit,
    listCustomerCredits,
    addCustomerCredit,
    consumeCustomerCredit,
    cancelCustomerCredit
};
