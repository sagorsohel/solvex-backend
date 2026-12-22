import { Response } from "express";
import { pool } from "../db/index.js";
import { activityLogs } from "../db/schema.js";
import { db } from "../db/index.js";
import { AuthenticatedRequest } from "../middleware/auth.js";

let tableEnsured = false;

export const ensureBalanceTable = async (): Promise<void> => {
  if (tableEnsured) return;
  try {
    // Same schema as shareholder.controller.ts so both modules share the exact ledger safely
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

    const dbName = process.env.DB_NAME || "solvex_db";
    const [existingCols]: any = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'main_balance_transactions'`,
      [dbName]
    );
    const colSet = new Set(
      (existingCols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase())
    );

    const addColumnIfMissing = async (name: string, definition: string) => {
      if (colSet.has(name.toLowerCase())) return;
      await pool.query(
        `ALTER TABLE main_balance_transactions ADD COLUMN ${name} ${definition}`
      );
      console.log(`✅ Added '${name}' column to 'main_balance_transactions'`);
    };

    await addColumnIfMissing("bank_name", "VARCHAR(150) NULL AFTER payment_method");
    await addColumnIfMissing("account_no", "VARCHAR(100) NULL AFTER bank_name");
    await addColumnIfMissing("attachment_url", "VARCHAR(500) NULL AFTER description");

    tableEnsured = true;
  } catch (err: any) {
    console.error("ensureBalanceTable Error:", err?.message || err);
  }
};

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

const todayIso = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
};

const MANUAL_SOURCE_TYPES = new Set([
  "opening_balance",
  "manual_deposit",
  "manual_withdrawal",
  "bank_transfer",
  "balance_adjustment",
  "other",
]);

const DEFAULT_TITLES: Record<string, string> = {
  opening_balance: "Opening Fund Balance",
  manual_deposit: "Fund Added",
  manual_withdrawal: "Fund Withdrawn",
  bank_transfer: "Bank Transfer",
  balance_adjustment: "Balance Adjustment",
  other: "Fund Entry",
};

const generateReferenceNo = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  direction: "credit" | "debit"
): Promise<string> => {
  const year = new Date().getFullYear();
  const prefix = direction === "debit" ? `FWD-${year}-` : `FND-${year}-`;
  const [rows]: any = await executor.query(
    `SELECT reference_no FROM main_balance_transactions
     WHERE reference_no LIKE ? ORDER BY id DESC LIMIT 1`,
    [`${prefix}%`]
  );
  let nextSeq = 1;
  if (rows && rows.length > 0 && rows[0].reference_no) {
    const parts = String(rows[0].reference_no).split("-");
    const lastNum = parseInt(parts[parts.length - 1], 10);
    if (!Number.isNaN(lastNum)) nextSeq = lastNum + 1;
  }
  return `${prefix}${String(nextSeq).padStart(4, "0")}`;
};

const mapRow = (row: any, runningBalance?: number) => ({
  id: Number(row.id),
  txDate: row.tx_date,
  direction: row.direction as "credit" | "debit",
  sourceType: row.source_type,
  sourceId: row.source_id ? Number(row.source_id) : null,
  referenceNo: row.reference_no || null,
  title: row.title,
  description: row.description || null,
  paymentMethod: row.payment_method || "cash",
  bankName: row.bank_name || null,
  accountNo: row.account_no || null,
  attachmentUrl: row.attachment_url || null,
  amount: round2(Number(row.amount) || 0),
  runningBalance: runningBalance !== undefined ? round2(runningBalance) : undefined,
  recordedBy: row.recorded_by ? Number(row.recorded_by) : null,
  recordedByName: row.recorded_by_name || null,
  isManual:
    row.source_type !== "shareholder_investment" &&
    row.source_type !== "dividend_payout",
  createdAt: row.created_at,
});

const getRunningBalanceMap = async (): Promise<{
  map: Map<number, number>;
  currentBalance: number;
}> => {
  const [allRows]: any = await pool.query(
    `SELECT id, direction, amount
     FROM main_balance_transactions
     ORDER BY tx_date ASC, id ASC`
  );
  const map = new Map<number, number>();
  let running = 0;
  for (const r of allRows || []) {
    const amt = Number(r.amount) || 0;
    running = r.direction === "debit" ? round2(running - amt) : round2(running + amt);
    map.set(Number(r.id), running);
  }
  return { map, currentBalance: round2(running) };
};

export const getBalanceSummary = async (
  _req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBalanceTable();

    const [totalsRows]: any = await pool.query(`
      SELECT
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END), 0) AS totalAdded,
        COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END), 0) AS totalWithdrawn,
        COALESCE(SUM(CASE WHEN direction = 'credit' AND source_type = 'shareholder_investment' THEN amount ELSE 0 END), 0) AS shareholderTotal,
        COALESCE(SUM(CASE WHEN direction = 'credit' AND source_type <> 'shareholder_investment' THEN amount ELSE 0 END), 0) AS manualDepositTotal,
        COALESCE(SUM(CASE WHEN source_type = 'opening_balance' AND direction = 'credit' THEN amount ELSE 0 END), 0) AS openingTotal,
        COUNT(*) AS transactionsCount,
        MAX(tx_date) AS lastTransactionDate
      FROM main_balance_transactions
    `);

    const [methodRows]: any = await pool.query(`
      SELECT
        COALESCE(NULLIF(payment_method, ''), 'other') AS method,
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END), 0) AS credit,
        COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END), 0) AS debit,
        COUNT(*) AS count
      FROM main_balance_transactions
      GROUP BY COALESCE(NULLIF(payment_method, ''), 'other')
      ORDER BY (COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END), 0) - COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END), 0)) DESC
    `);

    const row = totalsRows?.[0] || {};
    const totalAdded = round2(Number(row.totalAdded) || 0);
    const totalWithdrawn = round2(Number(row.totalWithdrawn) || 0);

    res.json({
      success: true,
      data: {
        currentBalance: round2(totalAdded - totalWithdrawn),
        totalAdded,
        totalWithdrawn,
        shareholderTotal: round2(Number(row.shareholderTotal) || 0),
        manualDepositTotal: round2(Number(row.manualDepositTotal) || 0),
        openingTotal: round2(Number(row.openingTotal) || 0),
        transactionsCount: Number(row.transactionsCount) || 0,
        lastTransactionDate: row.lastTransactionDate || null,
        methodBreakdown: (methodRows || []).map((m: any) => ({
          method: m.method,
          credit: round2(Number(m.credit) || 0),
          debit: round2(Number(m.debit) || 0),
          net: round2((Number(m.credit) || 0) - (Number(m.debit) || 0)),
          count: Number(m.count) || 0,
        })),
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to load fund balance summary",
      error: err?.message,
    });
  }
};

export const getBalanceTransactions = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBalanceTable();

    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "10"), 10) || 10));
    const offset = (page - 1) * limit;

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const direction = typeof req.query.direction === "string" ? req.query.direction.trim() : "";
    const sourceType = typeof req.query.sourceType === "string" ? req.query.sourceType.trim() : "";
    const paymentMethod =
      typeof req.query.paymentMethod === "string" ? req.query.paymentMethod.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";

    const where: string[] = [];
    const params: any[] = [];

    if (search) {
      where.push(
        "(title LIKE ? OR reference_no LIKE ? OR description LIKE ? OR bank_name LIKE ? OR account_no LIKE ? OR recorded_by_name LIKE ?)"
      );
      const q = `%${search}%`;
      params.push(q, q, q, q, q, q);
    }

    if (direction === "credit" || direction === "debit") {
      where.push("direction = ?");
      params.push(direction);
    }

    if (sourceType && sourceType !== "all") {
      where.push("source_type = ?");
      params.push(sourceType);
    }

    if (paymentMethod && paymentMethod !== "all") {
      where.push("payment_method = ?");
      params.push(paymentMethod);
    }

    if (startDate) {
      where.push("tx_date >= ?");
      params.push(startDate);
    }

    if (endDate) {
      where.push("tx_date <= ?");
      params.push(endDate);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const [countRows]: any = await pool.query(
      `SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END), 0) AS filteredCredit,
        COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END), 0) AS filteredDebit
       FROM main_balance_transactions ${whereSql}`,
      params
    );
    const total = Number(countRows?.[0]?.total) || 0;
    const filteredCredit = round2(Number(countRows?.[0]?.filteredCredit) || 0);
    const filteredDebit = round2(Number(countRows?.[0]?.filteredDebit) || 0);

    const [rows]: any = await pool.query(
      `SELECT * FROM main_balance_transactions ${whereSql}
       ORDER BY tx_date DESC, id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const { map: runningMap, currentBalance } = await getRunningBalanceMap();

    res.json({
      success: true,
      data: (rows || []).map((r: any) => mapRow(r, runningMap.get(Number(r.id)))),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      summary: {
        currentBalance,
        filteredCredit,
        filteredDebit,
        filteredNet: round2(filteredCredit - filteredDebit),
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch balance history",
      error: err?.message,
    });
  }
};

export const createBalanceTransaction = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  const connection = await pool.getConnection();
  try {
    await ensureBalanceTable();
    const body = req.body || {};

    const direction: "credit" | "debit" = body.direction === "debit" ? "debit" : "credit";
    const amount = round2(Number(body.amount) || 0);
    if (amount <= 0) {
      res.status(400).json({
        success: false,
        message: "Amount must be greater than zero.",
      });
      return;
    }

    const rawSource = typeof body.sourceType === "string" ? body.sourceType.trim() : "";
    const sourceType = MANUAL_SOURCE_TYPES.has(rawSource)
      ? rawSource
      : direction === "debit"
      ? "manual_withdrawal"
      : "manual_deposit";

    const txDate =
      typeof body.txDate === "string" && body.txDate.trim()
        ? body.txDate.trim()
        : todayIso();

    const paymentMethod =
      typeof body.paymentMethod === "string" && body.paymentMethod.trim()
        ? body.paymentMethod.trim()
        : "cash";

    const title =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim()
        : DEFAULT_TITLES[sourceType] || (direction === "debit" ? "Fund Withdrawn" : "Fund Added");

    const description =
      typeof body.description === "string" && body.description.trim()
        ? body.description.trim()
        : null;
    const bankName =
      typeof body.bankName === "string" && body.bankName.trim()
        ? body.bankName.trim()
        : null;
    const accountNo =
      typeof body.accountNo === "string" && body.accountNo.trim()
        ? body.accountNo.trim()
        : null;
    const attachmentUrl =
      typeof body.attachmentUrl === "string" && body.attachmentUrl.trim()
        ? body.attachmentUrl.trim()
        : null;

    await connection.beginTransaction();

    const referenceNo =
      typeof body.referenceNo === "string" && body.referenceNo.trim()
        ? body.referenceNo.trim()
        : await generateReferenceNo(connection, direction);

    const [insertRes]: any = await connection.query(
      `INSERT INTO main_balance_transactions (
        tx_date, direction, source_type, source_id, reference_no,
        title, description, attachment_url, payment_method, bank_name, account_no,
        amount, recorded_by, recorded_by_name
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        txDate,
        direction,
        sourceType,
        referenceNo,
        title,
        description,
        attachmentUrl,
        paymentMethod,
        bankName,
        accountNo,
        amount.toFixed(2),
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const [createdRows]: any = await connection.query(
      "SELECT * FROM main_balance_transactions WHERE id = ? LIMIT 1",
      [insertRes.insertId]
    );
    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || null,
        userName: req.user?.name || "Admin",
        action: direction === "debit" ? "FUND_WITHDRAW" : "FUND_DEPOSIT",
        details: `${direction === "debit" ? "Withdrew" : "Added"} ৳${amount.toFixed(2)} via ${paymentMethod} (${referenceNo})`,
      });
    } catch (_) {}

    const { map: runningMap } = await getRunningBalanceMap();
    res.status(201).json({
      success: true,
      message:
        direction === "debit"
          ? "Fund withdrawal recorded successfully."
          : "Fund added to balance successfully.",
      data: mapRow(createdRows[0], runningMap.get(Number(insertRes.insertId))),
    });
  } catch (err: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    res.status(500).json({
      success: false,
      message: "Failed to record balance entry",
      error: err?.message,
    });
  } finally {
    connection.release();
  }
};

export const setFundBalance = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  const connection = await pool.getConnection();
  try {
    await ensureBalanceTable();
    const body = req.body || {};

    const rawTarget = Number(body.targetBalance);
    if (body.targetBalance === undefined || body.targetBalance === "" || Number.isNaN(rawTarget)) {
      res.status(400).json({
        success: false,
        message: "Please enter a valid target fund balance.",
      });
      return;
    }

    const targetBalance = round2(rawTarget);
    if (targetBalance < 0) {
      res.status(400).json({
        success: false,
        message: "Target fund balance cannot be negative.",
      });
      return;
    }

    await connection.beginTransaction();

    const [sumRows]: any = await connection.query(`
      SELECT
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS currentBalance,
        COUNT(*) AS totalCount
      FROM main_balance_transactions
      FOR UPDATE
    `);

    const currentBalance = round2(Number(sumRows?.[0]?.currentBalance) || 0);
    const totalCount = Number(sumRows?.[0]?.totalCount) || 0;
    const diff = round2(targetBalance - currentBalance);

    if (Math.abs(diff) < 0.005) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: `Current fund balance is already ৳${currentBalance.toLocaleString("en-BD", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}.`,
      });
      return;
    }

    const direction: "credit" | "debit" = diff > 0 ? "credit" : "debit";
    const absAmount = round2(Math.abs(diff));
    const sourceType = totalCount === 0 ? "opening_balance" : "balance_adjustment";
    const txDate =
      typeof body.txDate === "string" && body.txDate.trim()
        ? body.txDate.trim()
        : todayIso();
    const paymentMethod =
      typeof body.paymentMethod === "string" && body.paymentMethod.trim()
        ? body.paymentMethod.trim()
        : "cash";
    const bankName =
      typeof body.bankName === "string" && body.bankName.trim()
        ? body.bankName.trim()
        : null;
    const accountNo =
      typeof body.accountNo === "string" && body.accountNo.trim()
        ? body.accountNo.trim()
        : null;

    const title =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim()
        : totalCount === 0
        ? "Opening Fund Balance Set"
        : `Fund Balance Set to ৳${targetBalance.toLocaleString("en-BD", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}`;

    const autoDesc = `Balance adjusted from ৳${currentBalance.toFixed(2)} to ৳${targetBalance.toFixed(2)} (${
      direction === "credit" ? "+" : "-"
    }৳${absAmount.toFixed(2)})`;
    const description =
      typeof body.description === "string" && body.description.trim()
        ? `${body.description.trim()} — ${autoDesc}`
        : autoDesc;

    const referenceNo =
      typeof body.referenceNo === "string" && body.referenceNo.trim()
        ? body.referenceNo.trim()
        : await generateReferenceNo(connection, direction);

    const [insertRes]: any = await connection.query(
      `INSERT INTO main_balance_transactions (
        tx_date, direction, source_type, source_id, reference_no,
        title, description, attachment_url, payment_method, bank_name, account_no,
        amount, recorded_by, recorded_by_name
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      [
        txDate,
        direction,
        sourceType,
        referenceNo,
        title,
        description,
        paymentMethod,
        bankName,
        accountNo,
        absAmount.toFixed(2),
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const [createdRows]: any = await connection.query(
      "SELECT * FROM main_balance_transactions WHERE id = ? LIMIT 1",
      [insertRes.insertId]
    );
    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || null,
        userName: req.user?.name || "Admin",
        action: "FUND_BALANCE_SET",
        details: autoDesc,
      });
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: `Fund balance updated to ৳${targetBalance.toLocaleString("en-BD", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}.`,
      data: mapRow(createdRows[0], targetBalance),
    });
  } catch (err: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    res.status(500).json({
      success: false,
      message: "Failed to set fund balance",
      error: err?.message,
    });
  } finally {
    connection.release();
  }
};

export const updateBalanceTransaction = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBalanceTable();
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) {
      res.status(400).json({ success: false, message: "Invalid entry ID." });
      return;
    }

    const [existingRows]: any = await pool.query(
      "SELECT * FROM main_balance_transactions WHERE id = ? LIMIT 1",
      [id]
    );
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Balance entry not found." });
      return;
    }

    const existing = existingRows[0];
    if (existing.source_type === "shareholder_investment" || existing.source_type === "dividend_payout") {
      res.status(400).json({
        success: false,
        message: "Synced shareholder/dividend entries must be managed from their respective page.",
      });
      return;
    }

    const body = req.body || {};
    const direction: "credit" | "debit" =
      body.direction === "debit"
        ? "debit"
        : body.direction === "credit"
        ? "credit"
        : existing.direction;

    const amount =
      body.amount !== undefined ? round2(Number(body.amount) || 0) : Number(existing.amount);
    if (amount <= 0) {
      res.status(400).json({ success: false, message: "Amount must be greater than zero." });
      return;
    }

    const rawSource = typeof body.sourceType === "string" ? body.sourceType.trim() : existing.source_type;
    const sourceType = MANUAL_SOURCE_TYPES.has(rawSource) ? rawSource : existing.source_type;

    const txDate =
      typeof body.txDate === "string" && body.txDate.trim()
        ? body.txDate.trim()
        : existing.tx_date;
    const title =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim()
        : existing.title;
    const paymentMethod =
      typeof body.paymentMethod === "string" && body.paymentMethod.trim()
        ? body.paymentMethod.trim()
        : existing.payment_method;
    const bankName =
      body.bankName !== undefined
        ? body.bankName && String(body.bankName).trim()
          ? String(body.bankName).trim()
          : null
        : existing.bank_name;
    const accountNo =
      body.accountNo !== undefined
        ? body.accountNo && String(body.accountNo).trim()
          ? String(body.accountNo).trim()
          : null
        : existing.account_no;
    const referenceNo =
      body.referenceNo !== undefined
        ? body.referenceNo && String(body.referenceNo).trim()
          ? String(body.referenceNo).trim()
          : existing.reference_no
        : existing.reference_no;
    const description =
      body.description !== undefined
        ? body.description && String(body.description).trim()
          ? String(body.description).trim()
          : null
        : existing.description;
    const attachmentUrl =
      body.attachmentUrl !== undefined
        ? body.attachmentUrl && String(body.attachmentUrl).trim()
          ? String(body.attachmentUrl).trim()
          : null
        : existing.attachment_url;

    await pool.query(
      `UPDATE main_balance_transactions
       SET tx_date = ?, direction = ?, source_type = ?, reference_no = ?,
           title = ?, description = ?, attachment_url = ?,
           payment_method = ?, bank_name = ?, account_no = ?, amount = ?
       WHERE id = ?`,
      [
        txDate,
        direction,
        sourceType,
        referenceNo,
        title,
        description,
        attachmentUrl,
        paymentMethod,
        bankName,
        accountNo,
        amount.toFixed(2),
        id,
      ]
    );

    const [updatedRows]: any = await pool.query(
      "SELECT * FROM main_balance_transactions WHERE id = ? LIMIT 1",
      [id]
    );
    const { map: runningMap } = await getRunningBalanceMap();

    res.json({
      success: true,
      message: "Balance entry updated successfully.",
      data: mapRow(updatedRows[0], runningMap.get(id)),
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to update balance entry",
      error: err?.message,
    });
  }
};

export const deleteBalanceTransaction = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBalanceTable();
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) {
      res.status(400).json({ success: false, message: "Invalid entry ID." });
      return;
    }

    const [existingRows]: any = await pool.query(
      "SELECT * FROM main_balance_transactions WHERE id = ? LIMIT 1",
      [id]
    );
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Balance entry not found." });
      return;
    }

    const existing = existingRows[0];
    if (existing.source_type === "shareholder_investment" || existing.source_type === "dividend_payout") {
      res.status(400).json({
        success: false,
        message: "Synced shareholder/dividend entries must be removed from their respective page.",
      });
      return;
    }

    await pool.query("DELETE FROM main_balance_transactions WHERE id = ?", [id]);

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || null,
        userName: req.user?.name || "Admin",
        action: "FUND_ENTRY_DELETE",
        details: `Deleted ${existing.direction} entry ${existing.reference_no || `#${id}`} (৳${Number(existing.amount || 0).toFixed(2)})`,
      });
    } catch (_) {}

    res.json({
      success: true,
      message: "Balance entry deleted successfully.",
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to delete balance entry",
      error: err?.message,
    });
  }
};
