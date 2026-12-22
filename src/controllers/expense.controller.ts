import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { checkPeriodLocked } from "./period-closing.controller.js";
import { db, pool } from "../db/index.js";
import { activityLogs } from "../db/schema.js";

let tableInitialized = false;

const ALLOWED_STATUSES = ["pending", "approved", "paid", "rejected"] as const;
const ALLOWED_PAYMENT_METHODS = [
  "cash",
  "bank_transfer",
  "card",
  "mobile_banking",
  "check",
  "other",
] as const;
const ALLOWED_CURRENCIES = ["BDT", "USD", "EUR"] as const;

export const ensureExpensesTable = async (): Promise<void> => {
  if (tableInitialized) return;

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS expenses (
        id INT AUTO_INCREMENT PRIMARY KEY,
        title VARCHAR(191) NOT NULL,
        category VARCHAR(100) NOT NULL DEFAULT 'General',
        amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        currency VARCHAR(10) NOT NULL DEFAULT 'BDT',
        expense_date VARCHAR(20) NOT NULL,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        vendor VARCHAR(191) NULL,
        reference_no VARCHAR(100) NULL,
        receipt_url VARCHAR(500) NULL,
        status ENUM('pending', 'approved', 'paid', 'rejected') NOT NULL DEFAULT 'paid',
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_expense_date (expense_date),
        INDEX idx_category (category),
        INDEX idx_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    tableInitialized = true;
  } catch (err) {
    console.error("ensureExpensesTable Error:", err);
  }
};

const normalizeExpenseRow = (row: any) => ({
  id: Number(row.id),
  title: row.title,
  category: row.category,
  amount: Number(row.amount) || 0,
  currency: row.currency || "BDT",
  expenseDate: row.expense_date,
  paymentMethod: row.payment_method || "cash",
  vendor: row.vendor || null,
  referenceNo: row.reference_no || null,
  receiptUrl: row.receipt_url || null,
  status: row.status,
  notes: row.notes || null,
  createdBy: row.created_by ? Number(row.created_by) : null,
  createdByName: row.created_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/**
 * GET /api/expenses
 * Supports filters: search, category, status, paymentMethod, startDate, endDate, currency
 * Returns list, summary stats (grouped by currency + counts), and distinct categories.
 */
export const getExpenses = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureExpensesTable();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const category = typeof req.query.category === "string" ? req.query.category.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const paymentMethod =
      typeof req.query.paymentMethod === "string" ? req.query.paymentMethod.trim() : "";
    const currency = typeof req.query.currency === "string" ? req.query.currency.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(title LIKE ? OR category LIKE ? OR vendor LIKE ? OR reference_no LIKE ? OR notes LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    if (category && category !== "all") {
      whereClauses.push("category = ?");
      params.push(category);
    }

    if (status && status !== "all" && (ALLOWED_STATUSES as readonly string[]).includes(status)) {
      whereClauses.push("status = ?");
      params.push(status);
    }

    if (
      paymentMethod &&
      paymentMethod !== "all" &&
      (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
    ) {
      whereClauses.push("payment_method = ?");
      params.push(paymentMethod);
    }

    if (
      currency &&
      currency !== "all" &&
      (ALLOWED_CURRENCIES as readonly string[]).includes(currency)
    ) {
      whereClauses.push("currency = ?");
      params.push(currency);
    }

    if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      whereClauses.push("expense_date >= ?");
      params.push(startDate);
    }

    if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      whereClauses.push("expense_date <= ?");
      params.push(endDate);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `SELECT * FROM expenses ${whereSql} ORDER BY expense_date DESC, id DESC`,
      params
    );

    const now = new Date();
    const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

    const [countRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalCount,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pendingCount,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approvedCount,
        SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paidCount,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejectedCount
      FROM expenses
    `);

    const [currencyTotals]: any = await pool.query(
      `
      SELECT
        currency,
        SUM(CASE WHEN status != 'rejected' THEN amount ELSE 0 END) AS totalAmount,
        SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END) AS paidAmount,
        SUM(CASE WHEN status IN ('pending', 'approved') THEN amount ELSE 0 END) AS pendingAmount,
        SUM(CASE WHEN status != 'rejected' AND expense_date LIKE ? THEN amount ELSE 0 END) AS thisMonthAmount
      FROM expenses
      GROUP BY currency
      `,
      [`${monthPrefix}%`]
    );

    const [categoryRows]: any = await pool.query(
      `SELECT DISTINCT category FROM expenses ORDER BY category ASC`
    );

    const [categoryBreakdown]: any = await pool.query(`
      SELECT
        category,
        currency,
        COUNT(*) AS count,
        SUM(CASE WHEN status != 'rejected' THEN amount ELSE 0 END) AS totalAmount
      FROM expenses
      GROUP BY category, currency
      ORDER BY totalAmount DESC
    `);

    const statsRow = countRows[0] || {};
    const totalsByCurrency: Record<
      string,
      { totalAmount: number; paidAmount: number; pendingAmount: number; thisMonthAmount: number }
    > = {};

    for (const row of currencyTotals || []) {
      totalsByCurrency[row.currency] = {
        totalAmount: Number(row.totalAmount) || 0,
        paidAmount: Number(row.paidAmount) || 0,
        pendingAmount: Number(row.pendingAmount) || 0,
        thisMonthAmount: Number(row.thisMonthAmount) || 0,
      };
    }

    res.json({
      success: true,
      data: (rows || []).map(normalizeExpenseRow),
      stats: {
        totalCount: Number(statsRow.totalCount) || 0,
        pendingCount: Number(statsRow.pendingCount) || 0,
        approvedCount: Number(statsRow.approvedCount) || 0,
        paidCount: Number(statsRow.paidCount) || 0,
        rejectedCount: Number(statsRow.rejectedCount) || 0,
        totalsByCurrency,
        categoryBreakdown: (categoryBreakdown || []).map((c: any) => ({
          category: c.category,
          currency: c.currency,
          count: Number(c.count) || 0,
          totalAmount: Number(c.totalAmount) || 0,
        })),
      },
      categories: (categoryRows || []).map((c: any) => c.category).filter(Boolean),
    });
  } catch (error: any) {
    console.error("getExpenses Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load expenses",
      error: error.message,
    });
  }
};

/**
 * GET /api/expenses/:id
 */
export const getExpenseById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureExpensesTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid expense ID" });
      return;
    }

    const [rows]: any = await pool.query("SELECT * FROM expenses WHERE id = ?", [id]);
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Expense not found" });
      return;
    }

    res.json({ success: true, data: normalizeExpenseRow(rows[0]) });
  } catch (error: any) {
    console.error("getExpenseById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch expense",
      error: error.message,
    });
  }
};

/**
 * POST /api/expenses
 */
export const createExpense = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureExpensesTable();

    const {
      title,
      category,
      amount,
      currency,
      expenseDate,
      paymentMethod,
      vendor,
      referenceNo,
      receiptUrl,
      status,
      notes,
    } = req.body;

    if (!title || !String(title).trim()) {
      res.status(400).json({ success: false, message: "Expense title is required." });
      return;
    }

    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      res.status(400).json({ success: false, message: "Amount must be greater than 0." });
      return;
    }

    const cleanDate =
      expenseDate && /^\d{4}-\d{2}-\d{2}$/.test(String(expenseDate))
        ? String(expenseDate)
        : new Date().toISOString().slice(0, 10);

    const lock = await checkPeriodLocked(cleanDate);
    if (lock.locked) {
      res.status(423).json({
        success: false,
        message: `Accounting period ${lock.label} is closed and locked. Unlock it from Dividend & Closing to add expenses in this period.`,
      });
      return;
    }

    const cleanCategory = String(category || "General").trim() || "General";
    const cleanCurrency = (ALLOWED_CURRENCIES as readonly string[]).includes(currency)
      ? currency
      : "BDT";
    const cleanMethod = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
      ? paymentMethod
      : "cash";
    const cleanStatus = (ALLOWED_STATUSES as readonly string[]).includes(status)
      ? status
      : "paid";

    const [result]: any = await pool.query(
      `INSERT INTO expenses
        (title, category, amount, currency, expense_date, payment_method, vendor, reference_no, receipt_url, status, notes, created_by, created_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        String(title).trim(),
        cleanCategory,
        parsedAmount.toFixed(2),
        cleanCurrency,
        cleanDate,
        cleanMethod,
        vendor ? String(vendor).trim() : null,
        referenceNo ? String(referenceNo).trim() : null,
        receiptUrl ? String(receiptUrl).trim() : null,
        cleanStatus,
        notes ? String(notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const [createdRows]: any = await pool.query("SELECT * FROM expenses WHERE id = ?", [
      result.insertId,
    ]);

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Created Expense #${result.insertId}`,
        details: `${String(title).trim()} — ${cleanCurrency} ${parsedAmount.toFixed(2)} (${cleanCategory})`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: "Expense added successfully.",
      data: createdRows?.[0] ? normalizeExpenseRow(createdRows[0]) : { id: result.insertId },
    });
  } catch (error: any) {
    console.error("createExpense Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to create expense",
      error: error.message,
    });
  }
};

/**
 * PUT /api/expenses/:id
 */
export const updateExpense = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureExpensesTable();

    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid expense ID" });
      return;
    }

    const [existingRows]: any = await pool.query("SELECT * FROM expenses WHERE id = ?", [id]);
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Expense not found" });
      return;
    }
    const existing = existingRows[0];

    const {
      title,
      category,
      amount,
      currency,
      expenseDate,
      paymentMethod,
      vendor,
      referenceNo,
      receiptUrl,
      status,
      notes,
    } = req.body;

    const cleanTitle = title !== undefined ? String(title).trim() : existing.title;
    if (!cleanTitle) {
      res.status(400).json({ success: false, message: "Expense title is required." });
      return;
    }

    const parsedAmount = amount !== undefined ? Number(amount) : Number(existing.amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      res.status(400).json({ success: false, message: "Amount must be greater than 0." });
      return;
    }

    const cleanCategory =
      category !== undefined ? String(category).trim() || "General" : existing.category;
    const cleanCurrency =
      currency !== undefined && (ALLOWED_CURRENCIES as readonly string[]).includes(currency)
        ? currency
        : existing.currency;
    const cleanDate =
      expenseDate !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(expenseDate))
        ? String(expenseDate)
        : existing.expense_date;
    const cleanMethod =
      paymentMethod !== undefined &&
      (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
        ? paymentMethod
        : existing.payment_method;
    const cleanStatus =
      status !== undefined && (ALLOWED_STATUSES as readonly string[]).includes(status)
        ? status
        : existing.status;

    const cleanVendor =
      vendor !== undefined ? (String(vendor).trim() || null) : existing.vendor;
    const cleanRef =
      referenceNo !== undefined ? (String(referenceNo).trim() || null) : existing.reference_no;
    const cleanReceipt =
      receiptUrl !== undefined ? (String(receiptUrl).trim() || null) : existing.receipt_url;
    const cleanNotes =
      notes !== undefined ? (String(notes).trim() || null) : existing.notes;

    await pool.query(
      `UPDATE expenses SET
        title = ?,
        category = ?,
        amount = ?,
        currency = ?,
        expense_date = ?,
        payment_method = ?,
        vendor = ?,
        reference_no = ?,
        receipt_url = ?,
        status = ?,
        notes = ?,
        updated_at = NOW()
       WHERE id = ?`,
      [
        cleanTitle,
        cleanCategory,
        parsedAmount.toFixed(2),
        cleanCurrency,
        cleanDate,
        cleanMethod,
        cleanVendor,
        cleanRef,
        cleanReceipt,
        cleanStatus,
        cleanNotes,
        id,
      ]
    );

    const [updatedRows]: any = await pool.query("SELECT * FROM expenses WHERE id = ?", [id]);

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Updated Expense #${id}`,
        details: `${cleanTitle} — ${cleanCurrency} ${parsedAmount.toFixed(2)} (${cleanStatus.toUpperCase()})`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({
      success: true,
      message: "Expense updated successfully.",
      data: normalizeExpenseRow(updatedRows[0]),
    });
  } catch (error: any) {
    console.error("updateExpense Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update expense",
      error: error.message,
    });
  }
};

/**
 * PATCH /api/expenses/:id/status
 */
export const updateExpenseStatus = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureExpensesTable();

    const id = Number(req.params.id);
    const { status } = req.body;

    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid expense ID" });
      return;
    }

    if (!(ALLOWED_STATUSES as readonly string[]).includes(status)) {
      res.status(400).json({
        success: false,
        message: "Invalid status. Must be 'pending', 'approved', 'paid', or 'rejected'.",
      });
      return;
    }

    const [result]: any = await pool.query(
      "UPDATE expenses SET status = ?, updated_at = NOW() WHERE id = ?",
      [status, id]
    );

    if (result.affectedRows === 0) {
      res.status(404).json({ success: false, message: "Expense not found" });
      return;
    }

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Expense #${id} Status Changed`,
        details: `Updated status to: ${String(status).toUpperCase()}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({
      success: true,
      message: `Expense marked as ${status}.`,
    });
  } catch (error: any) {
    console.error("updateExpenseStatus Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update expense status",
      error: error.message,
    });
  }
};

/**
 * DELETE /api/expenses/:id
 */
export const deleteExpense = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureExpensesTable();

    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid expense ID" });
      return;
    }

    const [existingRows]: any = await pool.query(
      "SELECT title, amount, currency FROM expenses WHERE id = ?",
      [id]
    );

    const [result]: any = await pool.query("DELETE FROM expenses WHERE id = ?", [id]);
    if (result.affectedRows === 0) {
      res.status(404).json({ success: false, message: "Expense not found" });
      return;
    }

    try {
      const info = existingRows?.[0];
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Deleted Expense #${id}`,
        details: info
          ? `Removed ${info.title} (${info.currency} ${Number(info.amount).toFixed(2)})`
          : "Removed expense record",
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({
      success: true,
      message: "Expense deleted successfully.",
    });
  } catch (error: any) {
    console.error("deleteExpense Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete expense",
      error: error.message,
    });
  }
};
