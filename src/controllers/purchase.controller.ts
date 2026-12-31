import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { db, pool } from "../db/index.js";
import { activityLogs } from "../db/schema.js";
import {
  ensureInventoryTable,
  generateUniqueInventorySku,
  createInventoryBatch,
} from "./inventory.controller.js";
import { ensureServiceProviderTables } from "./service-provider.controller.js";
import { checkPeriodLocked } from "./period-closing.controller.js";

let tablesInitialized = false;

const ALLOWED_PAYMENT_METHODS = [
  "cash",
  "bank_transfer",
  "mobile_banking",
  "card",
  "check",
  "other",
] as const;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const slugify = (text: string) =>
  text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");

const safeJsonParse = (val: any, fallback: any = []) => {
  if (!val) return fallback;
  if (typeof val !== "string") return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
};

export const ensurePurchaseTables = async (): Promise<void> => {
  if (tablesInitialized) return;

  try {
    await ensureInventoryTable();

    await pool.query(`
      CREATE TABLE IF NOT EXISTS suppliers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        supplier_code VARCHAR(50) NOT NULL UNIQUE,
        name VARCHAR(191) NOT NULL,
        company VARCHAR(191) NULL,
        phone VARCHAR(50) NOT NULL,
        email VARCHAR(191) NULL,
        address TEXT NULL,
        notes TEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_supplier_phone (phone),
        INDEX idx_supplier_name (name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS purchases (
        id INT AUTO_INCREMENT PRIMARY KEY,
        invoice_no VARCHAR(50) NOT NULL UNIQUE,
        supplier_ref_no VARCHAR(100) NULL,
        supplier_id INT NULL,
        supplier_code VARCHAR(50) NULL,
        supplier_name VARCHAR(191) NOT NULL,
        supplier_company VARCHAR(191) NULL,
        supplier_phone VARCHAR(50) NULL,
        supplier_email VARCHAR(191) NULL,
        supplier_address TEXT NULL,
        purchase_date VARCHAR(20) NOT NULL,
        items_gross_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        line_discount_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        extra_costs JSON NULL,
        extra_cost_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        purchase_discount_type ENUM('amount', 'percent') NOT NULL DEFAULT 'amount',
        purchase_discount_value DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        purchase_discount_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        net_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        paid_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        due_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        payment_status ENUM('paid', 'partial', 'due') NOT NULL DEFAULT 'paid',
        receive_status ENUM('pending', 'received') NOT NULL DEFAULT 'pending',
        received_at TIMESTAMP NULL,
        received_by INT NULL,
        received_by_name VARCHAR(191) NULL,
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_purchase_date (purchase_date),
        INDEX idx_purchase_status (payment_status),
        INDEX idx_purchase_supplier (supplier_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS purchase_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        purchase_id INT NOT NULL,
        product_id INT NULL,
        is_new_product TINYINT(1) NOT NULL DEFAULT 0,
        product_title VARCHAR(191) NOT NULL,
        product_sku VARCHAR(100) NULL,
        product_category VARCHAR(100) NULL,
        unit_purchase_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        unit_selling_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        quantity INT NOT NULL DEFAULT 1,
        discount_type ENUM('amount', 'percent') NOT NULL DEFAULT 'amount',
        discount_value DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        discount_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        line_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_purchase_items_purchase (purchase_id),
        CONSTRAINT fk_purchase_items_purchase_id FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS supplier_payments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        supplier_id INT NOT NULL,
        purchase_id INT NULL,
        invoice_no VARCHAR(50) NULL,
        payment_type ENUM('initial', 'due_settlement') NOT NULL DEFAULT 'due_settlement',
        amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        payment_date VARCHAR(20) NOT NULL,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        reference_no VARCHAR(100) NULL,
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_sup_pay_supplier (supplier_id),
        INDEX idx_sup_pay_purchase (purchase_id),
        INDEX idx_sup_pay_date (payment_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS supplier_advances (
        id INT AUTO_INCREMENT PRIMARY KEY,
        advance_no VARCHAR(50) NOT NULL UNIQUE,
        supplier_id INT NOT NULL,
        entry_type ENUM('deposit', 'applied') NOT NULL DEFAULT 'deposit',
        amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        applied_purchase_id INT NULL,
        applied_invoice_no VARCHAR(50) NULL,
        advance_date VARCHAR(20) NOT NULL,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        reference_no VARCHAR(100) NULL,
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_sadv_supplier (supplier_id),
        INDEX idx_sadv_purchase (applied_purchase_id),
        INDEX idx_sadv_date (advance_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Safely migrate receive columns on existing purchases table (existing rows default to 'received' so stock isn't double-counted)
    try {
      const dbName = process.env.DB_NAME || "solvex_db";
      const [cols]: any = await pool.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'purchases'`,
        [dbName]
      );
      const colNames = new Set((cols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));
      const alters: Array<{ col: string; def: string }> = [
        { col: "receive_status", def: "ENUM('pending', 'received') NOT NULL DEFAULT 'received'" },
        { col: "received_at", def: "TIMESTAMP NULL" },
        { col: "received_by", def: "INT NULL" },
        { col: "received_by_name", def: "VARCHAR(191) NULL" },
      ];
      for (const a of alters) {
        if (!colNames.has(a.col)) {
          await pool.query(`ALTER TABLE purchases ADD COLUMN \`${a.col}\` ${a.def}`);
        }
      }
    } catch (migErr: any) {
      console.warn("Purchase receive columns migration warning:", migErr?.message);
    }

    tablesInitialized = true;
  } catch (err) {
    console.error("ensurePurchaseTables Error:", err);
  }
};

const generateNextCode = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  table: "suppliers" | "purchases",
  column: "supplier_code" | "invoice_no",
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

const normalizeSupplierAdvance = (row: any) => ({
  id: Number(row.id),
  advanceNo: String(row.advance_no),
  supplierId: Number(row.supplier_id),
  entryType: (row.entry_type === "applied" ? "applied" : "deposit") as "deposit" | "applied",
  amount: Number(row.amount) || 0,
  appliedPurchaseId: row.applied_purchase_id ? Number(row.applied_purchase_id) : null,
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

const generateSupplierAdvanceNo = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<string> => {
  const year = new Date().getFullYear();
  const prefix = `SADV-${year}-`;
  const [rows]: any = await executor.query(
    `SELECT advance_no AS code FROM supplier_advances WHERE advance_no LIKE ? ORDER BY id DESC LIMIT 1`,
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
      "SELECT id FROM supplier_advances WHERE advance_no = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `${prefix}${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const normalizeSupplier = (row: any) => {
  const totalDue = row.total_due !== undefined ? Number(row.total_due) || 0 : 0;
  const advDeposited = Number(row.advance_deposited) || 0;
  const advUsed = Number(row.advance_used) || 0;
  const advanceBalance = round2(Math.max(0, advDeposited - advUsed));
  return {
    id: Number(row.id),
    supplierCode: row.supplier_code,
    name: row.name,
    company: row.company || null,
    phone: row.phone,
    email: row.email || null,
    address: row.address || null,
    notes: row.notes || null,
    totalOrders: row.total_orders !== undefined ? Number(row.total_orders) || 0 : undefined,
    totalPurchased: row.total_purchased !== undefined ? Number(row.total_purchased) || 0 : undefined,
    totalPaid: row.total_paid !== undefined ? Number(row.total_paid) || 0 : undefined,
    totalDue: row.total_due !== undefined ? totalDue : undefined,
    totalAdvanceDeposited: round2(advDeposited),
    totalAdvanceUsed: round2(advUsed),
    advanceBalance,
    netDue: round2(totalDue - advanceBalance),
    openInvoicesCount:
      row.open_invoices_count !== undefined ? Number(row.open_invoices_count) || 0 : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const normalizePurchaseItem = (row: any) => ({
  id: Number(row.id),
  purchaseId: Number(row.purchase_id),
  productId: row.product_id ? Number(row.product_id) : null,
  isNewProduct: Boolean(row.is_new_product),
  productTitle: row.product_title,
  productSku: row.product_sku || null,
  productCategory: row.product_category || null,
  unitPurchasePrice: Number(row.unit_purchase_price) || 0,
  unitSellingPrice: Number(row.unit_selling_price) || 0,
  quantity: Number(row.quantity) || 1,
  discountType: row.discount_type || "amount",
  discountValue: Number(row.discount_value) || 0,
  discountAmount: Number(row.discount_amount) || 0,
  lineTotal: Number(row.line_total) || 0,
});

const normalizeSupplierPayment = (row: any) => ({
  id: Number(row.id),
  supplierId: Number(row.supplier_id),
  purchaseId: row.purchase_id ? Number(row.purchase_id) : null,
  invoiceNo: row.invoice_no || null,
  paymentType: row.payment_type || "due_settlement",
  amount: Number(row.amount) || 0,
  paymentDate: row.payment_date,
  paymentMethod: row.payment_method || "cash",
  referenceNo: row.reference_no || null,
  notes: row.notes || null,
  recordedBy: row.recorded_by ? Number(row.recorded_by) : null,
  recordedByName: row.recorded_by_name || null,
  createdAt: row.created_at,
});

const normalizePurchase = (row: any, items: any[] = [], payments: any[] = []) => ({
  id: Number(row.id),
  invoiceNo: row.invoice_no,
  supplierRefNo: row.supplier_ref_no || null,
  supplierId: row.supplier_id ? Number(row.supplier_id) : null,
  supplierCode: row.supplier_code || null,
  supplierName: row.supplier_name,
  supplierCompany: row.supplier_company || null,
  supplierPhone: row.supplier_phone || null,
  supplierEmail: row.supplier_email || null,
  supplierAddress: row.supplier_address || null,
  purchaseDate: row.purchase_date,
  itemsGrossTotal: Number(row.items_gross_total) || 0,
  lineDiscountTotal: Number(row.line_discount_total) || 0,
  extraCosts: safeJsonParse(row.extra_costs, []) as Array<{ key: string; amount: number }>,
  extraCostTotal: Number(row.extra_cost_total) || 0,
  purchaseDiscountType: row.purchase_discount_type || "amount",
  purchaseDiscountValue: Number(row.purchase_discount_value) || 0,
  purchaseDiscountAmount: Number(row.purchase_discount_amount) || 0,
  netTotal: Number(row.net_total) || 0,
  paidAmount: Number(row.paid_amount) || 0,
  dueAmount: Number(row.due_amount) || 0,
  paymentMethod: row.payment_method || "cash",
  paymentStatus: row.payment_status || "paid",
  receiveStatus: (row.receive_status || "received") as "pending" | "received",
  receivedAt: row.received_at || null,
  receivedBy: row.received_by ? Number(row.received_by) : null,
  receivedByName: row.received_by_name || null,
  notes: row.notes || null,
  createdBy: row.created_by ? Number(row.created_by) : null,
  createdByName: row.created_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  items,
  payments,
});

// ==========================================
// SUPPLIERS CONTROLLERS
// ==========================================

export const getSuppliers = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseTables();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    let whereSql = "";
    const params: any[] = [];

    if (search) {
      whereSql =
        "WHERE s.name LIKE ? OR s.phone LIKE ? OR s.supplier_code LIKE ? OR s.company LIKE ? OR s.email LIKE ?";
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    const [rows]: any = await pool.query(
      `
      SELECT
        s.*,
        COUNT(p.id) AS total_orders,
        COALESCE(SUM(p.net_total), 0) AS total_purchased,
        COALESCE(SUM(p.paid_amount), 0) AS total_paid,
        COALESCE(SUM(p.due_amount), 0) AS total_due,
        SUM(CASE WHEN p.due_amount > 0 THEN 1 ELSE 0 END) AS open_invoices_count,
        COALESCE((SELECT SUM(sa.amount) FROM supplier_advances sa WHERE sa.supplier_id = s.id AND sa.entry_type = 'deposit'), 0) AS advance_deposited,
        COALESCE((SELECT SUM(sa.amount) FROM supplier_advances sa WHERE sa.supplier_id = s.id AND sa.entry_type = 'applied'), 0) AS advance_used
      FROM suppliers s
      LEFT JOIN purchases p ON p.supplier_id = s.id
      ${whereSql}
      GROUP BY s.id
      ORDER BY s.id DESC
      `,
      params
    );

    res.json({
      success: true,
      data: (rows || []).map(normalizeSupplier),
    });
  } catch (error: any) {
    console.error("getSuppliers Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load suppliers",
      error: error.message,
    });
  }
};

export const getSupplierById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid supplier ID" });
      return;
    }

    const [supRows]: any = await pool.query(
      `
      SELECT
        s.*,
        COUNT(p.id) AS total_orders,
        COALESCE(SUM(p.net_total), 0) AS total_purchased,
        COALESCE(SUM(p.paid_amount), 0) AS total_paid,
        COALESCE(SUM(p.due_amount), 0) AS total_due,
        SUM(CASE WHEN p.due_amount > 0 THEN 1 ELSE 0 END) AS open_invoices_count,
        COALESCE((SELECT SUM(sa.amount) FROM supplier_advances sa WHERE sa.supplier_id = s.id AND sa.entry_type = 'deposit'), 0) AS advance_deposited,
        COALESCE((SELECT SUM(sa.amount) FROM supplier_advances sa WHERE sa.supplier_id = s.id AND sa.entry_type = 'applied'), 0) AS advance_used
      FROM suppliers s
      LEFT JOIN purchases p ON p.supplier_id = s.id
      WHERE s.id = ?
      GROUP BY s.id
      LIMIT 1
      `,
      [id]
    );

    if (!supRows || supRows.length === 0) {
      res.status(404).json({ success: false, message: "Supplier not found" });
      return;
    }

    const [purchaseRows]: any = await pool.query(
      `SELECT * FROM purchases WHERE supplier_id = ? ORDER BY purchase_date DESC, id DESC`,
      [id]
    );

    const purchaseIds = (purchaseRows || []).map((p: any) => Number(p.id));
    const itemsByPurchaseId: Record<number, any[]> = {};
    const paymentsByPurchaseId: Record<number, any[]> = {};

    if (purchaseIds.length > 0) {
      const [itemRows]: any = await pool.query(
        `SELECT * FROM purchase_items WHERE purchase_id IN (?) ORDER BY id ASC`,
        [purchaseIds]
      );
      for (const item of itemRows || []) {
        const pid = Number(item.purchase_id);
        if (!itemsByPurchaseId[pid]) itemsByPurchaseId[pid] = [];
        itemsByPurchaseId[pid].push(normalizePurchaseItem(item));
      }
    }

    const [paymentRows]: any = await pool.query(
      `SELECT * FROM supplier_payments WHERE supplier_id = ? ORDER BY payment_date DESC, id DESC`,
      [id]
    );
    const normalizedPayments = (paymentRows || []).map(normalizeSupplierPayment);
    for (const pay of normalizedPayments) {
      if (pay.purchaseId) {
        if (!paymentsByPurchaseId[pay.purchaseId]) paymentsByPurchaseId[pay.purchaseId] = [];
        paymentsByPurchaseId[pay.purchaseId].push(pay);
      }
    }

    const [advanceRows]: any = await pool.query(
      `SELECT * FROM supplier_advances WHERE supplier_id = ? ORDER BY advance_date DESC, id DESC`,
      [id]
    );

    res.json({
      success: true,
      data: {
        supplier: normalizeSupplier(supRows[0]),
        purchases: (purchaseRows || []).map((row: any) =>
          normalizePurchase(
            row,
            itemsByPurchaseId[Number(row.id)] || [],
            paymentsByPurchaseId[Number(row.id)] || []
          )
        ),
        payments: normalizedPayments,
        advances: (advanceRows || []).map(normalizeSupplierAdvance),
      },
    });
  } catch (error: any) {
    console.error("getSupplierById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load supplier details",
      error: error.message,
    });
  }
};

export const createSupplier = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseTables();
    const { name, company, phone, email, address, notes } = req.body;

    if (!name || !String(name).trim()) {
      res.status(400).json({ success: false, message: "Supplier name is required." });
      return;
    }
    if (!phone || !String(phone).trim()) {
      res.status(400).json({ success: false, message: "Supplier phone number is required." });
      return;
    }

    const code = await generateNextCode(pool, "suppliers", "supplier_code", "SUP");
    const [result]: any = await pool.query(
      `INSERT INTO suppliers (supplier_code, name, company, phone, email, address, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        String(name).trim(),
        company ? String(company).trim() : null,
        String(phone).trim(),
        email ? String(email).trim() : null,
        address ? String(address).trim() : null,
        notes ? String(notes).trim() : null,
      ]
    );

    const [created]: any = await pool.query("SELECT * FROM suppliers WHERE id = ?", [
      result.insertId,
    ]);

    res.status(201).json({
      success: true,
      message: "Supplier created successfully.",
      data: normalizeSupplier(created[0]),
    });
  } catch (error: any) {
    console.error("createSupplier Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to create supplier",
      error: error.message,
    });
  }
};

export const updateSupplier = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid supplier ID" });
      return;
    }

    const { name, company, phone, email, address, notes } = req.body;
    if (!name || !String(name).trim() || !phone || !String(phone).trim()) {
      res.status(400).json({
        success: false,
        message: "Supplier name and phone number are required.",
      });
      return;
    }

    const [result]: any = await pool.query(
      `UPDATE suppliers
       SET name = ?, company = ?, phone = ?, email = ?, address = ?, notes = ?, updated_at = NOW()
       WHERE id = ?`,
      [
        String(name).trim(),
        company ? String(company).trim() : null,
        String(phone).trim(),
        email ? String(email).trim() : null,
        address ? String(address).trim() : null,
        notes ? String(notes).trim() : null,
        id,
      ]
    );

    if (result.affectedRows === 0) {
      res.status(404).json({ success: false, message: "Supplier not found" });
      return;
    }

    const [updated]: any = await pool.query("SELECT * FROM suppliers WHERE id = ?", [id]);
    res.json({
      success: true,
      message: "Supplier updated successfully.",
      data: normalizeSupplier(updated[0]),
    });
  } catch (error: any) {
    console.error("updateSupplier Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update supplier",
      error: error.message,
    });
  }
};

export const deleteSupplier = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid supplier ID" });
      return;
    }

    const [countRows]: any = await pool.query(
      "SELECT COUNT(*) AS cnt FROM purchases WHERE supplier_id = ?",
      [id]
    );
    if (Number(countRows?.[0]?.cnt || 0) > 0) {
      res.status(400).json({
        success: false,
        message: "Cannot delete supplier with existing purchase history.",
      });
      return;
    }

    await pool.query("DELETE FROM suppliers WHERE id = ?", [id]);
    res.json({ success: true, message: "Supplier deleted successfully." });
  } catch (error: any) {
    console.error("deleteSupplier Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete supplier",
      error: error.message,
    });
  }
};

// ==========================================
// PURCHASES POS & HISTORY CONTROLLERS
// ==========================================

export const getPurchases = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseTables();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const receiveStatus =
      typeof req.query.receiveStatus === "string" ? req.query.receiveStatus.trim() : "";
    const paymentMethod =
      typeof req.query.paymentMethod === "string" ? req.query.paymentMethod.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";
    const supplierId = req.query.supplierId ? Number(req.query.supplierId) : null;

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(invoice_no LIKE ? OR supplier_ref_no LIKE ? OR supplier_name LIKE ? OR supplier_phone LIKE ? OR supplier_code LIKE ? OR supplier_company LIKE ? OR notes LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like, like, like);
    }

    if (status && ["paid", "partial", "due"].includes(status)) {
      whereClauses.push("payment_status = ?");
      params.push(status);
    }

    if (receiveStatus && ["pending", "received"].includes(receiveStatus)) {
      whereClauses.push("receive_status = ?");
      params.push(receiveStatus);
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
      whereClauses.push("purchase_date >= ?");
      params.push(startDate);
    }

    if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      whereClauses.push("purchase_date <= ?");
      params.push(endDate);
    }

    if (supplierId && Number.isFinite(supplierId)) {
      whereClauses.push("supplier_id = ?");
      params.push(supplierId);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [purchaseRows]: any = await pool.query(
      `SELECT * FROM purchases ${whereSql} ORDER BY purchase_date DESC, id DESC`,
      params
    );

    const purchaseIds = (purchaseRows || []).map((p: any) => Number(p.id));
    const itemsByPurchaseId: Record<number, any[]> = {};
    const paymentsByPurchaseId: Record<number, any[]> = {};

    if (purchaseIds.length > 0) {
      const [itemRows]: any = await pool.query(
        `SELECT * FROM purchase_items WHERE purchase_id IN (?) ORDER BY id ASC`,
        [purchaseIds]
      );
      for (const item of itemRows || []) {
        const pid = Number(item.purchase_id);
        if (!itemsByPurchaseId[pid]) itemsByPurchaseId[pid] = [];
        itemsByPurchaseId[pid].push(normalizePurchaseItem(item));
      }

      const [paymentRows]: any = await pool.query(
        `SELECT * FROM supplier_payments WHERE purchase_id IN (?) ORDER BY payment_date DESC, id DESC`,
        [purchaseIds]
      );
      for (const pay of paymentRows || []) {
        const pid = Number(pay.purchase_id);
        if (!paymentsByPurchaseId[pid]) paymentsByPurchaseId[pid] = [];
        paymentsByPurchaseId[pid].push(normalizeSupplierPayment(pay));
      }
    }

    const now = new Date();
    const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

    const [statsRows]: any = await pool.query(
      `
      SELECT
        COUNT(*) AS totalPurchases,
        COALESCE(SUM(net_total), 0) AS totalAmount,
        COALESCE(SUM(extra_cost_total), 0) AS totalExtraCosts,
        COALESCE(SUM(paid_amount), 0) AS totalPaid,
        COALESCE(SUM(due_amount), 0) AS totalDue,
        COALESCE(SUM(CASE WHEN purchase_date LIKE ? THEN net_total ELSE 0 END), 0) AS thisMonthAmount,
        SUM(CASE WHEN payment_status = 'paid' THEN 1 ELSE 0 END) AS paidCount,
        SUM(CASE WHEN payment_status = 'partial' THEN 1 ELSE 0 END) AS partialCount,
        SUM(CASE WHEN payment_status = 'due' THEN 1 ELSE 0 END) AS dueCount,
        SUM(CASE WHEN receive_status = 'pending' THEN 1 ELSE 0 END) AS pendingReceiveCount
      FROM purchases
      `,
      [`${monthPrefix}%`]
    );

    const s = statsRows?.[0] || {};

    res.json({
      success: true,
      data: (purchaseRows || []).map((row: any) =>
        normalizePurchase(
          row,
          itemsByPurchaseId[Number(row.id)] || [],
          paymentsByPurchaseId[Number(row.id)] || []
        )
      ),
      stats: {
        totalPurchases: Number(s.totalPurchases) || 0,
        totalAmount: Number(s.totalAmount) || 0,
        totalExtraCosts: Number(s.totalExtraCosts) || 0,
        totalPaid: Number(s.totalPaid) || 0,
        totalDue: Number(s.totalDue) || 0,
        thisMonthAmount: Number(s.thisMonthAmount) || 0,
        paidCount: Number(s.paidCount) || 0,
        partialCount: Number(s.partialCount) || 0,
        dueCount: Number(s.dueCount) || 0,
        pendingReceiveCount: Number(s.pendingReceiveCount) || 0,
      },
    });
  } catch (error: any) {
    console.error("getPurchases Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load purchases",
      error: error.message,
    });
  }
};

export const getPurchaseById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid purchase ID" });
      return;
    }

    const [rows]: any = await pool.query("SELECT * FROM purchases WHERE id = ?", [id]);
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Purchase invoice not found" });
      return;
    }

    const [items]: any = await pool.query(
      "SELECT * FROM purchase_items WHERE purchase_id = ? ORDER BY id ASC",
      [id]
    );
    const [payments]: any = await pool.query(
      "SELECT * FROM supplier_payments WHERE purchase_id = ? ORDER BY payment_date DESC, id DESC",
      [id]
    );

    res.json({
      success: true,
      data: normalizePurchase(
        rows[0],
        (items || []).map(normalizePurchaseItem),
        (payments || []).map(normalizeSupplierPayment)
      ),
    });
  } catch (error: any) {
    console.error("getPurchaseById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch purchase",
      error: error.message,
    });
  }
};

export const createPurchase = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseTables();

  const {
    supplierId,
    newSupplier,
    supplierRefNo,
    purchaseDate,
    items,
    extraCosts,
    purchaseDiscountType,
    purchaseDiscountValue,
    paidAmount,
    useAdvance,
    advanceAmount,
    paymentMethod,
    notes,
    updateProductPrices = true,
  } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    res.status(400).json({
      success: false,
      message: "Add at least one product to complete the purchase.",
    });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 1. Resolve or create supplier
    let resolvedSupplier: {
      id: number;
      code: string;
      name: string;
      company: string | null;
      phone: string;
      email: string | null;
      address: string | null;
    };

    if (supplierId) {
      const [supRows]: any = await connection.query(
        "SELECT * FROM suppliers WHERE id = ? LIMIT 1",
        [Number(supplierId)]
      );
      if (!supRows || supRows.length === 0) {
        await connection.rollback();
        res.status(404).json({ success: false, message: "Selected supplier not found." });
        return;
      }
      const sup = supRows[0];
      resolvedSupplier = {
        id: Number(sup.id),
        code: sup.supplier_code,
        name: sup.name,
        company: sup.company || null,
        phone: sup.phone,
        email: sup.email || null,
        address: sup.address || null,
      };
    } else if (newSupplier && String(newSupplier.name || "").trim()) {
      const name = String(newSupplier.name).trim();
      const phone = String(newSupplier.phone || "").trim();
      if (!phone) {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: "Supplier phone number is required.",
        });
        return;
      }
      const company = newSupplier.company ? String(newSupplier.company).trim() : null;
      const email = newSupplier.email ? String(newSupplier.email).trim() : null;
      const address = newSupplier.address ? String(newSupplier.address).trim() : null;

      const supplierCode = await generateNextCode(
        connection,
        "suppliers",
        "supplier_code",
        "SUP"
      );
      const [supRes]: any = await connection.query(
        `INSERT INTO suppliers (supplier_code, name, company, phone, email, address)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [supplierCode, name, company, phone, email, address]
      );

      resolvedSupplier = {
        id: Number(supRes.insertId),
        code: supplierCode,
        name,
        company,
        phone,
        email,
        address,
      };
    } else {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Please select an existing supplier or add new supplier details.",
      });
      return;
    }

    // 2. Process line items (create new products OR restock & update existing products)
    let itemsGrossTotal = 0;
    let lineDiscountTotal = 0;

    const computedItems: Array<{
      productId: number;
      isNewProduct: boolean;
      productTitle: string;
      productSku: string | null;
      productCategory: string | null;
      unitPurchasePrice: number;
      unitSellingPrice: number;
      quantity: number;
      discountType: "amount" | "percent";
      discountValue: number;
      discountAmount: number;
      lineTotal: number;
    }> = [];

    for (const rawItem of items) {
      const qty = Math.floor(Number(rawItem.quantity));
      if (!Number.isFinite(qty) || qty <= 0) {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: "Each purchased item must have quantity of at least 1.",
        });
        return;
      }

      const buyPrice = round2(Math.max(0, Number(rawItem.unitPurchasePrice) || 0));
      const sellPrice = round2(Math.max(0, Number(rawItem.unitSellingPrice) || 0));
      const isNew = Boolean(rawItem.isNewProduct) || !rawItem.productId;

      let productId: number;
      let productTitle = String(rawItem.title || "").trim();
      let productSku: string | null = rawItem.sku ? String(rawItem.sku).trim() : null;
      let productCategory: string | null =
        rawItem.category ? String(rawItem.category).trim() : "Solar Solutions";

      if (isNew) {
        if (!productTitle) {
          await connection.rollback();
          res.status(400).json({
            success: false,
            message: "New product title is required.",
          });
          return;
        }

        const slug = `${slugify(productTitle)}-${Date.now().toString().slice(-4)}`;
        let finalSku = productSku;
        if (!finalSku) {
          finalSku = await generateUniqueInventorySku(connection);
        } else {
          const [existsSku]: any = await connection.query(
            "SELECT id FROM inventory_items WHERE sku = ? LIMIT 1",
            [finalSku]
          );
          if (existsSku && existsSku.length > 0) {
            finalSku = await generateUniqueInventorySku(connection);
          }
        }

        const resolvedSell = sellPrice > 0 ? sellPrice : buyPrice;
        // New inventory items start at stock=0 here and are incremented immediately below upon PO completion
        const [prodRes]: any = await connection.query(
          `INSERT INTO inventory_items
            (title, slug, category, sku, price, purchase_price, selling_price, stock, status, description, image, sister_concern_id, product_category_id, product_sub_category_id, product_tree_category_id, product_brand_id, is_upcoming)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'published', ?, ?, ?, ?, ?, ?, ?, 0)`,
          [
            productTitle,
            slug,
            productCategory || "Solar Solutions",
            finalSku,
            resolvedSell.toFixed(2),
            buyPrice.toFixed(2),
            resolvedSell.toFixed(2),
            rawItem.description ? String(rawItem.description).trim() : null,
            rawItem.image ? String(rawItem.image).trim() : null,
            rawItem.sisterConcernId ? Number(rawItem.sisterConcernId) : null,
            rawItem.productCategoryId ? Number(rawItem.productCategoryId) : null,
            rawItem.productSubCategoryId ? Number(rawItem.productSubCategoryId) : null,
            rawItem.productTreeCategoryId ? Number(rawItem.productTreeCategoryId) : null,
            rawItem.productBrandId ? Number(rawItem.productBrandId) : null,
          ]
        );

        productId = Number(prodRes.insertId);
        productSku = finalSku;
      } else {
        const [prodRows]: any = await connection.query(
          "SELECT id, title, sku, category, purchase_price, selling_price, price, stock FROM inventory_items WHERE id = ? FOR UPDATE",
          [Number(rawItem.productId)]
        );
        if (!prodRows || prodRows.length === 0) {
          await connection.rollback();
          res.status(404).json({
            success: false,
            message: `Product #${rawItem.productId} not found.`,
          });
          return;
        }
        const prod = prodRows[0];
        productId = Number(prod.id);
        productTitle = prod.title;
        productSku = prod.sku || null;
        productCategory = prod.category || productCategory;

        // Stock is incremented immediately below when purchase is completed
        if (updateProductPrices) {
          const nextSell =
            sellPrice > 0
              ? sellPrice
              : Number(prod.selling_price) > 0
              ? Number(prod.selling_price)
              : Number(prod.price) || 0;

          await connection.query(
            `UPDATE inventory_items
             SET purchase_price = ?,
                 selling_price = ?,
                 price = ?
             WHERE id = ?`,
            [buyPrice.toFixed(2), nextSell.toFixed(2), nextSell.toFixed(2), productId]
          );
        }
      }

      const lineGross = round2(buyPrice * qty);
      const discType: "amount" | "percent" =
        rawItem.discountType === "percent" ? "percent" : "amount";
      const discVal = Math.max(0, Number(rawItem.discountValue) || 0);
      const discAmount =
        discType === "percent"
          ? round2(Math.min(lineGross, (lineGross * Math.min(100, discVal)) / 100))
          : round2(Math.min(lineGross, discVal));
      const lineTotal = round2(Math.max(0, lineGross - discAmount));

      itemsGrossTotal = round2(itemsGrossTotal + lineGross);
      lineDiscountTotal = round2(lineDiscountTotal + discAmount);

      computedItems.push({
        productId,
        isNewProduct: isNew,
        productTitle,
        productSku,
        productCategory,
        unitPurchasePrice: buyPrice,
        unitSellingPrice: sellPrice,
        quantity: qty,
        discountType: discType,
        discountValue: round2(discVal),
        discountAmount: discAmount,
        lineTotal,
      });
    }

    // 3. Dynamic extra costs (key-value array with optional Service Provider link)
    const cleanedExtraCosts: Array<{
      key: string;
      amount: number;
      serviceProviderId?: number | null;
      serviceProviderName?: string | null;
      paidNow?: boolean;
    }> = [];
    let extraCostTotal = 0;
    const providerCostsToLog: Array<{
      providerId: number;
      key: string;
      amount: number;
      paidNow: boolean;
    }> = [];

    if (Array.isArray(extraCosts)) {
      for (const ec of extraCosts) {
        const key = String(ec?.key || "").trim();
        const amt = round2(Math.max(0, Number(ec?.amount) || 0));
        if (key && amt > 0) {
          const spId = ec?.serviceProviderId ? Number(ec.serviceProviderId) : null;
          const spName = ec?.serviceProviderName ? String(ec.serviceProviderName).trim() : null;
          const paidNow = Boolean(ec?.paidNow);
          cleanedExtraCosts.push({
            key,
            amount: amt,
            ...(spId && Number.isFinite(spId) ? { serviceProviderId: spId, serviceProviderName: spName, paidNow } : {}),
          });
          extraCostTotal = round2(extraCostTotal + amt);
          if (spId && Number.isFinite(spId)) {
            providerCostsToLog.push({ providerId: spId, key, amount: amt, paidNow });
          }
        }
      }
    }

    // 4. Overall discount & final total for SUPPLIER
    // Extra costs are tracked separately (for Service Providers & landed cost breakdown)
    // and are NOT added to the supplier's payable/due total.
    const itemsNet = round2(Math.max(0, itemsGrossTotal - lineDiscountTotal));
    const overallBase = itemsNet;
    const discType: "amount" | "percent" =
      purchaseDiscountType === "percent" ? "percent" : "amount";
    const discVal = Math.max(0, Number(purchaseDiscountValue) || 0);
    const purchaseDiscountAmount =
      discType === "percent"
        ? round2(Math.min(overallBase, (overallBase * Math.min(100, discVal)) / 100))
        : round2(Math.min(overallBase, discVal));

    const netTotal = round2(Math.max(0, overallBase - purchaseDiscountAmount));

    // Auto-apply Supplier Advance if requested & available
    let appliedAdvanceAmount = 0;
    if (useAdvance && resolvedSupplier.id) {
      const [advRows]: any = await connection.query(
        `SELECT
          COALESCE(SUM(CASE WHEN entry_type = 'deposit' THEN amount ELSE 0 END), 0) AS deposited,
          COALESCE(SUM(CASE WHEN entry_type = 'applied' THEN amount ELSE 0 END), 0) AS used
         FROM supplier_advances WHERE supplier_id = ? FOR UPDATE`,
        [resolvedSupplier.id]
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
      purchaseDate && /^\d{4}-\d{2}-\d{2}$/.test(String(purchaseDate))
        ? String(purchaseDate)
        : new Date().toISOString().slice(0, 10);

    const lock = await checkPeriodLocked(cleanDate);
    if (lock.locked) {
      await connection.rollback();
      res.status(423).json({
        success: false,
        message: `Accounting period ${lock.label} is closed and locked. Unlock it from Dividend & Closing before recording purchases in this period.`,
      });
      return;
    }

    const invoiceNo = await generateNextCode(connection, "purchases", "invoice_no", "PO");

    const [poResult]: any = await connection.query(
      `INSERT INTO purchases
        (invoice_no, supplier_ref_no, supplier_id, supplier_code, supplier_name, supplier_company, supplier_phone, supplier_email, supplier_address,
         purchase_date, items_gross_total, line_discount_total, extra_costs, extra_cost_total,
         purchase_discount_type, purchase_discount_value, purchase_discount_amount,
         net_total, paid_amount, due_amount, payment_method, payment_status, receive_status, received_at, received_by, received_by_name, notes, created_by, created_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', NOW(), ?, ?, ?, ?, ?)`,
      [
        invoiceNo,
        supplierRefNo ? String(supplierRefNo).trim() : null,
        resolvedSupplier.id,
        resolvedSupplier.code,
        resolvedSupplier.name,
        resolvedSupplier.company,
        resolvedSupplier.phone,
        resolvedSupplier.email,
        resolvedSupplier.address,
        cleanDate,
        itemsGrossTotal.toFixed(2),
        lineDiscountTotal.toFixed(2),
        JSON.stringify(cleanedExtraCosts),
        extraCostTotal.toFixed(2),
        discType,
        discVal.toFixed(2),
        purchaseDiscountAmount.toFixed(2),
        netTotal.toFixed(2),
        finalPaid.toFixed(2),
        dueAmount.toFixed(2),
        cleanMethod,
        paymentStatus,
        req.user?.id || null,
        req.user?.name || "Admin",
        notes ? String(notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const purchaseId = Number(poResult.insertId);

    for (const item of computedItems) {
      const [poItemResult]: any = await connection.query(
        `INSERT INTO purchase_items
          (purchase_id, product_id, is_new_product, product_title, product_sku, product_category,
           unit_purchase_price, unit_selling_price, quantity, discount_type, discount_value, discount_amount, line_total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          purchaseId,
          item.productId,
          item.isNewProduct ? 1 : 0,
          item.productTitle,
          item.productSku,
          item.productCategory,
          item.unitPurchasePrice.toFixed(2),
          item.unitSellingPrice.toFixed(2),
          item.quantity,
          item.discountType,
          item.discountValue.toFixed(2),
          item.discountAmount.toFixed(2),
          item.lineTotal.toFixed(2),
        ]
      );

      const purchaseItemId = Number(poItemResult.insertId);

      // Immediately add purchased quantity into Accounting Inventory stock & lock one-time opening stock
      if (item.productId && item.quantity > 0) {
        await connection.query(
          "UPDATE inventory_items SET stock = stock + ?, is_upcoming = 0, opening_stock_used = 1 WHERE id = ?",
          [item.quantity, Number(item.productId)]
        );

        // Compute true landed unit cost: proportional share of overall PO discount & extra costs
        const valueShare = itemsNet > 0 ? item.lineTotal / itemsNet : 1 / Math.max(1, computedItems.length);
        const itemPoDiscShare = purchaseDiscountAmount > 0 ? purchaseDiscountAmount * valueShare : 0;
        const baseUnitCost = round2(
          Math.max(0, (item.lineTotal - itemPoDiscShare) / item.quantity)
        );
        const itemExtraShare = extraCostTotal > 0 ? extraCostTotal * valueShare : 0;
        const extraCostPerUnit = round2(Math.max(0, itemExtraShare / item.quantity));

        await createInventoryBatch(connection, {
          inventoryItemId: Number(item.productId),
          branchId: null,
          sourceType: "purchase",
          purchaseId,
          purchaseItemId,
          purchaseInvoiceNo: invoiceNo,
          receivedDate: cleanDate,
          baseUnitCost,
          extraCostPerUnit,
          sellingPrice: item.unitSellingPrice > 0 ? item.unitSellingPrice : item.unitPurchasePrice,
          qty: item.quantity,
          notes:
            extraCostPerUnit > 0
              ? `PO #${invoiceNo} (Base ৳${baseUnitCost.toFixed(2)} + Extra ৳${extraCostPerUnit.toFixed(2)}/pc)`
              : `PO #${invoiceNo}`,
        });
      }
    }

    // 5. Log initial cash payment in supplier_payments & applied advance in supplier_advances
    if (cashPaidNow > 0) {
      await connection.query(
        `INSERT INTO supplier_payments
          (supplier_id, purchase_id, invoice_no, payment_type, amount, payment_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
         VALUES (?, ?, ?, 'initial', ?, ?, ?, ?, ?, ?, ?)`,
        [
          resolvedSupplier.id,
          purchaseId,
          invoiceNo,
          cashPaidNow.toFixed(2),
          cleanDate,
          cleanMethod,
          supplierRefNo ? String(supplierRefNo).trim() : null,
          notes ? `Initial payment on ${invoiceNo}. ${String(notes).trim()}` : `Initial payment on ${invoiceNo}`,
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );
    }

    if (appliedAdvanceAmount > 0) {
      const advNo = await generateSupplierAdvanceNo(connection);
      await connection.query(
        `INSERT INTO supplier_advances
          (advance_no, supplier_id, entry_type, amount, applied_purchase_id, applied_invoice_no, advance_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
         VALUES (?, ?, 'applied', ?, ?, ?, ?, 'advance', ?, ?, ?, ?)`,
        [
          advNo,
          resolvedSupplier.id,
          appliedAdvanceAmount.toFixed(2),
          purchaseId,
          invoiceNo,
          cleanDate,
          invoiceNo,
          `Auto-applied advance to Purchase PO #${invoiceNo}`,
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );
    }

    // 6. Auto-log linked extra costs into Service Providers ledger (if any selected)
    if (providerCostsToLog.length > 0) {
      await ensureServiceProviderTables();
      const mapSpPaymentMethod = (pm: string) => {
        if (pm === "bank_transfer") return "bank";
        if (pm === "mobile_banking") return "bkash";
        if (pm === "check") return "cheque";
        if (pm === "card") return "bank";
        return ["cash", "bank", "bkash", "nagad", "rocket", "cheque", "other"].includes(pm)
          ? pm
          : "cash";
      };
      const spMethod = mapSpPaymentMethod(cleanMethod);
      const affectedProviderIds = new Set<number>();

      for (const item of providerCostsToLog) {
        const [pRows]: any = await connection.query(
          "SELECT id, name FROM service_providers WHERE id = ? LIMIT 1",
          [item.providerId]
        );
        if (!pRows || pRows.length === 0) continue;

        await connection.query(
          `INSERT INTO service_provider_logs
            (provider_id, service_date, purchase_id, reference_no, service_label, amount, notes, recorded_by, recorded_by_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            item.providerId,
            cleanDate,
            purchaseId,
            invoiceNo,
            item.key,
            item.amount.toFixed(2),
            `From Purchase PO #${invoiceNo}`,
            req.user?.id || null,
            req.user?.name || "Admin",
          ]
        );

        if (item.paidNow) {
          const year = new Date().getFullYear();
          const [lastPay]: any = await connection.query(
            "SELECT receipt_no FROM service_provider_payments WHERE receipt_no LIKE ? ORDER BY id DESC LIMIT 1",
            [`SPP-${year}-%`]
          );
          let seq = 1;
          if (lastPay?.[0]?.receipt_no) {
            const parts = String(lastPay[0].receipt_no).split("-");
            const n = parseInt(parts[parts.length - 1], 10);
            if (Number.isFinite(n) && n > 0) seq = n + 1;
          }
          const receiptNo = `SPP-${year}-${String(seq).padStart(4, "0")}-${Math.random()
            .toString(36)
            .slice(2, 4)
            .toUpperCase()}`;

          await connection.query(
            `INSERT INTO service_provider_payments
              (receipt_no, provider_id, payment_date, amount, payment_method, reference_no, notes, recorded_by, recorded_by_name)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              receiptNo,
              item.providerId,
              cleanDate,
              item.amount.toFixed(2),
              spMethod,
              invoiceNo,
              `Paid with Purchase PO #${invoiceNo} (${item.key})`,
              req.user?.id || null,
              req.user?.name || "Admin",
            ]
          );
        }

        affectedProviderIds.add(item.providerId);
      }

      for (const pid of affectedProviderIds) {
        const [billRows]: any = await connection.query(
          "SELECT COALESCE(SUM(amount), 0) AS totalBilled FROM service_provider_logs WHERE provider_id = ?",
          [pid]
        );
        const [payRows]: any = await connection.query(
          "SELECT COALESCE(SUM(amount), 0) AS totalPaid FROM service_provider_payments WHERE provider_id = ?",
          [pid]
        );
        const totalBilled = round2(Number(billRows?.[0]?.totalBilled) || 0);
        const totalPaid = round2(Number(payRows?.[0]?.totalPaid) || 0);
        const totalDue = round2(Math.max(0, totalBilled - totalPaid));
        await connection.query(
          "UPDATE service_providers SET total_billed = ?, total_paid = ?, total_due = ? WHERE id = ?",
          [totalBilled.toFixed(2), totalPaid.toFixed(2), totalDue.toFixed(2), pid]
        );
      }
    }

    await connection.commit();

    const [createdPo]: any = await pool.query("SELECT * FROM purchases WHERE id = ?", [purchaseId]);
    const [createdItems]: any = await pool.query(
      "SELECT * FROM purchase_items WHERE purchase_id = ? ORDER BY id ASC",
      [purchaseId]
    );
    const [createdPayments]: any = await pool.query(
      "SELECT * FROM supplier_payments WHERE purchase_id = ? ORDER BY id DESC",
      [purchaseId]
    );

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Completed Purchase ${invoiceNo}`,
        details: `Supplier: ${resolvedSupplier.name} — Total: ৳${netTotal.toFixed(2)}, Extra Costs: ৳${extraCostTotal.toFixed(2)}, Paid: ৳${finalPaid.toFixed(2)}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: `Purchase ${invoiceNo} created (Pending Receive). Click "Receive Stock" in Purchase History to add items to inventory.`,
      data: normalizePurchase(
        createdPo[0],
        (createdItems || []).map(normalizePurchaseItem),
        (createdPayments || []).map(normalizeSupplierPayment)
      ),
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("createPurchase Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to complete purchase",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

/**
 * PATCH /api/purchases/:id/settle-due
 * Settle due on a specific purchase invoice and log payment history.
 */
export const settlePurchaseDue = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseTables();

  const id = Number(req.params.id);
  const amount = round2(Number(req.body.amount) || 0);
  const { paymentMethod, paymentDate, referenceNo, notes } = req.body;

  if (!Number.isFinite(id) || amount <= 0) {
    res.status(400).json({
      success: false,
      message: "Valid purchase ID and payment amount (> 0) are required.",
    });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows]: any = await connection.query(
      "SELECT * FROM purchases WHERE id = ? FOR UPDATE",
      [id]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Purchase invoice not found." });
      return;
    }

    const po = rows[0];
    const currentDue = round2(Number(po.due_amount) || 0);
    if (currentDue <= 0) {
      await connection.rollback();
      res.status(400).json({ success: false, message: "This purchase is already fully paid." });
      return;
    }

    const netTotal = round2(Number(po.net_total) || 0);
    const currentPaid = round2(Number(po.paid_amount) || 0);
    const applied = round2(Math.min(currentDue, amount));
    const newPaid = round2(Math.min(netTotal, currentPaid + applied));
    const newDue = round2(Math.max(0, netTotal - newPaid));
    const newStatus: "paid" | "partial" | "due" =
      newDue <= 0 ? "paid" : newPaid > 0 ? "partial" : "due";

    const cleanMethod = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
      ? paymentMethod
      : po.payment_method || "cash";

    const cleanDate =
      paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(String(paymentDate))
        ? String(paymentDate)
        : new Date().toISOString().slice(0, 10);

    await connection.query(
      "UPDATE purchases SET paid_amount = ?, due_amount = ?, payment_status = ?, updated_at = NOW() WHERE id = ?",
      [newPaid.toFixed(2), newDue.toFixed(2), newStatus, id]
    );

    await connection.query(
      `INSERT INTO supplier_payments
        (supplier_id, purchase_id, invoice_no, payment_type, amount, payment_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
       VALUES (?, ?, ?, 'due_settlement', ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(po.supplier_id),
        id,
        po.invoice_no,
        applied.toFixed(2),
        cleanDate,
        cleanMethod,
        referenceNo ? String(referenceNo).trim() : null,
        notes ? String(notes).trim() : `Due settlement for ${po.invoice_no}`,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Settled Supplier Due on ${po.invoice_no}`,
        details: `Paid ৳${applied.toFixed(2)} to ${po.supplier_name} — Remaining Due: ৳${newDue.toFixed(2)}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({
      success: true,
      message: `Settled ৳${applied.toFixed(2)} on ${po.invoice_no}. Remaining due: ৳${newDue.toFixed(2)}.`,
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("settlePurchaseDue Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to settle purchase due",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

/**
 * POST /api/suppliers/:id/settle-due
 * Settles supplier dues FIFO across open purchase orders & logs every invoice settlement.
 */
export const settleSupplierDue = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseTables();

  const supplierId = Number(req.params.id);
  const { amount, paymentMethod, paymentDate, referenceNo, notes } = req.body;

  if (!Number.isFinite(supplierId)) {
    res.status(400).json({ success: false, message: "Invalid supplier ID" });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [supRows]: any = await connection.query(
      "SELECT * FROM suppliers WHERE id = ? LIMIT 1",
      [supplierId]
    );
    if (!supRows || supRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Supplier not found." });
      return;
    }

    const [openPos]: any = await connection.query(
      `SELECT * FROM purchases
       WHERE supplier_id = ? AND due_amount > 0
       ORDER BY purchase_date ASC, id ASC
       FOR UPDATE`,
      [supplierId]
    );

    if (!openPos || openPos.length === 0) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "This supplier has no open due invoices.",
      });
      return;
    }

    const totalOpenDue = round2(
      openPos.reduce((sum: number, p: any) => sum + (Number(p.due_amount) || 0), 0)
    );

    const requested =
      amount === undefined || amount === null || amount === ""
        ? totalOpenDue
        : round2(Number(amount) || 0);

    if (!Number.isFinite(requested) || requested <= 0) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Payment amount must be greater than 0.",
      });
      return;
    }

    const cleanMethod = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
      ? paymentMethod
      : "cash";

    const cleanDate =
      paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(String(paymentDate))
        ? String(paymentDate)
        : new Date().toISOString().slice(0, 10);

    let remaining = round2(Math.min(totalOpenDue, requested));
    const totalSettled = remaining;
    const allocations: Array<{
      purchaseId: number;
      invoiceNo: string;
      applied: number;
      newDue: number;
      newStatus: "paid" | "partial" | "due";
    }> = [];

    for (const po of openPos) {
      if (remaining <= 0) break;
      const poDue = round2(Number(po.due_amount) || 0);
      if (poDue <= 0) continue;

      const netTotal = round2(Number(po.net_total) || 0);
      const currentPaid = round2(Number(po.paid_amount) || 0);
      const apply = round2(Math.min(poDue, remaining));
      const newPaid = round2(Math.min(netTotal, currentPaid + apply));
      const newDue = round2(Math.max(0, netTotal - newPaid));
      const newStatus: "paid" | "partial" | "due" =
        newDue <= 0 ? "paid" : newPaid > 0 ? "partial" : "due";

      await connection.query(
        "UPDATE purchases SET paid_amount = ?, due_amount = ?, payment_status = ?, updated_at = NOW() WHERE id = ?",
        [newPaid.toFixed(2), newDue.toFixed(2), newStatus, Number(po.id)]
      );

      await connection.query(
        `INSERT INTO supplier_payments
          (supplier_id, purchase_id, invoice_no, payment_type, amount, payment_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
         VALUES (?, ?, ?, 'due_settlement', ?, ?, ?, ?, ?, ?, ?)`,
        [
          supplierId,
          Number(po.id),
          po.invoice_no,
          apply.toFixed(2),
          cleanDate,
          cleanMethod,
          referenceNo ? String(referenceNo).trim() : null,
          notes ? String(notes).trim() : `FIFO due settlement on ${po.invoice_no}`,
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );

      allocations.push({
        purchaseId: Number(po.id),
        invoiceNo: po.invoice_no,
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
        action: `Settled Supplier Due (${supRows[0].supplier_code})`,
        details: `${supRows[0].name} — Paid ৳${totalSettled.toFixed(2)} across ${allocations.length} PO(s): ${allocations.map((a) => `${a.invoiceNo} (৳${a.applied.toFixed(2)})`).join(", ")}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({
      success: true,
      message: `Settled ৳${totalSettled.toFixed(2)} across ${allocations.length} invoice(s).`,
      data: {
        totalSettled,
        remainingSupplierDue: round2(Math.max(0, totalOpenDue - totalSettled)),
        allocations,
      },
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("settleSupplierDue Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to settle supplier due",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

/**
 * PATCH /api/purchases/:id/receive
 * Marks a pending purchase order as Received and adds all item quantities into products.stock.
 */
export const receivePurchase = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseTables();
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ success: false, message: "Invalid purchase ID" });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [poRows]: any = await connection.query(
      "SELECT * FROM purchases WHERE id = ? FOR UPDATE",
      [id]
    );
    if (!poRows || poRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Purchase invoice not found." });
      return;
    }

    const po = poRows[0];
    if (po.receive_status === "received") {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: `Purchase #${po.invoice_no} has already been received into inventory.`,
      });
      return;
    }

    const [itemRows]: any = await connection.query(
      "SELECT product_id, product_title, quantity FROM purchase_items WHERE purchase_id = ?",
      [id]
    );

    let totalUnitsAdded = 0;
    for (const item of itemRows || []) {
      const qty = Math.floor(Number(item.quantity) || 0);
      if (item.product_id && qty > 0) {
        await connection.query(
          "UPDATE inventory_items SET stock = stock + ?, is_upcoming = 0 WHERE id = ?",
          [qty, Number(item.product_id)]
        );
        totalUnitsAdded += qty;
      }
    }

    await connection.query(
      `UPDATE purchases
       SET receive_status = 'received',
           received_at = NOW(),
           received_by = ?,
           received_by_name = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [req.user?.id || null, req.user?.name || "Admin", id]
    );

    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Received Stock (${po.invoice_no})`,
        details: `Added ${totalUnitsAdded} unit(s) from ${po.supplier_name} into inventory.`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    const [updatedRows]: any = await pool.query("SELECT * FROM purchases WHERE id = ?", [id]);
    const [items]: any = await pool.query(
      "SELECT * FROM purchase_items WHERE purchase_id = ? ORDER BY id ASC",
      [id]
    );
    const [payments]: any = await pool.query(
      "SELECT * FROM supplier_payments WHERE purchase_id = ? ORDER BY payment_date DESC, id DESC",
      [id]
    );

    res.json({
      success: true,
      message: `Received ${totalUnitsAdded} unit(s) from #${po.invoice_no} into inventory stock!`,
      data: normalizePurchase(
        updatedRows[0],
        (items || []).map(normalizePurchaseItem),
        (payments || []).map(normalizeSupplierPayment)
      ),
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("receivePurchase Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to receive purchase stock",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const deletePurchase = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseTables();
  const id = Number(req.params.id);
  const reverseStock = req.query.reverseStock !== "false";

  if (!Number.isFinite(id)) {
    res.status(400).json({ success: false, message: "Invalid purchase ID" });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [poRows]: any = await connection.query(
      "SELECT * FROM purchases WHERE id = ?",
      [id]
    );
    if (!poRows || poRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Purchase invoice not found" });
      return;
    }

    if (reverseStock && poRows[0].receive_status === "received") {
      const [itemRows]: any = await connection.query(
        "SELECT product_id, quantity FROM purchase_items WHERE purchase_id = ?",
        [id]
      );
      for (const item of itemRows || []) {
        if (item.product_id && Number(item.quantity) > 0) {
          await connection.query(
            "UPDATE inventory_items SET stock = GREATEST(stock - ?, 0) WHERE id = ?",
            [Number(item.quantity), Number(item.product_id)]
          );
        }
      }
    }

    // Remove any linked Service Provider logs & auto-payments created from this PO
    let affectedSpIds: number[] = [];
    try {
      await ensureServiceProviderTables();
      const [spLogRows]: any = await connection.query(
        "SELECT DISTINCT provider_id FROM service_provider_logs WHERE purchase_id = ?",
        [id]
      );
      affectedSpIds = (spLogRows || []).map((r: any) => Number(r.provider_id));
      if (affectedSpIds.length > 0) {
        await connection.query(
          "DELETE FROM service_provider_logs WHERE purchase_id = ?",
          [id]
        );
        await connection.query(
          "DELETE FROM service_provider_payments WHERE reference_no = ? AND notes LIKE ?",
          [poRows[0].invoice_no, `Paid with Purchase PO #${poRows[0].invoice_no}%`]
        );
        for (const pid of affectedSpIds) {
          const [billRows]: any = await connection.query(
            "SELECT COALESCE(SUM(amount), 0) AS totalBilled FROM service_provider_logs WHERE provider_id = ?",
            [pid]
          );
          const [payRows]: any = await connection.query(
            "SELECT COALESCE(SUM(amount), 0) AS totalPaid FROM service_provider_payments WHERE provider_id = ?",
            [pid]
          );
          const totalBilled = round2(Number(billRows?.[0]?.totalBilled) || 0);
          const totalPaid = round2(Number(payRows?.[0]?.totalPaid) || 0);
          const totalDue = round2(Math.max(0, totalBilled - totalPaid));
          await connection.query(
            "UPDATE service_providers SET total_billed = ?, total_paid = ?, total_due = ? WHERE id = ?",
            [totalBilled.toFixed(2), totalPaid.toFixed(2), totalDue.toFixed(2), pid]
          );
        }
      }
    } catch (_) {}

    // Restore any advance that was applied to this PO
    await connection.query("DELETE FROM supplier_advances WHERE applied_purchase_id = ?", [id]);
    await connection.query("DELETE FROM supplier_payments WHERE purchase_id = ?", [id]);
    await connection.query("DELETE FROM purchase_items WHERE purchase_id = ?", [id]);
    await connection.query("DELETE FROM purchases WHERE id = ?", [id]);
    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Deleted Purchase ${poRows[0].invoice_no}`,
        details: `Reverse stock: ${reverseStock ? "Yes" : "No"}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({ success: true, message: "Purchase invoice deleted successfully." });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("deletePurchase Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete purchase",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

// ==========================================
// SUPPLIER ADVANCES CRUD
// ==========================================

export const createSupplierAdvance = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseTables();
  const supplierId = Number(req.params.id);
  if (!Number.isFinite(supplierId)) {
    res.status(400).json({ success: false, message: "Invalid supplier ID" });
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
    const [supRows]: any = await connection.query(
      "SELECT id, name FROM suppliers WHERE id = ? LIMIT 1",
      [supplierId]
    );
    if (!supRows || supRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Supplier not found." });
      return;
    }

    const advanceNo = await generateSupplierAdvanceNo(connection);
    const [result]: any = await connection.query(
      `INSERT INTO supplier_advances
        (advance_no, supplier_id, entry_type, amount, advance_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
       VALUES (?, ?, 'deposit', ?, ?, ?, ?, ?, ?, ?)`,
      [
        advanceNo,
        supplierId,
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
      "SELECT * FROM supplier_advances WHERE id = ? LIMIT 1",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: `Advance #${advanceNo} of ৳${amount.toLocaleString("en-BD")} recorded for ${supRows[0].name}.`,
      data: normalizeSupplierAdvance(created[0]),
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("createSupplierAdvance Error:", error);
    res.status(500).json({ success: false, message: "Failed to save advance", error: error.message });
  } finally {
    connection.release();
  }
};

export const updateSupplierAdvance = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseTables();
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
      "SELECT * FROM supplier_advances WHERE id = ? FOR UPDATE",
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
        message: "Applied advance entries are linked to Purchase Orders and cannot be edited directly.",
      });
      return;
    }

    const [balRows]: any = await connection.query(
      `SELECT
        COALESCE(SUM(CASE WHEN entry_type = 'deposit' AND id != ? THEN amount ELSE 0 END), 0) AS otherDeposits,
        COALESCE(SUM(CASE WHEN entry_type = 'applied' THEN amount ELSE 0 END), 0) AS used
       FROM supplier_advances WHERE supplier_id = ? FOR UPDATE`,
      [advanceId, Number(existing.supplier_id)]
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
      `UPDATE supplier_advances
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
      "SELECT * FROM supplier_advances WHERE id = ? LIMIT 1",
      [advanceId]
    );
    res.json({
      success: true,
      message: `Advance #${existing.advance_no} updated.`,
      data: normalizeSupplierAdvance(updated[0]),
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("updateSupplierAdvance Error:", error);
    res.status(500).json({ success: false, message: "Failed to update advance", error: error.message });
  } finally {
    connection.release();
  }
};

export const deleteSupplierAdvance = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseTables();
  const advanceId = Number(req.params.advanceId);
  if (!Number.isFinite(advanceId)) {
    res.status(400).json({ success: false, message: "Invalid advance ID" });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows]: any = await connection.query(
      "SELECT * FROM supplier_advances WHERE id = ? FOR UPDATE",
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
        message: "Applied advance entries are linked to Purchase Orders. Delete the Purchase Order to restore it.",
      });
      return;
    }

    const [balRows]: any = await connection.query(
      `SELECT
        COALESCE(SUM(CASE WHEN entry_type = 'deposit' AND id != ? THEN amount ELSE 0 END), 0) AS otherDeposits,
        COALESCE(SUM(CASE WHEN entry_type = 'applied' THEN amount ELSE 0 END), 0) AS used
       FROM supplier_advances WHERE supplier_id = ? FOR UPDATE`,
      [advanceId, Number(existing.supplier_id)]
    );
    const otherDeposits = round2(Number(balRows?.[0]?.otherDeposits) || 0);
    const used = round2(Number(balRows?.[0]?.used) || 0);
    if (otherDeposits < used - 0.005) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: `Cannot delete because ৳${used.toLocaleString("en-BD")} of this supplier's advance has already been applied to Purchase Orders.`,
      });
      return;
    }

    await connection.query("DELETE FROM supplier_advances WHERE id = ?", [advanceId]);
    await connection.commit();
    res.json({ success: true, message: `Advance #${existing.advance_no} deleted.` });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: "Failed to delete advance", error: error.message });
  } finally {
    connection.release();
  }
};
