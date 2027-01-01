import { Response } from "express";
import bcrypt from "bcryptjs";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const ALLOWED_PAYMENT_METHODS = [
  "cash",
  "bank",
  "bkash",
  "nagad",
  "rocket",
  "cheque",
  "other",
] as const;

const ALLOWED_PAYMENT_TYPES = [
  "initial",
  "installment",
  "final",
  "adjustment",
] as const;

let tablesInitialized = false;

export const ensureShareholderTables = async (): Promise<void> => {
  if (tablesInitialized) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shareholders (
        id INT AUTO_INCREMENT PRIMARY KEY,
        shareholder_code VARCHAR(32) UNIQUE NOT NULL,
        name VARCHAR(255) NOT NULL,
        phone VARCHAR(50) NOT NULL,
        email VARCHAR(191) NULL,
        address TEXT NULL,
        photo_url VARCHAR(500) NULL,
        nid_number VARCHAR(100) NULL,
        nid_front_url VARCHAR(500) NULL,
        nid_back_url VARCHAR(500) NULL,
        nominee_name VARCHAR(255) NULL,
        nominee_relation VARCHAR(100) NULL,
        nominee_phone VARCHAR(50) NULL,
        nominee_nid VARCHAR(100) NULL,
        nominee_address TEXT NULL,
        nominee_photo_url VARCHAR(500) NULL,
        nominee_nid_front_url VARCHAR(500) NULL,
        nominee_nid_back_url VARCHAR(500) NULL,
        nominee_notes TEXT NULL,
        share_percent DECIMAL(6, 2) NOT NULL DEFAULT 0.00,
        committed_amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        paid_amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        due_amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        payment_status ENUM('paid', 'partial', 'unpaid') NOT NULL DEFAULT 'unpaid',
        join_date VARCHAR(20) NOT NULL,
        status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
        bank_name VARCHAR(150) NULL,
        bank_account_no VARCHAR(100) NULL,
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_sh_status (status),
        INDEX idx_sh_payment_status (payment_status),
        INDEX idx_sh_phone (phone)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS shareholder_payments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        receipt_no VARCHAR(40) UNIQUE NOT NULL,
        shareholder_id INT NOT NULL,
        payment_date VARCHAR(20) NOT NULL,
        amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        is_partial TINYINT(1) NOT NULL DEFAULT 0,
        payment_type ENUM('initial', 'installment', 'final', 'adjustment') NOT NULL DEFAULT 'installment',
        payment_method ENUM('cash', 'bank', 'bkash', 'nagad', 'rocket', 'cheque', 'other') NOT NULL DEFAULT 'bank',
        reference_no VARCHAR(120) NULL,
        receipt_url VARCHAR(500) NULL,
        notes TEXT NULL,
        added_to_main_balance TINYINT(1) NOT NULL DEFAULT 1,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_shp_shareholder (shareholder_id),
        INDEX idx_shp_date (payment_date),
        CONSTRAINT fk_shp_shareholder FOREIGN KEY (shareholder_id) REFERENCES shareholders(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Ready-to-use Main Balance ledger table so shareholder contributions are
    // immediately credited and ready whenever the Main Balance page is built.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS main_balance_transactions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tx_date VARCHAR(20) NOT NULL,
        direction ENUM('credit', 'debit') NOT NULL DEFAULT 'credit',
        source_type VARCHAR(60) NOT NULL,
        source_id INT NULL,
        reference_no VARCHAR(60) NULL,
        title VARCHAR(255) NOT NULL,
        description TEXT NULL,
        payment_method VARCHAR(30) NULL,
        amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_mb_source (source_type, source_id),
        INDEX idx_mb_date (tx_date),
        INDEX idx_mb_direction (direction)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Safe additive migration for Shareholder View Portal login (phone/email + password)
    try {
      const dbName = process.env.DB_NAME || "solvex_db";
      const [shCols]: any = await pool.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'shareholders'`,
        [dbName]
      );
      const colNames = new Set((shCols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));
      if (!colNames.has("password_hash")) {
        await pool.query("ALTER TABLE shareholders ADD COLUMN password_hash VARCHAR(255) NULL AFTER email");
      }
      if (!colNames.has("portal_enabled")) {
        await pool.query("ALTER TABLE shareholders ADD COLUMN portal_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER password_hash");
      }
    } catch (migErr: any) {
      console.warn("Shareholder portal migration warning:", migErr?.message);
    }

    tablesInitialized = true;
  } catch (err: any) {
    console.error("ensureShareholderTables Error:", err?.message || err);
  }
};

const todayIso = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
};

const generateShareholderCode = async (executor: {
  query: (sql: string, params?: any[]) => Promise<any>;
}): Promise<string> => {
  const [rows]: any = await executor.query(
    "SELECT shareholder_code FROM shareholders ORDER BY id DESC LIMIT 1"
  );
  let nextSeq = 1;
  if (rows && rows.length > 0 && rows[0].shareholder_code) {
    const parts = String(rows[0].shareholder_code).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(last) && last > 0) nextSeq = last + 1;
  }
  let candidate = `SH-${String(nextSeq).padStart(4, "0")}`;
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      "SELECT id FROM shareholders WHERE shareholder_code = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `SH-${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const generateReceiptNo = async (executor: {
  query: (sql: string, params?: any[]) => Promise<any>;
}): Promise<string> => {
  const year = new Date().getFullYear();
  const [rows]: any = await executor.query(
    "SELECT receipt_no FROM shareholder_payments WHERE receipt_no LIKE ? ORDER BY id DESC LIMIT 1",
    [`SHR-${year}-%`]
  );
  let nextSeq = 1;
  if (rows && rows.length > 0 && rows[0].receipt_no) {
    const parts = String(rows[0].receipt_no).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(last) && last > 0) nextSeq = last + 1;
  }
  let candidate = `SHR-${year}-${String(nextSeq).padStart(4, "0")}`;
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      "SELECT id FROM shareholder_payments WHERE receipt_no = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `SHR-${year}-${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const recalculateShareholderTotals = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  shareholderId: number
): Promise<{ paid: number; due: number; status: "paid" | "partial" | "unpaid" }> => {
  const [shRows]: any = await executor.query(
    "SELECT committed_amount FROM shareholders WHERE id = ? LIMIT 1",
    [shareholderId]
  );
  const committed = round2(Number(shRows?.[0]?.committed_amount) || 0);

  const [sumRows]: any = await executor.query(
    "SELECT COALESCE(SUM(amount), 0) AS totalPaid FROM shareholder_payments WHERE shareholder_id = ?",
    [shareholderId]
  );
  const paid = round2(Number(sumRows?.[0]?.totalPaid) || 0);
  const due = round2(Math.max(0, committed - paid));

  let status: "paid" | "partial" | "unpaid" = "unpaid";
  if (paid <= 0) status = "unpaid";
  else if (committed > 0 && paid < committed) status = "partial";
  else status = "paid";

  await executor.query(
    `UPDATE shareholders
     SET paid_amount = ?,
         due_amount = ?,
         payment_status = ?
     WHERE id = ?`,
    [paid.toFixed(2), due.toFixed(2), status, shareholderId]
  );

  return { paid, due, status };
};

const normalizePayment = (row: any) => ({
  id: Number(row.id),
  receiptNo: row.receipt_no,
  shareholderId: Number(row.shareholder_id),
  shareholderName: row.shareholder_name || undefined,
  shareholderCode: row.shareholder_code || undefined,
  shareholderPhone: row.shareholder_phone || undefined,
  sharePercent: row.share_percent !== undefined ? Number(row.share_percent) : undefined,
  paymentDate: row.payment_date,
  amount: Number(row.amount) || 0,
  isPartial: Boolean(row.is_partial),
  paymentType: row.payment_type || "installment",
  paymentMethod: row.payment_method || "bank",
  referenceNo: row.reference_no || null,
  receiptUrl: row.receipt_url || null,
  notes: row.notes || null,
  addedToMainBalance: Boolean(row.added_to_main_balance),
  recordedBy: row.recorded_by_name || null,
  createdAt: row.created_at,
});

const normalizeShareholder = (row: any, paymentsCount?: number) => ({
  id: Number(row.id),
  shareholderCode: row.shareholder_code,
  name: row.name,
  phone: row.phone,
  email: row.email || null,
  address: row.address || null,
  photoUrl: row.photo_url || null,
  nidNumber: row.nid_number || null,
  nidFrontUrl: row.nid_front_url || null,
  nidBackUrl: row.nid_back_url || null,
  nomineeName: row.nominee_name || null,
  nomineeRelation: row.nominee_relation || null,
  nomineePhone: row.nominee_phone || null,
  nomineeNid: row.nominee_nid || null,
  nomineeAddress: row.nominee_address || null,
  nomineePhotoUrl: row.nominee_photo_url || null,
  nomineeNidFrontUrl: row.nominee_nid_front_url || null,
  nomineeNidBackUrl: row.nominee_nid_back_url || null,
  nomineeNotes: row.nominee_notes || null,
  sharePercent: Number(row.share_percent) || 0,
  committedAmount: Number(row.committed_amount) || 0,
  paidAmount: Number(row.paid_amount) || 0,
  dueAmount: Number(row.due_amount) || 0,
  paymentStatus: row.payment_status || "unpaid",
  joinDate: row.join_date,
  status: row.status === "inactive" ? "inactive" : "active",
  bankName: row.bank_name || null,
  bankAccountNo: row.bank_account_no || null,
  notes: row.notes || null,
  hasPortalPassword: Boolean(row.password_hash),
  portalEnabled: row.portal_enabled !== 0 && row.portal_enabled !== false,
  paymentsCount: paymentsCount ?? (Number(row.payments_count) || 0),
  lastPaymentDate: row.last_payment_date || null,
  createdBy: row.created_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const getShareholders = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureShareholderTables();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const paymentStatus =
      typeof req.query.paymentStatus === "string" ? req.query.paymentStatus.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(s.name LIKE ? OR s.shareholder_code LIKE ? OR s.phone LIKE ? OR s.email LIKE ? OR s.nid_number LIKE ? OR s.nominee_name LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like, like);
    }

    if (status && status !== "all" && ["active", "inactive"].includes(status)) {
      whereClauses.push("s.status = ?");
      params.push(status);
    }

    if (
      paymentStatus &&
      paymentStatus !== "all" &&
      ["paid", "partial", "unpaid"].includes(paymentStatus)
    ) {
      whereClauses.push("s.payment_status = ?");
      params.push(paymentStatus);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `
      SELECT
        s.*,
        (SELECT COUNT(*) FROM shareholder_payments sp WHERE sp.shareholder_id = s.id) AS payments_count,
        (SELECT MAX(sp.payment_date) FROM shareholder_payments sp WHERE sp.shareholder_id = s.id) AS last_payment_date
      FROM shareholders s
      ${whereSql}
      ORDER BY s.id DESC
      `,
      params
    );

    const [statsRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalShareholders,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS activeCount,
        SUM(CASE WHEN status = 'inactive' THEN 1 ELSE 0 END) AS inactiveCount,
        COALESCE(SUM(CASE WHEN status = 'active' THEN share_percent ELSE 0 END), 0) AS totalAllocatedSharePct,
        COALESCE(SUM(committed_amount), 0) AS totalCommittedAmount,
        COALESCE(SUM(paid_amount), 0) AS totalPaidAmount,
        COALESCE(SUM(due_amount), 0) AS totalDueAmount,
        SUM(CASE WHEN payment_status = 'paid' THEN 1 ELSE 0 END) AS paidCount,
        SUM(CASE WHEN payment_status = 'partial' THEN 1 ELSE 0 END) AS partialCount,
        SUM(CASE WHEN payment_status = 'unpaid' THEN 1 ELSE 0 END) AS unpaidCount
      FROM shareholders
    `);

    const [mbRows]: any = await pool.query(`
      SELECT COALESCE(SUM(amount), 0) AS mainBalanceCredited, COUNT(*) AS totalPaymentsCount
      FROM main_balance_transactions
      WHERE source_type = 'shareholder_investment' AND direction = 'credit'
    `);

    const s = statsRows?.[0] || {};
    const mb = mbRows?.[0] || {};
    const allocatedPct = round2(Number(s.totalAllocatedSharePct) || 0);

    res.json({
      success: true,
      data: (rows || []).map((r: any) => normalizeShareholder(r)),
      stats: {
        totalShareholders: Number(s.totalShareholders) || 0,
        activeCount: Number(s.activeCount) || 0,
        inactiveCount: Number(s.inactiveCount) || 0,
        totalAllocatedSharePct: allocatedPct,
        remainingSharePct: round2(Math.max(0, 100 - allocatedPct)),
        totalCommittedAmount: Number(s.totalCommittedAmount) || 0,
        totalPaidAmount: Number(s.totalPaidAmount) || 0,
        totalDueAmount: Number(s.totalDueAmount) || 0,
        paidCount: Number(s.paidCount) || 0,
        partialCount: Number(s.partialCount) || 0,
        unpaidCount: Number(s.unpaidCount) || 0,
        mainBalanceCredited: Number(mb.mainBalanceCredited) || 0,
        totalPaymentsCount: Number(mb.totalPaymentsCount) || 0,
      },
    });
  } catch (error: any) {
    console.error("getShareholders Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load shareholders",
      error: error.message,
    });
  }
};

export const getAllShareholderPayments = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureShareholderTables();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const paymentMethod =
      typeof req.query.paymentMethod === "string" ? req.query.paymentMethod.trim() : "";
    const partialFilter =
      typeof req.query.partialFilter === "string" ? req.query.partialFilter.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(sp.receipt_no LIKE ? OR sp.reference_no LIKE ? OR s.name LIKE ? OR s.shareholder_code LIKE ? OR s.phone LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    if (
      paymentMethod &&
      paymentMethod !== "all" &&
      (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
    ) {
      whereClauses.push("sp.payment_method = ?");
      params.push(paymentMethod);
    }

    if (partialFilter === "partial") {
      whereClauses.push("sp.is_partial = 1");
    } else if (partialFilter === "full") {
      whereClauses.push("sp.is_partial = 0");
    }

    if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      whereClauses.push("sp.payment_date >= ?");
      params.push(startDate);
    }

    if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      whereClauses.push("sp.payment_date <= ?");
      params.push(endDate);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `
      SELECT
        sp.*,
        s.name AS shareholder_name,
        s.shareholder_code,
        s.phone AS shareholder_phone,
        s.share_percent
      FROM shareholder_payments sp
      INNER JOIN shareholders s ON s.id = sp.shareholder_id
      ${whereSql}
      ORDER BY sp.payment_date DESC, sp.id DESC
      `,
      params
    );

    const totalAmount = (rows || []).reduce(
      (sum: number, r: any) => sum + (Number(r.amount) || 0),
      0
    );

    res.json({
      success: true,
      data: (rows || []).map(normalizePayment),
      totalAmount: round2(totalAmount),
    });
  } catch (error: any) {
    console.error("getAllShareholderPayments Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load shareholder payment history",
      error: error.message,
    });
  }
};

export const getShareholderById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureShareholderTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid shareholder ID" });
      return;
    }

    const [shRows]: any = await pool.query(
      "SELECT * FROM shareholders WHERE id = ? LIMIT 1",
      [id]
    );
    if (!shRows || shRows.length === 0) {
      res.status(404).json({ success: false, message: "Shareholder not found" });
      return;
    }

    const [payRows]: any = await pool.query(
      `SELECT * FROM shareholder_payments WHERE shareholder_id = ? ORDER BY payment_date DESC, id DESC`,
      [id]
    );

    res.json({
      success: true,
      data: {
        ...normalizeShareholder(shRows[0], (payRows || []).length),
        payments: (payRows || []).map(normalizePayment),
      },
    });
  } catch (error: any) {
    console.error("getShareholderById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load shareholder details",
      error: error.message,
    });
  }
};

export const createShareholder = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureShareholderTables();
  const connection = await pool.getConnection();
  try {
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const phone = String(body.phone || "").trim();
    if (!name) {
      res.status(400).json({ success: false, message: "Shareholder name is required." });
      return;
    }
    if (!phone) {
      res.status(400).json({ success: false, message: "Shareholder phone number is required." });
      return;
    }

    const sharePercent = round2(Math.max(0, Number(body.sharePercent) || 0));
    if (sharePercent > 100) {
      res.status(400).json({
        success: false,
        message: "Share percentage cannot exceed 100%.",
      });
      return;
    }

    const status: "active" | "inactive" =
      body.status === "inactive" ? "inactive" : "active";

    await connection.beginTransaction();

    // Ensure total active share % across all shareholders never exceeds 100%
    if (status === "active" && sharePercent > 0) {
      const [allocRows]: any = await connection.query(
        "SELECT COALESCE(SUM(share_percent), 0) AS allocated FROM shareholders WHERE status = 'active' FOR UPDATE"
      );
      const allocated = round2(Number(allocRows?.[0]?.allocated) || 0);
      if (allocated + sharePercent > 100.001) {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: `Only ${round2(Math.max(0, 100 - allocated))}% share is remaining (${allocated}% already allocated).`,
        });
        return;
      }
    }

    const code = await generateShareholderCode(connection);
    const committedAmount = round2(Math.max(0, Number(body.committedAmount) || 0));
    const initialPaid = round2(Math.max(0, Number(body.initialPaymentAmount) || 0));
    const joinDate =
      body.joinDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.joinDate))
        ? String(body.joinDate)
        : todayIso();

    const rawPortalPassword =
      typeof body.password === "string" ? body.password.trim() : "";
    if (rawPortalPassword && rawPortalPassword.length < 6) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Portal password must be at least 6 characters long.",
      });
      return;
    }
    const passwordHash = rawPortalPassword
      ? await bcrypt.hash(rawPortalPassword, 10)
      : null;
    const portalEnabled = body.portalEnabled === false ? 0 : 1;

    const [insertRes]: any = await connection.query(
      `INSERT INTO shareholders (
        shareholder_code, name, phone, email, password_hash, portal_enabled, address, photo_url,
        nid_number, nid_front_url, nid_back_url,
        nominee_name, nominee_relation, nominee_phone, nominee_nid, nominee_address,
        nominee_photo_url, nominee_nid_front_url, nominee_nid_back_url, nominee_notes,
        share_percent, committed_amount, paid_amount, due_amount, payment_status,
        join_date, status, bank_name, bank_account_no, notes,
        created_by, created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'unpaid', ?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        name,
        phone,
        body.email ? String(body.email).trim() : null,
        passwordHash,
        portalEnabled,
        body.address ? String(body.address).trim() : null,
        body.photoUrl ? String(body.photoUrl).trim() : null,
        body.nidNumber ? String(body.nidNumber).trim() : null,
        body.nidFrontUrl ? String(body.nidFrontUrl).trim() : null,
        body.nidBackUrl ? String(body.nidBackUrl).trim() : null,
        body.nomineeName ? String(body.nomineeName).trim() : null,
        body.nomineeRelation ? String(body.nomineeRelation).trim() : null,
        body.nomineePhone ? String(body.nomineePhone).trim() : null,
        body.nomineeNid ? String(body.nomineeNid).trim() : null,
        body.nomineeAddress ? String(body.nomineeAddress).trim() : null,
        body.nomineePhotoUrl ? String(body.nomineePhotoUrl).trim() : null,
        body.nomineeNidFrontUrl ? String(body.nomineeNidFrontUrl).trim() : null,
        body.nomineeNidBackUrl ? String(body.nomineeNidBackUrl).trim() : null,
        body.nomineeNotes ? String(body.nomineeNotes).trim() : null,
        sharePercent.toFixed(2),
        committedAmount.toFixed(2),
        committedAmount.toFixed(2),
        joinDate,
        status,
        body.bankName ? String(body.bankName).trim() : null,
        body.bankAccountNo ? String(body.bankAccountNo).trim() : null,
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const shareholderId = Number(insertRes.insertId);

    // If initial payment was provided, log it AND credit main_balance_transactions!
    if (initialPaid > 0) {
      const receiptNo = await generateReceiptNo(connection);
      const payDate =
        body.initialPaymentDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.initialPaymentDate))
          ? String(body.initialPaymentDate)
          : joinDate;
      const methodRaw = String(body.initialPaymentMethod || "bank");
      const method = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(methodRaw)
        ? methodRaw
        : "bank";
      const isPartial =
        body.initialIsPartial !== undefined
          ? Boolean(body.initialIsPartial)
          : committedAmount > 0 && initialPaid < committedAmount;

      const [payRes]: any = await connection.query(
        `INSERT INTO shareholder_payments (
          receipt_no, shareholder_id, payment_date, amount, is_partial,
          payment_type, payment_method, reference_no, receipt_url, notes,
          added_to_main_balance, recorded_by, recorded_by_name
        ) VALUES (?, ?, ?, ?, ?, 'initial', ?, ?, ?, ?, 1, ?, ?)`,
        [
          receiptNo,
          shareholderId,
          payDate,
          initialPaid.toFixed(2),
          isPartial ? 1 : 0,
          method,
          body.initialReferenceNo ? String(body.initialReferenceNo).trim() : null,
          body.initialReceiptUrl ? String(body.initialReceiptUrl).trim() : null,
          body.initialPaymentNotes ? String(body.initialPaymentNotes).trim() : "Initial share payment",
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );

      // Auto-credit Main Balance ledger
      await connection.query(
        `INSERT INTO main_balance_transactions (
          tx_date, direction, source_type, source_id, reference_no,
          title, description, payment_method, amount, recorded_by, recorded_by_name
        ) VALUES (?, 'credit', 'shareholder_investment', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          payDate,
          Number(payRes.insertId),
          receiptNo,
          `Shareholder Investment — ${name}`,
          `${code} · ${sharePercent}% share (${isPartial ? "Partial" : "Full"} payment)`,
          method,
          initialPaid.toFixed(2),
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );
    }

    await recalculateShareholderTotals(connection, shareholderId);
    await connection.commit();

    const [createdRows]: any = await pool.query(
      "SELECT * FROM shareholders WHERE id = ? LIMIT 1",
      [shareholderId]
    );

    res.status(201).json({
      success: true,
      message:
        initialPaid > 0
          ? `Shareholder added and ৳${initialPaid.toLocaleString("en-BD")} credited to Main Balance.`
          : "Shareholder added successfully.",
      data: normalizeShareholder(createdRows[0], initialPaid > 0 ? 1 : 0),
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("createShareholder Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to create shareholder",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const updateShareholder = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureShareholderTables();
  const connection = await pool.getConnection();
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid shareholder ID" });
      return;
    }

    await connection.beginTransaction();

    const [existingRows]: any = await connection.query(
      "SELECT * FROM shareholders WHERE id = ? FOR UPDATE",
      [id]
    );
    if (!existingRows || existingRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Shareholder not found" });
      return;
    }
    const existing = existingRows[0];
    const body = req.body || {};

    const nextName =
      body.name !== undefined ? String(body.name).trim() : existing.name;
    const nextPhone =
      body.phone !== undefined ? String(body.phone).trim() : existing.phone;
    if (!nextName || !nextPhone) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Shareholder name and phone number are required.",
      });
      return;
    }

    const nextShare =
      body.sharePercent !== undefined
        ? round2(Math.max(0, Number(body.sharePercent) || 0))
        : Number(existing.share_percent) || 0;
    const nextStatus: "active" | "inactive" =
      body.status !== undefined
        ? body.status === "inactive"
          ? "inactive"
          : "active"
        : existing.status;

    if (nextShare > 100) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Share percentage cannot exceed 100%.",
      });
      return;
    }

    if (nextStatus === "active" && nextShare > 0) {
      const [allocRows]: any = await connection.query(
        "SELECT COALESCE(SUM(share_percent), 0) AS allocated FROM shareholders WHERE status = 'active' AND id != ? FOR UPDATE",
        [id]
      );
      const allocated = round2(Number(allocRows?.[0]?.allocated) || 0);
      if (allocated + nextShare > 100.001) {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: `Only ${round2(Math.max(0, 100 - allocated))}% share is available (${allocated}% allocated to other active shareholders).`,
        });
        return;
      }
    }

    const nextCommitted =
      body.committedAmount !== undefined
        ? round2(Math.max(0, Number(body.committedAmount) || 0))
        : Number(existing.committed_amount) || 0;

    const strOrNull = (val: any, fallback: any) =>
      val !== undefined ? (val ? String(val).trim() : null) : fallback;

    const rawPortalPassword =
      typeof body.password === "string" ? body.password.trim() : "";
    if (rawPortalPassword && rawPortalPassword.length < 6) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Portal password must be at least 6 characters long.",
      });
      return;
    }
    const nextPasswordHash = rawPortalPassword
      ? await bcrypt.hash(rawPortalPassword, 10)
      : existing.password_hash || null;
    const nextPortalEnabled =
      body.portalEnabled !== undefined
        ? body.portalEnabled
          ? 1
          : 0
        : existing.portal_enabled !== 0
        ? 1
        : 0;

    await connection.query(
      `UPDATE shareholders
       SET name = ?,
           phone = ?,
           email = ?,
           password_hash = ?,
           portal_enabled = ?,
           address = ?,
           photo_url = ?,
           nid_number = ?,
           nid_front_url = ?,
           nid_back_url = ?,
           nominee_name = ?,
           nominee_relation = ?,
           nominee_phone = ?,
           nominee_nid = ?,
           nominee_address = ?,
           nominee_photo_url = ?,
           nominee_nid_front_url = ?,
           nominee_nid_back_url = ?,
           nominee_notes = ?,
           share_percent = ?,
           committed_amount = ?,
           join_date = ?,
           status = ?,
           bank_name = ?,
           bank_account_no = ?,
           notes = ?
       WHERE id = ?`,
      [
        nextName,
        nextPhone,
        strOrNull(body.email, existing.email),
        nextPasswordHash,
        nextPortalEnabled,
        strOrNull(body.address, existing.address),
        strOrNull(body.photoUrl, existing.photo_url),
        strOrNull(body.nidNumber, existing.nid_number),
        strOrNull(body.nidFrontUrl, existing.nid_front_url),
        strOrNull(body.nidBackUrl, existing.nid_back_url),
        strOrNull(body.nomineeName, existing.nominee_name),
        strOrNull(body.nomineeRelation, existing.nominee_relation),
        strOrNull(body.nomineePhone, existing.nominee_phone),
        strOrNull(body.nomineeNid, existing.nominee_nid),
        strOrNull(body.nomineeAddress, existing.nominee_address),
        strOrNull(body.nomineePhotoUrl, existing.nominee_photo_url),
        strOrNull(body.nomineeNidFrontUrl, existing.nominee_nid_front_url),
        strOrNull(body.nomineeNidBackUrl, existing.nominee_nid_back_url),
        strOrNull(body.nomineeNotes, existing.nominee_notes),
        nextShare.toFixed(2),
        nextCommitted.toFixed(2),
        body.joinDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.joinDate))
          ? String(body.joinDate)
          : existing.join_date,
        nextStatus,
        strOrNull(body.bankName, existing.bank_name),
        strOrNull(body.bankAccountNo, existing.bank_account_no),
        strOrNull(body.notes, existing.notes),
        id,
      ]
    );

    await recalculateShareholderTotals(connection, id);
    await connection.commit();

    const [updatedRows]: any = await pool.query(
      "SELECT * FROM shareholders WHERE id = ? LIMIT 1",
      [id]
    );

    res.json({
      success: true,
      message: "Shareholder details updated successfully.",
      data: normalizeShareholder(updatedRows[0]),
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("updateShareholder Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update shareholder",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const recordShareholderPayment = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureShareholderTables();
  const connection = await pool.getConnection();
  try {
    const shareholderId = Number(req.params.id);
    if (!Number.isFinite(shareholderId)) {
      res.status(400).json({ success: false, message: "Invalid shareholder ID" });
      return;
    }

    const body = req.body || {};
    const amount = round2(Number(body.amount) || 0);
    if (amount <= 0) {
      res.status(400).json({
        success: false,
        message: "Payment amount must be greater than 0.",
      });
      return;
    }

    await connection.beginTransaction();

    const [shRows]: any = await connection.query(
      "SELECT * FROM shareholders WHERE id = ? FOR UPDATE",
      [shareholderId]
    );
    if (!shRows || shRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Shareholder not found" });
      return;
    }
    const sh = shRows[0];

    const committed = Number(sh.committed_amount) || 0;
    const prevPaid = Number(sh.paid_amount) || 0;
    const newTotalPaid = round2(prevPaid + amount);
    const isPartial =
      body.isPartial !== undefined
        ? Boolean(body.isPartial)
        : committed > 0 && newTotalPaid < committed;

    const paymentDate =
      body.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.paymentDate))
        ? String(body.paymentDate)
        : todayIso();
    const methodRaw = String(body.paymentMethod || "bank");
    const paymentMethod = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(methodRaw)
      ? methodRaw
      : "bank";
    const typeRaw = String(body.paymentType || (isPartial ? "installment" : "final"));
    const paymentType = (ALLOWED_PAYMENT_TYPES as readonly string[]).includes(typeRaw)
      ? typeRaw
      : "installment";

    const receiptNo = await generateReceiptNo(connection);

    const [payRes]: any = await connection.query(
      `INSERT INTO shareholder_payments (
        receipt_no, shareholder_id, payment_date, amount, is_partial,
        payment_type, payment_method, reference_no, receipt_url, notes,
        added_to_main_balance, recorded_by, recorded_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        receiptNo,
        shareholderId,
        paymentDate,
        amount.toFixed(2),
        isPartial ? 1 : 0,
        paymentType,
        paymentMethod,
        body.referenceNo ? String(body.referenceNo).trim() : null,
        body.receiptUrl ? String(body.receiptUrl).trim() : null,
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const paymentId = Number(payRes.insertId);

    // Automatically credit Main Balance ledger
    await connection.query(
      `INSERT INTO main_balance_transactions (
        tx_date, direction, source_type, source_id, reference_no,
        title, description, payment_method, amount, recorded_by, recorded_by_name
      ) VALUES (?, 'credit', 'shareholder_investment', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        paymentDate,
        paymentId,
        receiptNo,
        `Shareholder Investment — ${sh.name}`,
        `${sh.shareholder_code} · ${sh.share_percent}% share (${isPartial ? "Partial" : "Full"} payment)`,
        paymentMethod,
        amount.toFixed(2),
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const totals = await recalculateShareholderTotals(connection, shareholderId);
    await connection.commit();

    const [payRows]: any = await pool.query(
      `SELECT sp.*, s.name AS shareholder_name, s.shareholder_code, s.phone AS shareholder_phone, s.share_percent
       FROM shareholder_payments sp
       INNER JOIN shareholders s ON s.id = sp.shareholder_id
       WHERE sp.id = ? LIMIT 1`,
      [paymentId]
    );

    res.status(201).json({
      success: true,
      message: `৳${amount.toLocaleString("en-BD")} recorded & added to Main Balance.`,
      data: normalizePayment(payRows[0]),
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("recordShareholderPayment Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to record shareholder payment",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const deleteShareholderPayment = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureShareholderTables();
  const connection = await pool.getConnection();
  try {
    const shareholderId = Number(req.params.id);
    const paymentId = Number(req.params.paymentId);
    if (!Number.isFinite(shareholderId) || !Number.isFinite(paymentId)) {
      res.status(400).json({ success: false, message: "Invalid ID" });
      return;
    }

    await connection.beginTransaction();

    const [rows]: any = await connection.query(
      "SELECT * FROM shareholder_payments WHERE id = ? AND shareholder_id = ? LIMIT 1",
      [paymentId, shareholderId]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Payment record not found" });
      return;
    }

    await connection.query(
      "DELETE FROM main_balance_transactions WHERE source_type = 'shareholder_investment' AND source_id = ?",
      [paymentId]
    );
    await connection.query("DELETE FROM shareholder_payments WHERE id = ?", [paymentId]);

    const totals = await recalculateShareholderTotals(connection, shareholderId);
    await connection.commit();

    res.json({
      success: true,
      message: "Payment deleted and Main Balance entry reversed.",
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("deleteShareholderPayment Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete payment",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const deleteShareholder = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureShareholderTables();
  const connection = await pool.getConnection();
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid shareholder ID" });
      return;
    }

    await connection.beginTransaction();

    const [payRows]: any = await connection.query(
      "SELECT id FROM shareholder_payments WHERE shareholder_id = ?",
      [id]
    );
    const payIds = (payRows || []).map((r: any) => Number(r.id));
    if (payIds.length > 0) {
      await connection.query(
        "DELETE FROM main_balance_transactions WHERE source_type = 'shareholder_investment' AND source_id IN (?)",
        [payIds]
      );
    }

    const [delRes]: any = await connection.query("DELETE FROM shareholders WHERE id = ?", [
      id,
    ]);
    if (!delRes?.affectedRows) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Shareholder not found" });
      return;
    }

    await connection.commit();
    res.json({
      success: true,
      message: "Shareholder and linked payment records deleted.",
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("deleteShareholder Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete shareholder",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};
