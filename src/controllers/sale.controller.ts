import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { db, pool } from "../db/index.js";
import { activityLogs } from "../db/schema.js";
import { ensureProductsColumns } from "./product.controller.js";
import { checkPeriodLocked } from "./period-closing.controller.js";
import {
  ensureInventoryTable,
  deductFifoBatches,
  FifoDeductionChunk,
} from "./inventory.controller.js";

let tablesInitialized = false;

const ALLOWED_PAYMENT_METHODS = [
  "cash",
  "bank_transfer",
  "card",
  "mobile_banking",
  "check",
  "other",
] as const;

export const ensureSalesTables = async (): Promise<void> => {
  if (tablesInitialized) return;

  try {
    await ensureProductsColumns();

    await pool.query(`
      CREATE TABLE IF NOT EXISTS customers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        customer_code VARCHAR(50) NOT NULL UNIQUE,
        name VARCHAR(191) NOT NULL,
        phone VARCHAR(50) NOT NULL,
        email VARCHAR(191) NULL,
        company VARCHAR(191) NULL,
        address TEXT NULL,
        notes TEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_customer_phone (phone),
        INDEX idx_customer_name (name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Safe additive migration for Customer Initial / Opening Due
    try {
      const dbName = process.env.DB_NAME || "solvex_db";
      const [custCols]: any = await pool.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'customers'`,
        [dbName]
      );
      const custColNames = new Set((custCols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));
      if (!custColNames.has("opening_due")) {
        await pool.query("ALTER TABLE customers ADD COLUMN opening_due DECIMAL(12, 2) NOT NULL DEFAULT 0.00 AFTER notes");
      }
      if (!custColNames.has("opening_due_paid")) {
        await pool.query("ALTER TABLE customers ADD COLUMN opening_due_paid DECIMAL(12, 2) NOT NULL DEFAULT 0.00 AFTER opening_due");
      }
      if (!custColNames.has("opening_due_note")) {
        await pool.query("ALTER TABLE customers ADD COLUMN opening_due_note VARCHAR(255) NULL AFTER opening_due_paid");
      }
    } catch (migErr: any) {
      console.warn("Customer opening_due migration warning:", migErr?.message);
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS sales (
        id INT AUTO_INCREMENT PRIMARY KEY,
        invoice_no VARCHAR(50) NOT NULL UNIQUE,
        customer_id INT NULL,
        customer_code VARCHAR(50) NULL,
        customer_name VARCHAR(191) NOT NULL,
        customer_phone VARCHAR(50) NULL,
        customer_email VARCHAR(191) NULL,
        customer_company VARCHAR(191) NULL,
        customer_address TEXT NULL,
        sale_date VARCHAR(20) NOT NULL,
        gross_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        line_discount_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        sale_discount_type ENUM('amount', 'percent') NOT NULL DEFAULT 'amount',
        sale_discount_value DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        sale_discount_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        net_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        paid_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        due_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        total_cost DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        total_profit DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        payment_status ENUM('paid', 'partial', 'due') NOT NULL DEFAULT 'paid',
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_sale_date (sale_date),
        INDEX idx_payment_status (payment_status),
        INDEX idx_customer_id (customer_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS sale_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        sale_id INT NOT NULL,
        product_id INT NULL,
        product_title VARCHAR(191) NOT NULL,
        product_sku VARCHAR(100) NULL,
        product_category VARCHAR(100) NULL,
        purchase_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        unit_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        quantity INT NOT NULL DEFAULT 1,
        discount_type ENUM('amount', 'percent') NOT NULL DEFAULT 'amount',
        discount_value DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        discount_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        line_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        line_profit DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_sale_id (sale_id),
        CONSTRAINT fk_sale_items_sale_id FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS customer_advances (
        id INT AUTO_INCREMENT PRIMARY KEY,
        advance_no VARCHAR(50) NOT NULL UNIQUE,
        customer_id INT NOT NULL,
        entry_type ENUM('deposit', 'applied') NOT NULL DEFAULT 'deposit',
        amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        applied_sale_id INT NULL,
        applied_invoice_no VARCHAR(50) NULL,
        advance_date VARCHAR(20) NOT NULL,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        reference_no VARCHAR(100) NULL,
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_cadv_customer (customer_id),
        INDEX idx_cadv_sale (applied_sale_id),
        INDEX idx_cadv_date (advance_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    tablesInitialized = true;
  } catch (err) {
    console.error("ensureSalesTables Error:", err);
  }
};

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const generateNextCode = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  table: "customers" | "sales",
  column: "customer_code" | "invoice_no",
  prefix: string
): Promise<string> => {
  const year = new Date().getFullYear();
  const pattern = `${prefix}-${year}-%`;
  const [rows]: any = await executor.query(
    `SELECT \`${column}\` AS code FROM \`${table}\` WHERE \`${column}\` LIKE ? ORDER BY id DESC LIMIT 1`,
    [pattern]
  );

  let nextSeq = 1;
  if (rows && rows.length > 0 && rows[0].code) {
    const parts = String(rows[0].code).split("-");
    const lastNum = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(lastNum) && lastNum > 0) {
      nextSeq = lastNum + 1;
    }
  }

  let candidate = `${prefix}-${year}-${String(nextSeq).padStart(4, "0")}`;
  // Guarantee uniqueness in rare race conditions
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      `SELECT id FROM \`${table}\` WHERE \`${column}\` = ? LIMIT 1`,
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `${prefix}-${year}-${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const normalizeCustomerAdvance = (row: any) => ({
  id: Number(row.id),
  advanceNo: String(row.advance_no),
  customerId: Number(row.customer_id),
  entryType: (row.entry_type === "applied" ? "applied" : "deposit") as "deposit" | "applied",
  amount: Number(row.amount) || 0,
  appliedSaleId: row.applied_sale_id ? Number(row.applied_sale_id) : null,
  appliedInvoiceNo: row.applied_invoice_no || null,
  advanceDate: String(row.advance_date || ""),
  paymentMethod: row.payment_method || "cash",
  referenceNo: row.reference_no || null,
  notes: row.notes || null,
  recordedBy: row.recorded_by ? Number(row.recorded_by) : null,
  recordedByName: row.recorded_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const generateCustomerAdvanceNo = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<string> => {
  const year = new Date().getFullYear();
  const prefix = `CADV-${year}-`;
  const [rows]: any = await executor.query(
    `SELECT advance_no AS code FROM customer_advances WHERE advance_no LIKE ? ORDER BY id DESC LIMIT 1`,
    [`${prefix}%`]
  );
  let nextSeq = 1;
  if (rows?.[0]?.code) {
    const parts = String(rows[0].code).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(last) && last > 0) nextSeq = last + 1;
  }
  let candidate = `${prefix}${String(nextSeq).padStart(4, "0")}`;
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      "SELECT id FROM customer_advances WHERE advance_no = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `${prefix}${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const normalizeCustomer = (row: any) => {
  const salesDue = row.total_due !== undefined ? Number(row.total_due) || 0 : 0;
  const openingDue = round2(Math.max(0, Number(row.opening_due) || 0));
  const openingDuePaid = round2(Math.max(0, Number(row.opening_due_paid) || 0));
  const openingDueRemaining = round2(Math.max(0, openingDue - openingDuePaid));
  const totalDue = round2(salesDue + openingDueRemaining);
  const advDeposited = Number(row.advance_deposited) || 0;
  const advUsed = Number(row.advance_used) || 0;
  const advanceBalance = round2(Math.max(0, advDeposited - advUsed));
  return {
    id: Number(row.id),
    customerCode: row.customer_code,
    name: row.name,
    phone: row.phone,
    email: row.email || null,
    company: row.company || null,
    address: row.address || null,
    notes: row.notes || null,
    openingDue,
    openingDuePaid,
    openingDueRemaining,
    openingDueNote: row.opening_due_note || null,
    salesDue: round2(salesDue),
    totalOrders: row.total_orders !== undefined ? Number(row.total_orders) || 0 : undefined,
    totalSpent: row.total_spent !== undefined ? Number(row.total_spent) || 0 : undefined,
    totalPaid: row.total_paid !== undefined ? Number(row.total_paid) || 0 : undefined,
    totalDue: row.total_due !== undefined ? totalDue : openingDueRemaining,
    totalAdvanceDeposited: round2(advDeposited),
    totalAdvanceUsed: round2(advUsed),
    advanceBalance,
    netDue: round2(totalDue - advanceBalance),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const normalizeSaleItem = (row: any, batches: any[] = []) => ({
  id: Number(row.id),
  saleId: Number(row.sale_id),
  productId: row.product_id ? Number(row.product_id) : null,
  productTitle: row.product_title,
  productSku: row.product_sku || null,
  productCategory: row.product_category || null,
  purchasePrice: Number(row.purchase_price) || 0,
  unitPrice: Number(row.unit_price) || 0,
  quantity: Number(row.quantity) || 1,
  discountType: row.discount_type || "amount",
  discountValue: Number(row.discount_value) || 0,
  discountAmount: Number(row.discount_amount) || 0,
  lineTotal: Number(row.line_total) || 0,
  lineProfit: Number(row.line_profit) || 0,
  batches,
});

const normalizeSale = (row: any, items: any[] = []) => ({
  id: Number(row.id),
  invoiceNo: row.invoice_no,
  customerId: row.customer_id ? Number(row.customer_id) : null,
  customerCode: row.customer_code || null,
  customerName: row.customer_name,
  customerPhone: row.customer_phone || null,
  customerEmail: row.customer_email || null,
  customerCompany: row.customer_company || null,
  customerAddress: row.customer_address || null,
  saleDate: row.sale_date,
  grossTotal: Number(row.gross_total) || 0,
  lineDiscountTotal: Number(row.line_discount_total) || 0,
  saleDiscountType: row.sale_discount_type || "amount",
  saleDiscountValue: Number(row.sale_discount_value) || 0,
  saleDiscountAmount: Number(row.sale_discount_amount) || 0,
  netTotal: Number(row.net_total) || 0,
  paidAmount: Number(row.paid_amount) || 0,
  dueAmount: Number(row.due_amount) || 0,
  totalCost: Number(row.total_cost) || 0,
  totalProfit: Number(row.total_profit) || 0,
  paymentMethod: row.payment_method || "cash",
  paymentStatus: row.payment_status || "paid",
  notes: row.notes || null,
  createdBy: row.created_by ? Number(row.created_by) : null,
  createdByName: row.created_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  items,
});

// ==========================================
// CUSTOMERS CONTROLLERS
// ==========================================

export const getCustomers = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureSalesTables();
  await ensureInventoryTable();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    let whereSql = "";
    const params: any[] = [];

    if (search) {
      whereSql =
        "WHERE c.name LIKE ? OR c.phone LIKE ? OR c.customer_code LIKE ? OR c.company LIKE ? OR c.email LIKE ?";
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    const [rows]: any = await pool.query(
      `
      SELECT
        c.*,
        COUNT(s.id) AS total_orders,
        COALESCE(SUM(s.net_total), 0) AS total_spent,
        COALESCE(SUM(s.paid_amount), 0) AS total_paid,
        COALESCE(SUM(s.due_amount), 0) AS total_due,
        COALESCE((SELECT SUM(ca.amount) FROM customer_advances ca WHERE ca.customer_id = c.id AND ca.entry_type = 'deposit'), 0) AS advance_deposited,
        COALESCE((SELECT SUM(ca.amount) FROM customer_advances ca WHERE ca.customer_id = c.id AND ca.entry_type = 'applied'), 0) AS advance_used
      FROM customers c
      LEFT JOIN sales s ON s.customer_id = c.id
      ${whereSql}
      GROUP BY c.id
      ORDER BY c.id DESC
      `,
      params
    );

    res.json({
      success: true,
      data: (rows || []).map(normalizeCustomer),
    });
  } catch (error: any) {
    console.error("getCustomers Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load customers",
      error: error.message,
    });
  }
};

export const getCustomerById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureSalesTables();
  await ensureInventoryTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid customer ID" });
      return;
    }

    const [custRows]: any = await pool.query(
      `
      SELECT
        c.*,
        COUNT(s.id) AS total_orders,
        COALESCE(SUM(s.net_total), 0) AS total_spent,
        COALESCE(SUM(s.paid_amount), 0) AS total_paid,
        COALESCE(SUM(s.due_amount), 0) AS total_due,
        COALESCE((SELECT SUM(ca.amount) FROM customer_advances ca WHERE ca.customer_id = c.id AND ca.entry_type = 'deposit'), 0) AS advance_deposited,
        COALESCE((SELECT SUM(ca.amount) FROM customer_advances ca WHERE ca.customer_id = c.id AND ca.entry_type = 'applied'), 0) AS advance_used
      FROM customers c
      LEFT JOIN sales s ON s.customer_id = c.id
      WHERE c.id = ?
      GROUP BY c.id
      LIMIT 1
      `,
      [id]
    );

    if (!custRows || custRows.length === 0) {
      res.status(404).json({ success: false, message: "Customer not found" });
      return;
    }

    const [saleRows]: any = await pool.query(
      `SELECT * FROM sales WHERE customer_id = ? ORDER BY sale_date DESC, id DESC`,
      [id]
    );

    const saleIds = (saleRows || []).map((s: any) => Number(s.id));
    const itemsBySaleId: Record<number, any[]> = {};

    if (saleIds.length > 0) {
      await ensureInventoryTable();
      const [itemRows]: any = await pool.query(
        `SELECT * FROM sale_items WHERE sale_id IN (?) ORDER BY id ASC`,
        [saleIds]
      );
      const batchesByItemId: Record<number, any[]> = {};
      try {
        const [batchRows]: any = await pool.query(
          `SELECT * FROM sale_item_batches WHERE sale_id IN (?) ORDER BY id ASC`,
          [saleIds]
        );
        for (const b of batchRows || []) {
          const siid = Number(b.sale_item_id);
          if (!batchesByItemId[siid]) batchesByItemId[siid] = [];
          batchesByItemId[siid].push({
            id: Number(b.id),
            batchNo: String(b.batch_no),
            sourceType: String(b.batch_source_type || "purchase"),
            purchaseInvoiceNo: b.purchase_invoice_no || null,
            receivedDate: b.batch_received_date || null,
            quantity: Number(b.quantity) || 0,
            baseUnitCost: Number(b.base_unit_cost) || 0,
            extraCostPerUnit: Number(b.extra_cost_per_unit) || 0,
            unitCost: Number(b.unit_cost) || 0,
            unitSellingPrice: Number(b.unit_selling_price) || 0,
            lineCost: Number(b.line_cost) || 0,
            lineRevenue: Number(b.line_revenue) || 0,
            lineProfit: Number(b.line_profit) || 0,
          });
        }
      } catch {}
      for (const item of itemRows || []) {
        const sid = Number(item.sale_id);
        if (!itemsBySaleId[sid]) itemsBySaleId[sid] = [];
        itemsBySaleId[sid].push(normalizeSaleItem(item, batchesByItemId[Number(item.id)] || []));
      }
    }

    const [advanceRows]: any = await pool.query(
      `SELECT * FROM customer_advances WHERE customer_id = ? ORDER BY advance_date DESC, id DESC`,
      [id]
    );

    res.json({
      success: true,
      data: {
        customer: normalizeCustomer(custRows[0]),
        sales: (saleRows || []).map((row: any) =>
          normalizeSale(row, itemsBySaleId[Number(row.id)] || [])
        ),
        advances: (advanceRows || []).map(normalizeCustomerAdvance),
      },
    });
  } catch (error: any) {
    console.error("getCustomerById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load customer details",
      error: error.message,
    });
  }
};

/**
 * POST /api/customers/:id/settle-due
 * Settles a customer's due across all open invoices (oldest first / FIFO).
 */
export const settleCustomerDue = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureSalesTables();
  await ensureInventoryTable();

  const id = Number(req.params.id);
  const rawAmount = req.body.amount;
  const paymentMethod = req.body.paymentMethod;

  if (!Number.isFinite(id)) {
    res.status(400).json({ success: false, message: "Invalid customer ID" });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [custRows]: any = await connection.query(
      "SELECT * FROM customers WHERE id = ? LIMIT 1",
      [id]
    );
    if (!custRows || custRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Customer not found" });
      return;
    }

    const [openSales]: any = await connection.query(
      `SELECT * FROM sales
       WHERE customer_id = ? AND due_amount > 0
       ORDER BY sale_date ASC, id ASC
       FOR UPDATE`,
      [id]
    );

    const cust = custRows[0];
    const openingDueVal = round2(Math.max(0, Number(cust.opening_due) || 0));
    const openingDuePaidVal = round2(Math.max(0, Number(cust.opening_due_paid) || 0));
    const openingDueRem = round2(Math.max(0, openingDueVal - openingDuePaidVal));

    const totalInvoiceDue = round2(
      (openSales || []).reduce((sum: number, s: any) => sum + (Number(s.due_amount) || 0), 0)
    );
    const totalOpenDue = round2(openingDueRem + totalInvoiceDue);

    if (totalOpenDue <= 0) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "This customer has no pending due.",
      });
      return;
    }

    const requestedAmount =
      rawAmount === undefined || rawAmount === null || rawAmount === ""
        ? totalOpenDue
        : round2(Number(rawAmount) || 0);

    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Payment amount must be greater than 0.",
      });
      return;
    }

    let remaining = round2(Math.min(totalOpenDue, requestedAmount));
    const totalSettled = remaining;
    const allocations: Array<{
      saleId: number;
      invoiceNo: string;
      applied: number;
      newDue: number;
      newStatus: "paid" | "partial" | "due";
    }> = [];

    // 1st priority: settle Initial / Opening Due (oldest debt!)
    if (openingDueRem > 0 && remaining > 0) {
      const applyOpening = round2(Math.min(openingDueRem, remaining));
      const newOpeningPaid = round2(openingDuePaidVal + applyOpening);
      const newOpeningRem = round2(Math.max(0, openingDueVal - newOpeningPaid));
      await connection.query(
        "UPDATE customers SET opening_due_paid = ?, updated_at = NOW() WHERE id = ?",
        [newOpeningPaid.toFixed(2), id]
      );
      allocations.push({
        saleId: 0,
        invoiceNo: "OPENING-DUE",
        applied: applyOpening,
        newDue: newOpeningRem,
        newStatus: newOpeningRem <= 0 ? "paid" : "partial",
      });
      remaining = round2(Math.max(0, remaining - applyOpening));
    }

    for (const sale of openSales || []) {
      if (remaining <= 0) break;
      const saleDue = round2(Number(sale.due_amount) || 0);
      if (saleDue <= 0) continue;

      const netTotal = round2(Number(sale.net_total) || 0);
      const currentPaid = round2(Number(sale.paid_amount) || 0);
      const apply = round2(Math.min(saleDue, remaining));
      const newPaid = round2(Math.min(netTotal, currentPaid + apply));
      const newDue = round2(Math.max(0, netTotal - newPaid));
      const newStatus: "paid" | "partial" | "due" =
        newDue <= 0 ? "paid" : newPaid > 0 ? "partial" : "due";

      const cleanMethod = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
        ? paymentMethod
        : sale.payment_method;

      await connection.query(
        "UPDATE sales SET paid_amount = ?, due_amount = ?, payment_status = ?, payment_method = ?, updated_at = NOW() WHERE id = ?",
        [newPaid.toFixed(2), newDue.toFixed(2), newStatus, cleanMethod, Number(sale.id)]
      );

      allocations.push({
        saleId: Number(sale.id),
        invoiceNo: sale.invoice_no,
        applied: apply,
        newDue,
        newStatus,
      });

      remaining = round2(Math.max(0, remaining - apply));
    }

    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Settled Customer Due (${custRows[0].customer_code})`,
        details: `${custRows[0].name} — Paid ৳${totalSettled.toFixed(2)} across ${allocations.length} invoice(s): ${allocations.map((a) => `${a.invoiceNo} (৳${a.applied.toFixed(2)})`).join(", ")}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({
      success: true,
      message: `Settled ৳${totalSettled.toFixed(2)} across ${allocations.length} invoice(s).`,
      data: {
        totalSettled,
        remainingCustomerDue: round2(Math.max(0, totalOpenDue - totalSettled)),
        allocations,
      },
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("settleCustomerDue Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to settle customer due",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const createCustomer = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureSalesTables();
  await ensureInventoryTable();

    const { name, phone, email, company, address, notes, openingDue, openingDueNote } = req.body;
    if (!name || !String(name).trim()) {
      res.status(400).json({ success: false, message: "Customer name is required." });
      return;
    }
    if (!phone || !String(phone).trim()) {
      res.status(400).json({ success: false, message: "Customer phone number is required." });
      return;
    }

    const cleanOpeningDue = round2(Math.max(0, Number(openingDue) || 0));
    const code = await generateNextCode(pool, "customers", "customer_code", "CUST");
    const [result]: any = await pool.query(
      `INSERT INTO customers (customer_code, name, phone, email, company, address, notes, opening_due, opening_due_paid, opening_due_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [
        code,
        String(name).trim(),
        String(phone).trim(),
        email ? String(email).trim() : null,
        company ? String(company).trim() : null,
        address ? String(address).trim() : null,
        notes ? String(notes).trim() : null,
        cleanOpeningDue.toFixed(2),
        openingDueNote ? String(openingDueNote).trim() : null,
      ]
    );

    const [created]: any = await pool.query("SELECT * FROM customers WHERE id = ?", [
      result.insertId,
    ]);

    res.status(201).json({
      success: true,
      message: "Customer created successfully.",
      data: normalizeCustomer(created[0]),
    });
  } catch (error: any) {
    console.error("createCustomer Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to create customer",
      error: error.message,
    });
  }
};

export const updateCustomer = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureSalesTables();
  await ensureInventoryTable();

    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid customer ID" });
      return;
    }

    const { name, phone, email, company, address, notes, openingDue, openingDueNote } = req.body;
    if (!name || !String(name).trim() || !phone || !String(phone).trim()) {
      res.status(400).json({
        success: false,
        message: "Customer name and phone number are required.",
      });
      return;
    }

    const [existingRows]: any = await pool.query(
      "SELECT opening_due, opening_due_paid, opening_due_note FROM customers WHERE id = ? LIMIT 1",
      [id]
    );
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Customer not found" });
      return;
    }
    const existing = existingRows[0];
    const nextOpeningDue =
      openingDue !== undefined && openingDue !== null && openingDue !== ""
        ? round2(Math.max(0, Number(openingDue) || 0))
        : round2(Math.max(0, Number(existing.opening_due) || 0));
    const currentOpeningPaid = round2(Math.max(0, Number(existing.opening_due_paid) || 0));
    const nextOpeningPaid = round2(Math.min(nextOpeningDue, currentOpeningPaid));
    const nextOpeningNote =
      openingDueNote !== undefined
        ? openingDueNote
          ? String(openingDueNote).trim()
          : null
        : existing.opening_due_note;

    const [result]: any = await pool.query(
      `UPDATE customers
       SET name = ?, phone = ?, email = ?, company = ?, address = ?, notes = ?,
           opening_due = ?, opening_due_paid = ?, opening_due_note = ?, updated_at = NOW()
       WHERE id = ?`,
      [
        String(name).trim(),
        String(phone).trim(),
        email ? String(email).trim() : null,
        company ? String(company).trim() : null,
        address ? String(address).trim() : null,
        notes ? String(notes).trim() : null,
        nextOpeningDue.toFixed(2),
        nextOpeningPaid.toFixed(2),
        nextOpeningNote,
        id,
      ]
    );

    if (result.affectedRows === 0) {
      res.status(404).json({ success: false, message: "Customer not found" });
      return;
    }

    const [updated]: any = await pool.query("SELECT * FROM customers WHERE id = ?", [id]);
    res.json({
      success: true,
      message: "Customer updated successfully.",
      data: normalizeCustomer(updated[0]),
    });
  } catch (error: any) {
    console.error("updateCustomer Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update customer",
      error: error.message,
    });
  }
};

export const deleteCustomer = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureSalesTables();
  await ensureInventoryTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid customer ID" });
      return;
    }

    const [salesCount]: any = await pool.query(
      "SELECT COUNT(*) AS cnt FROM sales WHERE customer_id = ?",
      [id]
    );
    if (Number(salesCount?.[0]?.cnt || 0) > 0) {
      res.status(400).json({
        success: false,
        message: "Cannot delete customer with existing sales history.",
      });
      return;
    }

    await pool.query("DELETE FROM customers WHERE id = ?", [id]);
    res.json({ success: true, message: "Customer deleted successfully." });
  } catch (error: any) {
    console.error("deleteCustomer Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete customer",
      error: error.message,
    });
  }
};

// ==========================================
// SALES POS & HISTORY CONTROLLERS
// ==========================================

export const getSales = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureSalesTables();
  await ensureInventoryTable();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const paymentMethod =
      typeof req.query.paymentMethod === "string" ? req.query.paymentMethod.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";
    const customerId = req.query.customerId ? Number(req.query.customerId) : null;

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(invoice_no LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ? OR customer_code LIKE ? OR customer_company LIKE ? OR notes LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like, like);
    }

    if (status && ["paid", "partial", "due"].includes(status)) {
      whereClauses.push("payment_status = ?");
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

    if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      whereClauses.push("sale_date >= ?");
      params.push(startDate);
    }

    if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      whereClauses.push("sale_date <= ?");
      params.push(endDate);
    }

    if (customerId && Number.isFinite(customerId)) {
      whereClauses.push("customer_id = ?");
      params.push(customerId);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [saleRows]: any = await pool.query(
      `SELECT * FROM sales ${whereSql} ORDER BY id DESC`,
      params
    );

    const saleIds = (saleRows || []).map((s: any) => Number(s.id));
    const itemsBySaleId: Record<number, any[]> = {};

    if (saleIds.length > 0) {
      await ensureInventoryTable();
      const [itemRows]: any = await pool.query(
        `SELECT * FROM sale_items WHERE sale_id IN (?) ORDER BY id ASC`,
        [saleIds]
      );
      const batchesByItemId: Record<number, any[]> = {};
      try {
        const [batchRows]: any = await pool.query(
          `SELECT * FROM sale_item_batches WHERE sale_id IN (?) ORDER BY id ASC`,
          [saleIds]
        );
        for (const b of batchRows || []) {
          const siid = Number(b.sale_item_id);
          if (!batchesByItemId[siid]) batchesByItemId[siid] = [];
          batchesByItemId[siid].push({
            id: Number(b.id),
            batchNo: String(b.batch_no),
            sourceType: String(b.batch_source_type || "purchase"),
            purchaseInvoiceNo: b.purchase_invoice_no || null,
            receivedDate: b.batch_received_date || null,
            quantity: Number(b.quantity) || 0,
            baseUnitCost: Number(b.base_unit_cost) || 0,
            extraCostPerUnit: Number(b.extra_cost_per_unit) || 0,
            unitCost: Number(b.unit_cost) || 0,
            unitSellingPrice: Number(b.unit_selling_price) || 0,
            lineCost: Number(b.line_cost) || 0,
            lineRevenue: Number(b.line_revenue) || 0,
            lineProfit: Number(b.line_profit) || 0,
          });
        }
      } catch {}
      for (const item of itemRows || []) {
        const sid = Number(item.sale_id);
        if (!itemsBySaleId[sid]) itemsBySaleId[sid] = [];
        itemsBySaleId[sid].push(normalizeSaleItem(item, batchesByItemId[Number(item.id)] || []));
      }
    }

    const now = new Date();
    const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

    const [statsRows]: any = await pool.query(
      `
      SELECT
        COUNT(*) AS totalSales,
        COALESCE(SUM(net_total), 0) AS totalRevenue,
        COALESCE(SUM(paid_amount), 0) AS totalCollected,
        COALESCE(SUM(due_amount), 0) AS totalDue,
        COALESCE(SUM(total_profit), 0) AS totalProfit,
        COALESCE(SUM(CASE WHEN sale_date LIKE ? THEN net_total ELSE 0 END), 0) AS thisMonthRevenue,
        SUM(CASE WHEN payment_status = 'paid' THEN 1 ELSE 0 END) AS paidCount,
        SUM(CASE WHEN payment_status = 'partial' THEN 1 ELSE 0 END) AS partialCount,
        SUM(CASE WHEN payment_status = 'due' THEN 1 ELSE 0 END) AS dueCount
      FROM sales
      `,
      [`${monthPrefix}%`]
    );

    const statsRow = statsRows?.[0] || {};

    res.json({
      success: true,
      data: (saleRows || []).map((row: any) =>
        normalizeSale(row, itemsBySaleId[Number(row.id)] || [])
      ),
      stats: {
        totalSales: Number(statsRow.totalSales) || 0,
        totalRevenue: Number(statsRow.totalRevenue) || 0,
        totalCollected: Number(statsRow.totalCollected) || 0,
        totalDue: Number(statsRow.totalDue) || 0,
        totalProfit: Number(statsRow.totalProfit) || 0,
        thisMonthRevenue: Number(statsRow.thisMonthRevenue) || 0,
        paidCount: Number(statsRow.paidCount) || 0,
        partialCount: Number(statsRow.partialCount) || 0,
        dueCount: Number(statsRow.dueCount) || 0,
      },
    });
  } catch (error: any) {
    console.error("getSales Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load sales history",
      error: error.message,
    });
  }
};

export const getSaleById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureSalesTables();
  await ensureInventoryTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid sale ID" });
      return;
    }

    const [saleRows]: any = await pool.query("SELECT * FROM sales WHERE id = ?", [id]);
    if (!saleRows || saleRows.length === 0) {
      res.status(404).json({ success: false, message: "Invoice not found" });
      return;
    }

    await ensureInventoryTable();
    const [itemRows]: any = await pool.query(
      "SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id ASC",
      [id]
    );
    const batchesByItemId: Record<number, any[]> = {};
    try {
      const [batchRows]: any = await pool.query(
        "SELECT * FROM sale_item_batches WHERE sale_id = ? ORDER BY id ASC",
        [id]
      );
      for (const b of batchRows || []) {
        const siid = Number(b.sale_item_id);
        if (!batchesByItemId[siid]) batchesByItemId[siid] = [];
        batchesByItemId[siid].push({
          id: Number(b.id),
          batchNo: String(b.batch_no),
          sourceType: String(b.batch_source_type || "purchase"),
          purchaseInvoiceNo: b.purchase_invoice_no || null,
          receivedDate: b.batch_received_date || null,
          quantity: Number(b.quantity) || 0,
          baseUnitCost: Number(b.base_unit_cost) || 0,
          extraCostPerUnit: Number(b.extra_cost_per_unit) || 0,
          unitCost: Number(b.unit_cost) || 0,
          unitSellingPrice: Number(b.unit_selling_price) || 0,
          lineCost: Number(b.line_cost) || 0,
          lineRevenue: Number(b.line_revenue) || 0,
          lineProfit: Number(b.line_profit) || 0,
        });
      }
    } catch {}

    res.json({
      success: true,
      data: normalizeSale(
        saleRows[0],
        (itemRows || []).map((it: any) =>
          normalizeSaleItem(it, batchesByItemId[Number(it.id)] || [])
        )
      ),
    });
  } catch (error: any) {
    console.error("getSaleById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load invoice",
      error: error.message,
    });
  }
};

export const createSale = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureSalesTables();
  await ensureInventoryTable();

  const {
    customerId,
    newCustomer,
    saleDate,
    items,
    saleDiscountType,
    saleDiscountValue,
    paidAmount,
    useAdvance,
    advanceAmount,
    paymentMethod,
    notes,
  } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    res.status(400).json({
      success: false,
      message: "Add at least one product to complete the sale.",
    });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 1. Resolve or create customer
    let resolvedCustomer: {
      id: number;
      code: string;
      name: string;
      phone: string;
      email: string | null;
      company: string | null;
      address: string | null;
    };

    if (customerId) {
      const [custRows]: any = await connection.query(
        "SELECT * FROM customers WHERE id = ? LIMIT 1",
        [Number(customerId)]
      );
      if (!custRows || custRows.length === 0) {
        await connection.rollback();
        res.status(404).json({ success: false, message: "Selected customer not found." });
        return;
      }
      const c = custRows[0];
      resolvedCustomer = {
        id: Number(c.id),
        code: c.customer_code,
        name: c.name,
        phone: c.phone,
        email: c.email || null,
        company: c.company || null,
        address: c.address || null,
      };
    } else if (newCustomer && String(newCustomer.name || "").trim()) {
      const name = String(newCustomer.name).trim();
      const phone = String(newCustomer.phone || "").trim();
      if (!phone) {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: "Customer phone number is required to save customer details.",
        });
        return;
      }

      const email = newCustomer.email ? String(newCustomer.email).trim() : null;
      const company = newCustomer.company ? String(newCustomer.company).trim() : null;
      const address = newCustomer.address ? String(newCustomer.address).trim() : null;

      const customerCode = await generateNextCode(
        connection,
        "customers",
        "customer_code",
        "CUST"
      );

      const [custRes]: any = await connection.query(
        `INSERT INTO customers (customer_code, name, phone, email, company, address)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [customerCode, name, phone, email, company, address]
      );

      resolvedCustomer = {
        id: Number(custRes.insertId),
        code: customerCode,
        name,
        phone,
        email,
        company,
        address,
      };
    } else {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Please select an existing customer or enter new customer details.",
      });
      return;
    }

    // 2. Validate products, compute totals server-side, and decrement stock
    let grossTotal = 0;
    let lineDiscountTotal = 0;
    let totalCost = 0;
    const computedItems: Array<{
      productId: number | null;
      productTitle: string;
      productSku: string | null;
      productCategory: string | null;
      purchasePrice: number;
      unitPrice: number;
      quantity: number;
      discountType: "amount" | "percent";
      discountValue: number;
      discountAmount: number;
      lineTotal: number;
      lineProfit: number;
      fifoChunks: FifoDeductionChunk[];
    }> = [];

    for (const rawItem of items) {
      const qty = Math.floor(Number(rawItem.quantity));
      if (!Number.isFinite(qty) || qty <= 0) {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: "Each item must have a valid quantity of at least 1.",
        });
        return;
      }

      let productId: number | null = rawItem.productId ? Number(rawItem.productId) : null;
      let productTitle = String(rawItem.title || "").trim();
      let productSku: string | null = rawItem.sku ? String(rawItem.sku).trim() : null;
      let productCategory: string | null = rawItem.category
        ? String(rawItem.category).trim()
        : null;
      let purchasePrice = 0;
      let fifoCostTotal: number | null = null;
      let fifoChunks: FifoDeductionChunk[] = [];
      let unitPrice = round2(Math.max(0, Number(rawItem.unitPrice) || 0));

      if (productId) {
        const [prodRows]: any = await connection.query(
          "SELECT id, title, sku, category, price, purchase_price, selling_price, stock, is_upcoming FROM inventory_items WHERE id = ? FOR UPDATE",
          [productId]
        );
        if (!prodRows || prodRows.length === 0) {
          await connection.rollback();
          res.status(404).json({
            success: false,
            message: `Product #${productId} no longer exists.`,
          });
          return;
        }
        const prod = prodRows[0];
        const availableStock = Number(prod.stock) || 0;
        if (!prod.is_upcoming && availableStock < qty) {
          await connection.rollback();
          res.status(400).json({
            success: false,
            message: `Insufficient stock for "${prod.title}". Available: ${availableStock}, requested: ${qty}.`,
          });
          return;
        }

        productTitle = prod.title;
        productSku = prod.sku || null;
        productCategory = prod.category || null;
        const fallbackBuyPrice = round2(Number(prod.purchase_price) || 0);
        // Latest selling price applies to ALL active batches by default (cashier can still override)
        if (rawItem.unitPrice === undefined || rawItem.unitPrice === null || rawItem.unitPrice === "") {
          unitPrice = round2(
            Number(prod.selling_price) > 0 ? Number(prod.selling_price) : Number(prod.price) || 0
          );
        }

        if (!prod.is_upcoming) {
          const fifo = await deductFifoBatches(
            connection,
            productId,
            qty,
            fallbackBuyPrice
          );
          fifoCostTotal = fifo.totalCost;
          purchasePrice = fifo.weightedUnitCost;
          fifoChunks = fifo.chunks;

          await connection.query(
            "UPDATE inventory_items SET stock = GREATEST(stock - ?, 0) WHERE id = ?",
            [qty, productId]
          );
        } else {
          purchasePrice = fallbackBuyPrice;
        }
      } else if (!productTitle) {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: "Each line item must reference a product or have a title.",
        });
        return;
      }

      const lineGross = round2(unitPrice * qty);
      const discType: "amount" | "percent" =
        rawItem.discountType === "percent" ? "percent" : "amount";
      const discVal = Math.max(0, Number(rawItem.discountValue) || 0);
      const discAmount =
        discType === "percent"
          ? round2(Math.min(lineGross, (lineGross * Math.min(100, discVal)) / 100))
          : round2(Math.min(lineGross, discVal));
      const lineTotal = round2(Math.max(0, lineGross - discAmount));
      const lineCost = fifoCostTotal !== null ? round2(fifoCostTotal) : round2(purchasePrice * qty);
      const lineProfit = round2(lineTotal - lineCost);

      grossTotal = round2(grossTotal + lineGross);
      lineDiscountTotal = round2(lineDiscountTotal + discAmount);
      totalCost = round2(totalCost + lineCost);

      computedItems.push({
        productId,
        productTitle,
        productSku,
        productCategory,
        purchasePrice,
        unitPrice,
        quantity: qty,
        discountType: discType,
        discountValue: round2(discVal),
        discountAmount: discAmount,
        lineTotal,
        lineProfit,
        fifoChunks,
      });
    }

    const afterLineDiscounts = round2(Math.max(0, grossTotal - lineDiscountTotal));
    const overallDiscType: "amount" | "percent" =
      saleDiscountType === "percent" ? "percent" : "amount";
    const overallDiscVal = Math.max(0, Number(saleDiscountValue) || 0);
    const saleDiscountAmount =
      overallDiscType === "percent"
        ? round2(
            Math.min(
              afterLineDiscounts,
              (afterLineDiscounts * Math.min(100, overallDiscVal)) / 100
            )
          )
        : round2(Math.min(afterLineDiscounts, overallDiscVal));

    const netTotal = round2(Math.max(0, afterLineDiscounts - saleDiscountAmount));
    const totalProfit = round2(netTotal - totalCost);

    // Auto-apply Customer Advance if requested & available
    let appliedAdvanceAmount = 0;
    if (useAdvance && resolvedCustomer.id) {
      const [advRows]: any = await connection.query(
        `SELECT
          COALESCE(SUM(CASE WHEN entry_type = 'deposit' THEN amount ELSE 0 END), 0) AS deposited,
          COALESCE(SUM(CASE WHEN entry_type = 'applied' THEN amount ELSE 0 END), 0) AS used
         FROM customer_advances WHERE customer_id = ? FOR UPDATE`,
        [resolvedCustomer.id]
      );
      const availAdv = round2(
        Math.max(0, (Number(advRows?.[0]?.deposited) || 0) - (Number(advRows?.[0]?.used) || 0))
      );
      const reqAdv =
        advanceAmount !== undefined && advanceAmount !== null && advanceAmount !== ""
          ? Math.max(0, Number(advanceAmount) || 0)
          : availAdv;
      appliedAdvanceAmount = round2(Math.min(netTotal, availAdv, reqAdv));
    }

    const remainingAfterAdvance = round2(Math.max(0, netTotal - appliedAdvanceAmount));
    const rawPaid =
      paidAmount === undefined || paidAmount === null || paidAmount === ""
        ? remainingAfterAdvance
        : Math.max(0, Number(paidAmount) || 0);
    const cashPaidNow = round2(Math.min(remainingAfterAdvance, rawPaid));
    const finalPaid = round2(Math.min(netTotal, cashPaidNow + appliedAdvanceAmount));
    const dueAmount = round2(Math.max(0, netTotal - finalPaid));

    const paymentStatus: "paid" | "partial" | "due" =
      dueAmount <= 0 ? "paid" : finalPaid > 0 ? "partial" : "due";

    const cleanMethod = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
      ? paymentMethod
      : "cash";

    const cleanDate =
      saleDate && /^\d{4}-\d{2}-\d{2}$/.test(String(saleDate))
        ? String(saleDate)
        : new Date().toISOString().slice(0, 10);

    const lock = await checkPeriodLocked(cleanDate);
    if (lock.locked) {
      await connection.rollback();
      res.status(423).json({
        success: false,
        message: `Accounting period ${lock.label} is closed and locked. Unlock it from Dividend & Closing before recording sales in this period.`,
      });
      return;
    }

    const invoiceNo = await generateNextCode(connection, "sales", "invoice_no", "INV");

    const [saleResult]: any = await connection.query(
      `INSERT INTO sales
        (invoice_no, customer_id, customer_code, customer_name, customer_phone, customer_email, customer_company, customer_address,
         sale_date, gross_total, line_discount_total, sale_discount_type, sale_discount_value, sale_discount_amount,
         net_total, paid_amount, due_amount, total_cost, total_profit, payment_method, payment_status, notes, created_by, created_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invoiceNo,
        resolvedCustomer.id,
        resolvedCustomer.code,
        resolvedCustomer.name,
        resolvedCustomer.phone,
        resolvedCustomer.email,
        resolvedCustomer.company,
        resolvedCustomer.address,
        cleanDate,
        grossTotal.toFixed(2),
        lineDiscountTotal.toFixed(2),
        overallDiscType,
        overallDiscVal.toFixed(2),
        saleDiscountAmount.toFixed(2),
        netTotal.toFixed(2),
        finalPaid.toFixed(2),
        dueAmount.toFixed(2),
        totalCost.toFixed(2),
        totalProfit.toFixed(2),
        cleanMethod,
        paymentStatus,
        notes ? String(notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const saleId = Number(saleResult.insertId);

    if (appliedAdvanceAmount > 0) {
      const advNo = await generateCustomerAdvanceNo(connection);
      await connection.query(
        `INSERT INTO customer_advances
          (advance_no, customer_id, entry_type, amount, applied_sale_id, applied_invoice_no, advance_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
         VALUES (?, ?, 'applied', ?, ?, ?, ?, 'advance', ?, ?, ?, ?)`,
        [
          advNo,
          resolvedCustomer.id,
          appliedAdvanceAmount.toFixed(2),
          saleId,
          invoiceNo,
          cleanDate,
          invoiceNo,
          `Auto-applied advance to Sale Invoice #${invoiceNo}`,
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );
    }

    for (const item of computedItems) {
      const [siRes]: any = await connection.query(
        `INSERT INTO sale_items
          (sale_id, product_id, product_title, product_sku, product_category, purchase_price, unit_price, quantity,
           discount_type, discount_value, discount_amount, line_total, line_profit)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          saleId,
          item.productId,
          item.productTitle,
          item.productSku,
          item.productCategory,
          item.purchasePrice.toFixed(2),
          item.unitPrice.toFixed(2),
          item.quantity,
          item.discountType,
          item.discountValue.toFixed(2),
          item.discountAmount.toFixed(2),
          item.lineTotal.toFixed(2),
          item.lineProfit.toFixed(2),
        ]
      );
      const saleItemId = Number(siRes.insertId);

      // Persist complete A-to-Z FIFO batch audit log for Profit & Loss breakdown
      if (item.fifoChunks.length > 0 && item.quantity > 0) {
        const netUnitSell = round2(item.lineTotal / item.quantity);
        let assignedRev = 0;
        for (let idx = 0; idx < item.fifoChunks.length; idx++) {
          const ch = item.fifoChunks[idx];
          const isLast = idx === item.fifoChunks.length - 1;
          const chunkRev = isLast
            ? round2(item.lineTotal - assignedRev)
            : round2(netUnitSell * ch.quantity);
          assignedRev = round2(assignedRev + chunkRev);
          const chunkProfit = round2(chunkRev - ch.lineCost);

          await connection.query(
            `INSERT INTO sale_item_batches (
              sale_id, sale_item_id, inventory_item_id, batch_id, batch_no,
              batch_source_type, purchase_invoice_no, batch_received_date,
              quantity, base_unit_cost, extra_cost_per_unit, unit_cost,
              unit_selling_price, line_cost, line_revenue, line_profit
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              saleId,
              saleItemId,
              item.productId,
              ch.batchId,
              ch.batchNo,
              ch.sourceType,
              ch.purchaseInvoiceNo,
              ch.receivedDate,
              ch.quantity,
              ch.baseUnitCost.toFixed(2),
              ch.extraCostPerUnit.toFixed(2),
              ch.unitCost.toFixed(2),
              netUnitSell.toFixed(2),
              ch.lineCost.toFixed(2),
              chunkRev.toFixed(2),
              chunkProfit.toFixed(2),
            ]
          );
        }
      }
    }

    await connection.commit();

    const [createdSaleRows]: any = await pool.query("SELECT * FROM sales WHERE id = ?", [
      saleId,
    ]);
    const [createdItemRows]: any = await pool.query(
      "SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id ASC",
      [saleId]
    );
    const [createdBatchRows]: any = await pool.query(
      "SELECT * FROM sale_item_batches WHERE sale_id = ? ORDER BY id ASC",
      [saleId]
    );
    const createdBatchesByItem: Record<number, any[]> = {};
    for (const b of createdBatchRows || []) {
      const siid = Number(b.sale_item_id);
      if (!createdBatchesByItem[siid]) createdBatchesByItem[siid] = [];
      createdBatchesByItem[siid].push({
        id: Number(b.id),
        batchNo: String(b.batch_no),
        sourceType: String(b.batch_source_type || "purchase"),
        purchaseInvoiceNo: b.purchase_invoice_no || null,
        receivedDate: b.batch_received_date || null,
        quantity: Number(b.quantity) || 0,
        baseUnitCost: Number(b.base_unit_cost) || 0,
        extraCostPerUnit: Number(b.extra_cost_per_unit) || 0,
        unitCost: Number(b.unit_cost) || 0,
        unitSellingPrice: Number(b.unit_selling_price) || 0,
        lineCost: Number(b.line_cost) || 0,
        lineRevenue: Number(b.line_revenue) || 0,
        lineProfit: Number(b.line_profit) || 0,
      });
    }

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Completed Sale ${invoiceNo}`,
        details: `Customer: ${resolvedCustomer.name} (${resolvedCustomer.phone}) — Net: ৳${netTotal.toFixed(2)}, Paid: ৳${finalPaid.toFixed(2)}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: `Sale ${invoiceNo} completed successfully.`,
      data: normalizeSale(
        createdSaleRows[0],
        (createdItemRows || []).map((it: any) =>
          normalizeSaleItem(it, createdBatchesByItem[Number(it.id)] || [])
        )
      ),
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("createSale Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to complete sale",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const collectSaleDue = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureSalesTables();
  await ensureInventoryTable();

  const id = Number(req.params.id);
  const amount = round2(Number(req.body.amount) || 0);
  const paymentMethod = req.body.paymentMethod;

  if (!Number.isFinite(id) || amount <= 0) {
    res.status(400).json({
      success: false,
      message: "Valid sale ID and payment amount (> 0) are required.",
    });
    return;
  }

  try {
    const [rows]: any = await pool.query("SELECT * FROM sales WHERE id = ?", [id]);
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Invoice not found." });
      return;
    }

    const sale = rows[0];
    const netTotal = Number(sale.net_total) || 0;
    const currentPaid = Number(sale.paid_amount) || 0;
    const currentDue = Number(sale.due_amount) || 0;

    if (currentDue <= 0) {
      res.status(400).json({ success: false, message: "This invoice is already fully paid." });
      return;
    }

    const collected = round2(Math.min(currentDue, amount));
    const newPaid = round2(Math.min(netTotal, currentPaid + collected));
    const newDue = round2(Math.max(0, netTotal - newPaid));
    const newStatus: "paid" | "partial" | "due" =
      newDue <= 0 ? "paid" : newPaid > 0 ? "partial" : "due";

    const cleanMethod = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
      ? paymentMethod
      : sale.payment_method;

    await pool.query(
      "UPDATE sales SET paid_amount = ?, due_amount = ?, payment_status = ?, payment_method = ?, updated_at = NOW() WHERE id = ?",
      [newPaid.toFixed(2), newDue.toFixed(2), newStatus, cleanMethod, id]
    );

    const [updatedRows]: any = await pool.query("SELECT * FROM sales WHERE id = ?", [id]);
    const [itemRows]: any = await pool.query(
      "SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id ASC",
      [id]
    );

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Collected Due on ${sale.invoice_no}`,
        details: `Received ৳${collected.toFixed(2)} — Remaining Due: ৳${newDue.toFixed(2)}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({
      success: true,
      message: `Collected ৳${collected.toFixed(2)} on ${sale.invoice_no}.`,
      data: normalizeSale(updatedRows[0], (itemRows || []).map(normalizeSaleItem)),
    });
  } catch (error: any) {
    console.error("collectSaleDue Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to collect payment",
      error: error.message,
    });
  }
};

export const deleteSale = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureSalesTables();
  await ensureInventoryTable();

  const id = Number(req.params.id);
  const restoreStock = req.query.restoreStock !== "false";

  if (!Number.isFinite(id)) {
    res.status(400).json({ success: false, message: "Invalid sale ID" });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [saleRows]: any = await connection.query("SELECT * FROM sales WHERE id = ?", [id]);
    if (!saleRows || saleRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Invoice not found" });
      return;
    }

    if (restoreStock) {
      const [itemRows]: any = await connection.query(
        "SELECT product_id, quantity FROM sale_items WHERE sale_id = ?",
        [id]
      );
      for (const item of itemRows || []) {
        if (item.product_id && Number(item.quantity) > 0) {
          await connection.query(
            "UPDATE inventory_items SET stock = stock + ? WHERE id = ?",
            [Number(item.quantity), Number(item.product_id)]
          );
        }
      }
    }

    await connection.query("DELETE FROM customer_advances WHERE applied_sale_id = ?", [id]);
    await connection.query("DELETE FROM sale_items WHERE sale_id = ?", [id]);
    await connection.query("DELETE FROM sales WHERE id = ?", [id]);
    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Deleted Sale ${saleRows[0].invoice_no}`,
        details: `Restore stock: ${restoreStock ? "Yes" : "No"}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({ success: true, message: "Sale invoice deleted successfully." });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("deleteSale Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete sale",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

// ==========================================
// CUSTOMER ADVANCES CRUD
// ==========================================

export const createCustomerAdvance = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureSalesTables();
  const customerId = Number(req.params.id);
  if (!Number.isFinite(customerId)) {
    res.status(400).json({ success: false, message: "Invalid customer ID" });
    return;
  }

  const amount = round2(Math.max(0, Number(req.body?.amount) || 0));
  if (amount <= 0) {
    res.status(400).json({ success: false, message: "Advance amount must be greater than 0." });
    return;
  }

  const rawDate = String(req.body?.advanceDate || "").trim();
  const advanceDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : new Date().toISOString().slice(0, 10);
  const rawMethod = String(req.body?.paymentMethod || "cash");
  const method = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(rawMethod)
    ? rawMethod
    : "cash";

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [custRows]: any = await connection.query(
      "SELECT id, name FROM customers WHERE id = ? LIMIT 1",
      [customerId]
    );
    if (!custRows || custRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Customer not found." });
      return;
    }

    const advanceNo = await generateCustomerAdvanceNo(connection);
    const [result]: any = await connection.query(
      `INSERT INTO customer_advances
        (advance_no, customer_id, entry_type, amount, advance_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
       VALUES (?, ?, 'deposit', ?, ?, ?, ?, ?, ?, ?)`,
      [
        advanceNo,
        customerId,
        amount.toFixed(2),
        advanceDate,
        method,
        req.body?.referenceNo ? String(req.body.referenceNo).trim() : null,
        req.body?.notes ? String(req.body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );
    await connection.commit();

    const [created]: any = await pool.query(
      "SELECT * FROM customer_advances WHERE id = ? LIMIT 1",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: `Advance #${advanceNo} of ৳${amount.toLocaleString("en-BD")} recorded from ${custRows[0].name}.`,
      data: normalizeCustomerAdvance(created[0]),
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("createCustomerAdvance Error:", error);
    res.status(500).json({ success: false, message: "Failed to save advance", error: error.message });
  } finally {
    connection.release();
  }
};

export const updateCustomerAdvance = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureSalesTables();
  const advanceId = Number(req.params.advanceId);
  if (!Number.isFinite(advanceId)) {
    res.status(400).json({ success: false, message: "Invalid advance ID" });
    return;
  }

  const amount = round2(Math.max(0, Number(req.body?.amount) || 0));
  if (amount <= 0) {
    res.status(400).json({ success: false, message: "Advance amount must be greater than 0." });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows]: any = await connection.query(
      "SELECT * FROM customer_advances WHERE id = ? FOR UPDATE",
      [advanceId]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Advance record not found." });
      return;
    }
    const existing = rows[0];
    if (existing.entry_type !== "deposit") {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Applied advance entries are linked to Sale Invoices and cannot be edited directly.",
      });
      return;
    }

    const [balRows]: any = await connection.query(
      `SELECT
        COALESCE(SUM(CASE WHEN entry_type = 'deposit' AND id != ? THEN amount ELSE 0 END), 0) AS otherDeposits,
        COALESCE(SUM(CASE WHEN entry_type = 'applied' THEN amount ELSE 0 END), 0) AS used
       FROM customer_advances WHERE customer_id = ? FOR UPDATE`,
      [advanceId, Number(existing.customer_id)]
    );
    const otherDeposits = round2(Number(balRows?.[0]?.otherDeposits) || 0);
    const used = round2(Number(balRows?.[0]?.used) || 0);
    if (otherDeposits + amount < used - 0.005) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: `Cannot reduce below already-used advance (৳${used.toLocaleString("en-BD")}). Minimum allowed: ৳${Math.max(0, round2(used - otherDeposits)).toLocaleString("en-BD")}.`,
      });
      return;
    }

    const rawDate = String(req.body?.advanceDate || "").trim();
    const advanceDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : String(existing.advance_date).slice(0, 10);
    const rawMethod = String(req.body?.paymentMethod || existing.payment_method || "cash");
    const method = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(rawMethod)
      ? rawMethod
      : "cash";

    await connection.query(
      `UPDATE customer_advances
       SET amount = ?, advance_date = ?, payment_method = ?, reference_no = ?, notes = ?
       WHERE id = ?`,
      [
        amount.toFixed(2),
        advanceDate,
        method,
        req.body?.referenceNo !== undefined ? (String(req.body.referenceNo || "").trim() || null) : existing.reference_no,
        req.body?.notes !== undefined ? (String(req.body.notes || "").trim() || null) : existing.notes,
        advanceId,
      ]
    );
    await connection.commit();

    const [updated]: any = await pool.query(
      "SELECT * FROM customer_advances WHERE id = ? LIMIT 1",
      [advanceId]
    );
    res.json({
      success: true,
      message: `Advance #${existing.advance_no} updated.`,
      data: normalizeCustomerAdvance(updated[0]),
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("updateCustomerAdvance Error:", error);
    res.status(500).json({ success: false, message: "Failed to update advance", error: error.message });
  } finally {
    connection.release();
  }
};

export const deleteCustomerAdvance = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureSalesTables();
  const advanceId = Number(req.params.advanceId);
  if (!Number.isFinite(advanceId)) {
    res.status(400).json({ success: false, message: "Invalid advance ID" });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows]: any = await connection.query(
      "SELECT * FROM customer_advances WHERE id = ? FOR UPDATE",
      [advanceId]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Advance record not found." });
      return;
    }
    const existing = rows[0];
    if (existing.entry_type !== "deposit") {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Applied advance entries are linked to Sale Invoices. Delete the invoice to restore it.",
      });
      return;
    }

    const [balRows]: any = await connection.query(
      `SELECT
        COALESCE(SUM(CASE WHEN entry_type = 'deposit' AND id != ? THEN amount ELSE 0 END), 0) AS otherDeposits,
        COALESCE(SUM(CASE WHEN entry_type = 'applied' THEN amount ELSE 0 END), 0) AS used
       FROM customer_advances WHERE customer_id = ? FOR UPDATE`,
      [advanceId, Number(existing.customer_id)]
    );
    const otherDeposits = round2(Number(balRows?.[0]?.otherDeposits) || 0);
    const used = round2(Number(balRows?.[0]?.used) || 0);
    if (otherDeposits < used - 0.005) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: `Cannot delete because ৳${used.toLocaleString("en-BD")} of this customer's advance has already been applied to Sale Invoices.`,
      });
      return;
    }

    await connection.query("DELETE FROM customer_advances WHERE id = ?", [advanceId]);
    await connection.commit();
    res.json({ success: true, message: `Advance #${existing.advance_no} deleted.` });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: "Failed to delete advance", error: error.message });
  } finally {
    connection.release();
  }
};
