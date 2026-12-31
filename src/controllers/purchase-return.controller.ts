import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { db, pool } from "../db/index.js";
import { activityLogs } from "../db/schema.js";
import { ensurePurchaseTables } from "./purchase.controller.js";

let tablesInitialized = false;

const ALLOWED_METHODS = [
  "cash",
  "bank_transfer",
  "mobile_banking",
  "card",
  "check",
  "other",
] as const;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export const ensurePurchaseReturnTables = async (): Promise<void> => {
  if (tablesInitialized) return;

  try {
    await ensurePurchaseTables();

    await pool.query(`
      CREATE TABLE IF NOT EXISTS purchase_returns (
        id INT AUTO_INCREMENT PRIMARY KEY,
        return_no VARCHAR(50) NOT NULL UNIQUE,
        purchase_id INT NOT NULL,
        invoice_no VARCHAR(50) NOT NULL,
        supplier_id INT NULL,
        supplier_code VARCHAR(50) NULL,
        supplier_name VARCHAR(191) NOT NULL,
        supplier_phone VARCHAR(50) NULL,
        return_date VARCHAR(20) NOT NULL,
        total_return_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        due_reduced DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        refund_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        refund_collected DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        refund_due DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        refund_status ENUM('none', 'pending', 'partial', 'collected') NOT NULL DEFAULT 'none',
        refund_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        po_net_before DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        po_net_after DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        po_due_before DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        po_due_after DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        reason VARCHAR(191) NOT NULL DEFAULT 'Damaged',
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_pr_purchase (purchase_id),
        INDEX idx_pr_supplier (supplier_id),
        INDEX idx_pr_date (return_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS purchase_return_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        return_id INT NOT NULL,
        purchase_item_id INT NULL,
        product_id INT NULL,
        product_title VARCHAR(191) NOT NULL,
        product_sku VARCHAR(100) NULL,
        unit_cost DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        quantity INT NOT NULL DEFAULT 1,
        line_total DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        reason VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_pri_return (return_id),
        INDEX idx_pri_po_item (purchase_item_id),
        CONSTRAINT fk_pri_return_id FOREIGN KEY (return_id) REFERENCES purchase_returns(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Create refund collection history table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS return_refund_collections (
        id INT AUTO_INCREMENT PRIMARY KEY,
        return_id INT NOT NULL,
        return_no VARCHAR(50) NOT NULL,
        supplier_id INT NULL,
        amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        collection_date VARCHAR(20) NOT NULL,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        reference_no VARCHAR(100) NULL,
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_rrc_return (return_id),
        INDEX idx_rrc_supplier (supplier_id),
        INDEX idx_rrc_date (collection_date),
        CONSTRAINT fk_rrc_return_id FOREIGN KEY (return_id) REFERENCES purchase_returns(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Safely migrate refund columns on existing purchase_returns rows
    try {
      const dbName = process.env.DB_NAME || "solvex_db";
      const [cols]: any = await pool.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'purchase_returns'`,
        [dbName]
      );
      const colNames = new Set((cols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));
      if (!colNames.has("refund_collected")) {
        await pool.query(
          "ALTER TABLE purchase_returns ADD COLUMN refund_collected DECIMAL(12, 2) NOT NULL DEFAULT 0.00"
        );
      }
      if (!colNames.has("refund_due")) {
        await pool.query(
          "ALTER TABLE purchase_returns ADD COLUMN refund_due DECIMAL(12, 2) NOT NULL DEFAULT 0.00"
        );
      }
      if (!colNames.has("refund_status")) {
        await pool.query(
          "ALTER TABLE purchase_returns ADD COLUMN refund_status ENUM('none', 'pending', 'partial', 'collected') NOT NULL DEFAULT 'none'"
        );
      }
      // For any legacy rows with refund_amount > 0 and refund_status='none', mark as pending refund_due
      await pool.query(`
        UPDATE purchase_returns
        SET refund_due = refund_amount - refund_collected,
            refund_status = CASE
              WHEN refund_amount <= 0 THEN 'none'
              WHEN refund_collected >= refund_amount THEN 'collected'
              WHEN refund_collected > 0 THEN 'partial'
              ELSE 'pending'
            END
        WHERE refund_amount > 0 AND refund_status = 'none'
      `);
    } catch (migErr: any) {
      console.warn("Purchase return refund columns migration warning:", migErr?.message);
    }

    // Safely widen supplier_payments.payment_type enum to include 'purchase_return'
    try {
      await pool.query(`
        ALTER TABLE supplier_payments
        MODIFY COLUMN payment_type ENUM('initial', 'due_settlement', 'purchase_return') NOT NULL DEFAULT 'due_settlement'
      `);
    } catch (enumErr: any) {
      console.warn("Could not alter supplier_payments.payment_type:", enumErr?.message);
    }

    tablesInitialized = true;
  } catch (err) {
    console.error("ensurePurchaseReturnTables Error:", err);
  }
};

const generateReturnNo = async (executor: {
  query: (sql: string, params?: any[]) => Promise<any>;
}): Promise<string> => {
  const year = new Date().getFullYear();
  const pattern = `PR-${year}-%`;
  const [rows]: any = await executor.query(
    `SELECT return_no FROM purchase_returns WHERE return_no LIKE ? ORDER BY id DESC LIMIT 1`,
    [pattern]
  );

  let nextSeq = 1;
  if (rows && rows.length > 0 && rows[0].return_no) {
    const parts = String(rows[0].return_no).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(last) && last > 0) nextSeq = last + 1;
  }

  let candidate = `PR-${year}-${String(nextSeq).padStart(4, "0")}`;
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      "SELECT id FROM purchase_returns WHERE return_no = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `PR-${year}-${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const normalizeReturnItem = (row: any) => ({
  id: Number(row.id),
  returnId: Number(row.return_id),
  purchaseItemId: row.purchase_item_id ? Number(row.purchase_item_id) : null,
  productId: row.product_id ? Number(row.product_id) : null,
  productTitle: row.product_title,
  productSku: row.product_sku || null,
  unitCost: Number(row.unit_cost) || 0,
  quantity: Number(row.quantity) || 1,
  lineTotal: Number(row.line_total) || 0,
  reason: row.reason || null,
});

const normalizeRefundCollection = (row: any) => ({
  id: Number(row.id),
  returnId: Number(row.return_id),
  returnNo: row.return_no,
  supplierId: row.supplier_id ? Number(row.supplier_id) : null,
  amount: Number(row.amount) || 0,
  collectionDate: row.collection_date,
  paymentMethod: row.payment_method || "cash",
  referenceNo: row.reference_no || null,
  notes: row.notes || null,
  recordedBy: row.recorded_by ? Number(row.recorded_by) : null,
  recordedByName: row.recorded_by_name || null,
  createdAt: row.created_at,
});

const normalizeReturn = (row: any, items: any[] = [], refundCollections: any[] = []) => ({
  id: Number(row.id),
  returnNo: row.return_no,
  purchaseId: Number(row.purchase_id),
  invoiceNo: row.invoice_no,
  supplierId: row.supplier_id ? Number(row.supplier_id) : null,
  supplierCode: row.supplier_code || null,
  supplierName: row.supplier_name,
  supplierPhone: row.supplier_phone || null,
  returnDate: row.return_date,
  totalReturnAmount: Number(row.total_return_amount) || 0,
  dueReduced: Number(row.due_reduced) || 0,
  refundAmount: Number(row.refund_amount) || 0,
  refundCollected: Number(row.refund_collected) || 0,
  refundDue: Number(row.refund_due) || 0,
  refundStatus: (row.refund_status || "none") as "none" | "pending" | "partial" | "collected",
  refundMethod: row.refund_method || "cash",
  poNetBefore: Number(row.po_net_before) || 0,
  poNetAfter: Number(row.po_net_after) || 0,
  poDueBefore: Number(row.po_due_before) || 0,
  poDueAfter: Number(row.po_due_after) || 0,
  reason: row.reason || "Damaged",
  notes: row.notes || null,
  recordedBy: row.recorded_by ? Number(row.recorded_by) : null,
  recordedByName: row.recorded_by_name || null,
  createdAt: row.created_at,
  items,
  refundCollections,
});

/**
 * GET /api/purchase-returns/lookup?q=PO-2026-0001
 * Searches Purchase Orders by PO number, supplier ref #, supplier name, or phone.
 * Returns full PO details including already-returned & remaining returnable qty per line!
 */
export const lookupPurchaseForReturn = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseReturnTables();

    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const exactId = req.query.purchaseId ? Number(req.query.purchaseId) : null;

    let poRows: any[] = [];
    if (exactId && Number.isFinite(exactId)) {
      const [rows]: any = await pool.query(
        "SELECT * FROM purchases WHERE id = ? LIMIT 1",
        [exactId]
      );
      poRows = rows || [];
    } else if (q) {
      const cleanQ = q.replace(/^#/, "");
      const like = `%${cleanQ}%`;
      const [rows]: any = await pool.query(
        `SELECT * FROM purchases
         WHERE invoice_no LIKE ? OR supplier_ref_no LIKE ? OR supplier_name LIKE ? OR supplier_phone LIKE ? OR supplier_code LIKE ?
         ORDER BY id DESC
         LIMIT 15`,
        [like, like, like, like, like]
      );
      poRows = rows || [];
    } else {
      const [rows]: any = await pool.query(
        "SELECT * FROM purchases ORDER BY id DESC LIMIT 12"
      );
      poRows = rows || [];
    }

    if (poRows.length === 0) {
      res.json({ success: true, data: [] });
      return;
    }

    const poIds = poRows.map((p) => Number(p.id));
    const [itemRows]: any = await pool.query(
      "SELECT * FROM purchase_items WHERE purchase_id IN (?) ORDER BY id ASC",
      [poIds]
    );

    // Sum already returned quantities per purchase_item_id
    const [returnedRows]: any = await pool.query(
      `SELECT pri.purchase_item_id, COALESCE(SUM(pri.quantity), 0) AS returned_qty
       FROM purchase_return_items pri
       INNER JOIN purchase_returns pr ON pr.id = pri.return_id
       WHERE pr.purchase_id IN (?) AND pri.purchase_item_id IS NOT NULL
       GROUP BY pri.purchase_item_id`,
      [poIds]
    );

    const returnedMap = new Map<number, number>();
    for (const r of returnedRows || []) {
      returnedMap.set(Number(r.purchase_item_id), Number(r.returned_qty) || 0);
    }

    // Load prior return summaries per PO
    const [priorReturns]: any = await pool.query(
      `SELECT id, return_no, purchase_id, return_date, total_return_amount, due_reduced, refund_amount, reason
       FROM purchase_returns
       WHERE purchase_id IN (?)
       ORDER BY id DESC`,
      [poIds]
    );
    const returnsByPo: Record<number, any[]> = {};
    for (const pr of priorReturns || []) {
      const pid = Number(pr.purchase_id);
      if (!returnsByPo[pid]) returnsByPo[pid] = [];
      returnsByPo[pid].push({
        id: Number(pr.id),
        returnNo: pr.return_no,
        returnDate: pr.return_date,
        totalReturnAmount: Number(pr.total_return_amount) || 0,
        dueReduced: Number(pr.due_reduced) || 0,
        refundAmount: Number(pr.refund_amount) || 0,
        reason: pr.reason,
      });
    }

    const itemsByPo: Record<number, any[]> = {};
    for (const item of itemRows || []) {
      const pid = Number(item.purchase_id);
      const itemId = Number(item.id);
      const boughtQty = Number(item.quantity) || 0;
      const alreadyReturned = returnedMap.get(itemId) || 0;
      const returnableQty = Math.max(0, boughtQty - alreadyReturned);
      const lineTotal = Number(item.line_total) || 0;
      const effectiveUnitCost = boughtQty > 0 ? round2(lineTotal / boughtQty) : Number(item.unit_purchase_price) || 0;

      if (!itemsByPo[pid]) itemsByPo[pid] = [];
      itemsByPo[pid].push({
        id: itemId,
        productId: item.product_id ? Number(item.product_id) : null,
        productTitle: item.product_title,
        productSku: item.product_sku || null,
        productCategory: item.product_category || null,
        unitPurchasePrice: Number(item.unit_purchase_price) || 0,
        effectiveUnitCost,
        quantity: boughtQty,
        returnedQty: alreadyReturned,
        returnableQty,
        lineTotal,
      });
    }

    const data = poRows.map((po) => {
      const pid = Number(po.id);
      const items = itemsByPo[pid] || [];
      const totalReturnableUnits = items.reduce((s, i) => s + i.returnableQty, 0);
      return {
        id: pid,
        invoiceNo: po.invoice_no,
        supplierRefNo: po.supplier_ref_no || null,
        supplierId: po.supplier_id ? Number(po.supplier_id) : null,
        supplierCode: po.supplier_code || null,
        supplierName: po.supplier_name,
        supplierCompany: po.supplier_company || null,
        supplierPhone: po.supplier_phone || null,
        purchaseDate: po.purchase_date,
        itemsGrossTotal: Number(po.items_gross_total) || 0,
        extraCostTotal: Number(po.extra_cost_total) || 0,
        netTotal: Number(po.net_total) || 0,
        paidAmount: Number(po.paid_amount) || 0,
        dueAmount: Number(po.due_amount) || 0,
        paymentMethod: po.payment_method || "cash",
        paymentStatus: po.payment_status || "paid",
        receiveStatus: po.receive_status || "received",
        totalReturnableUnits,
        items,
        priorReturns: returnsByPo[pid] || [],
      };
    });

    res.json({ success: true, data });
  } catch (error: any) {
    console.error("lookupPurchaseForReturn Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to lookup purchase order",
      error: error.message,
    });
  }
};

/**
 * GET /api/purchase-returns
 * Full return history with search, date range, and summary KPIs.
 */
export const getPurchaseReturns = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePurchaseReturnTables();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";
    const supplierId = req.query.supplierId ? Number(req.query.supplierId) : null;

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(return_no LIKE ? OR invoice_no LIKE ? OR supplier_name LIKE ? OR supplier_phone LIKE ? OR supplier_code LIKE ? OR reason LIKE ? OR notes LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like, like, like);
    }

    if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      whereClauses.push("return_date >= ?");
      params.push(startDate);
    }

    if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      whereClauses.push("return_date <= ?");
      params.push(endDate);
    }

    if (supplierId && Number.isFinite(supplierId)) {
      whereClauses.push("supplier_id = ?");
      params.push(supplierId);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `SELECT * FROM purchase_returns ${whereSql} ORDER BY return_date DESC, id DESC`,
      params
    );

    const returnIds = (rows || []).map((r: any) => Number(r.id));
    const itemsByReturnId: Record<number, any[]> = {};
    const collectionsByReturnId: Record<number, any[]> = {};

    if (returnIds.length > 0) {
      const [itemRows]: any = await pool.query(
        "SELECT * FROM purchase_return_items WHERE return_id IN (?) ORDER BY id ASC",
        [returnIds]
      );
      for (const item of itemRows || []) {
        const rid = Number(item.return_id);
        if (!itemsByReturnId[rid]) itemsByReturnId[rid] = [];
        itemsByReturnId[rid].push(normalizeReturnItem(item));
      }

      const [colRows]: any = await pool.query(
        "SELECT * FROM return_refund_collections WHERE return_id IN (?) ORDER BY collection_date DESC, id DESC",
        [returnIds]
      );
      for (const c of colRows || []) {
        const rid = Number(c.return_id);
        if (!collectionsByReturnId[rid]) collectionsByReturnId[rid] = [];
        collectionsByReturnId[rid].push(normalizeRefundCollection(c));
      }
    }

    const [statsRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalReturns,
        COALESCE(SUM(total_return_amount), 0) AS totalReturnValue,
        COALESCE(SUM(due_reduced), 0) AS totalDueReduced,
        COALESCE(SUM(refund_amount), 0) AS totalRefunded,
        COALESCE(SUM(refund_collected), 0) AS totalRefundCollected,
        COALESCE(SUM(refund_due), 0) AS totalRefundDue,
        SUM(CASE WHEN refund_due > 0 THEN 1 ELSE 0 END) AS pendingRefundCount
      FROM purchase_returns
    `);
    const s = statsRows?.[0] || {};

    res.json({
      success: true,
      data: (rows || []).map((row: any) =>
        normalizeReturn(
          row,
          itemsByReturnId[Number(row.id)] || [],
          collectionsByReturnId[Number(row.id)] || []
        )
      ),
      stats: {
        totalReturns: Number(s.totalReturns) || 0,
        totalReturnValue: Number(s.totalReturnValue) || 0,
        totalDueReduced: Number(s.totalDueReduced) || 0,
        totalRefunded: Number(s.totalRefunded) || 0,
        totalRefundCollected: Number(s.totalRefundCollected) || 0,
        totalRefundDue: Number(s.totalRefundDue) || 0,
        pendingRefundCount: Number(s.pendingRefundCount) || 0,
      },
    });
  } catch (error: any) {
    console.error("getPurchaseReturns Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load purchase return history",
      error: error.message,
    });
  }
};

/**
 * POST /api/purchase-returns
 * Atomic transaction:
 * 1. Validates returnable qty per PO item
 * 2. Decrements product stock
 * 3. Automatically recalculates PO net_total, due_amount, paid_amount, payment_status
 * 4. Logs adjustment entry in supplier_payments explaining why bill/due decreased
 * 5. Inserts purchase_returns + purchase_return_items
 */
export const createPurchaseReturn = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseReturnTables();

  const { purchaseId, returnDate, items, refundMethod, refundCollectedNow, reason, notes } = req.body;

  if (!purchaseId || !Number.isFinite(Number(purchaseId))) {
    res.status(400).json({ success: false, message: "Valid Purchase Order ID is required." });
    return;
  }

  if (!Array.isArray(items) || items.length === 0) {
    res.status(400).json({
      success: false,
      message: "Select at least one item to return.",
    });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [poRows]: any = await connection.query(
      "SELECT * FROM purchases WHERE id = ? FOR UPDATE",
      [Number(purchaseId)]
    );
    if (!poRows || poRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Purchase Order not found." });
      return;
    }
    const po = poRows[0];

    if (po.receive_status === "pending") {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: `PO #${po.invoice_no} has not been received into inventory yet. Please click "Receive Stock" in Purchase History first.`,
      });
      return;
    }

    const [poItems]: any = await connection.query(
      "SELECT * FROM purchase_items WHERE purchase_id = ? FOR UPDATE",
      [Number(purchaseId)]
    );
    const poItemMap = new Map<number, any>();
    for (const pi of poItems || []) {
      poItemMap.set(Number(pi.id), pi);
    }

    // Already returned qty per purchase_item_id
    const [returnedRows]: any = await connection.query(
      `SELECT pri.purchase_item_id, COALESCE(SUM(pri.quantity), 0) AS returned_qty
       FROM purchase_return_items pri
       INNER JOIN purchase_returns pr ON pr.id = pri.return_id
       WHERE pr.purchase_id = ? AND pri.purchase_item_id IS NOT NULL
       GROUP BY pri.purchase_item_id`,
      [Number(purchaseId)]
    );
    const returnedMap = new Map<number, number>();
    for (const r of returnedRows || []) {
      returnedMap.set(Number(r.purchase_item_id), Number(r.returned_qty) || 0);
    }

    let totalReturnAmount = 0;
    const computedItems: Array<{
      purchaseItemId: number;
      productId: number | null;
      productTitle: string;
      productSku: string | null;
      unitCost: number;
      quantity: number;
      lineTotal: number;
      reason: string | null;
    }> = [];

    for (const raw of items) {
      const poItemId = Number(raw.purchaseItemId);
      const qty = Math.floor(Number(raw.quantity) || 0);
      if (qty <= 0) continue;

      const poItem = poItemMap.get(poItemId);
      if (!poItem) {
        await connection.rollback();
        res.status(404).json({
          success: false,
          message: `Purchase item #${poItemId} not found in PO #${po.invoice_no}.`,
        });
        return;
      }

      const boughtQty = Number(poItem.quantity) || 0;
      const alreadyReturned = returnedMap.get(poItemId) || 0;
      const returnable = Math.max(0, boughtQty - alreadyReturned);

      if (qty > returnable) {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: `Cannot return ${qty} of "${poItem.product_title}". Returnable quantity: ${returnable}.`,
        });
        return;
      }

      const effectiveUnitCost =
        boughtQty > 0
          ? round2((Number(poItem.line_total) || 0) / boughtQty)
          : round2(Number(poItem.unit_purchase_price) || 0);
      const lineTotal = round2(effectiveUnitCost * qty);
      totalReturnAmount = round2(totalReturnAmount + lineTotal);

      // Decrement accounting inventory stock (separate from main panel products)
      if (poItem.product_id) {
        await connection.query(
          "UPDATE inventory_items SET stock = GREATEST(stock - ?, 0) WHERE id = ?",
          [qty, Number(poItem.product_id)]
        );
      }

      // Also decrement remaining_qty in the matching FIFO batch for this purchase item
      const [batchRows]: any = await connection.query(
        "SELECT id, remaining_qty FROM inventory_batches WHERE purchase_item_id = ? LIMIT 1 FOR UPDATE",
        [poItemId]
      );
      if (batchRows && batchRows.length > 0) {
        const b = batchRows[0];
        const nextRem = Math.max(0, (Number(b.remaining_qty) || 0) - qty);
        await connection.query(
          "UPDATE inventory_batches SET remaining_qty = ?, status = ? WHERE id = ?",
          [nextRem, nextRem <= 0 ? "exhausted" : "active", Number(b.id)]
        );
      }

      computedItems.push({
        purchaseItemId: poItemId,
        productId: poItem.product_id ? Number(poItem.product_id) : null,
        productTitle: poItem.product_title,
        productSku: poItem.product_sku || null,
        unitCost: effectiveUnitCost,
        quantity: qty,
        lineTotal,
        reason: raw.reason ? String(raw.reason).trim() : null,
      });
    }

    if (computedItems.length === 0 || totalReturnAmount <= 0) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "Please enter a return quantity of at least 1 for at least one item.",
      });
      return;
    }

    // Automatic financial reconciliation on the Purchase Order
    const poNetBefore = round2(Number(po.net_total) || 0);
    const poPaidBefore = round2(Number(po.paid_amount) || 0);
    const poDueBefore = round2(Number(po.due_amount) || 0);

    // Cap effective financial reduction to PO net_total
    const effectiveAdjustment = round2(Math.min(poNetBefore, totalReturnAmount));
    // 1st priority: reduce supplier due
    const dueReduced = round2(Math.min(poDueBefore, effectiveAdjustment));
    // Any remaining value above due becomes refund / credit back from supplier
    const refundAmount = round2(Math.max(0, effectiveAdjustment - dueReduced));

    const poNetAfter = round2(Math.max(0, poNetBefore - effectiveAdjustment));
    const poDueAfter = round2(Math.max(0, poDueBefore - dueReduced));
    const poPaidAfter = round2(Math.max(0, poPaidBefore - refundAmount));
    const newStatus: "paid" | "partial" | "due" =
      poDueAfter <= 0 ? "paid" : poPaidAfter > 0 ? "partial" : "due";

    const returnNo = await generateReturnNo(connection);
    const cleanDate =
      returnDate && /^\d{4}-\d{2}-\d{2}$/.test(String(returnDate))
        ? String(returnDate)
        : new Date().toISOString().slice(0, 10);
    const cleanMethod = (ALLOWED_METHODS as readonly string[]).includes(refundMethod)
      ? refundMethod
      : "cash";
    const cleanReason = String(reason || "Damaged").trim() || "Damaged";

    // Update Purchase Order automatically
    await connection.query(
      `UPDATE purchases
       SET net_total = ?, paid_amount = ?, due_amount = ?, payment_status = ?, updated_at = NOW()
       WHERE id = ?`,
      [poNetAfter.toFixed(2), poPaidAfter.toFixed(2), poDueAfter.toFixed(2), newStatus, Number(po.id)]
    );

    // Refund receivable tracking: either collected immediately or kept as refund due to collect later
    const collectedNowBool = Boolean(refundCollectedNow);
    const refundCollected = refundAmount > 0 && collectedNowBool ? refundAmount : 0;
    const refundDue = refundAmount > 0 ? round2(Math.max(0, refundAmount - refundCollected)) : 0;
    const refundStatus: "none" | "pending" | "partial" | "collected" =
      refundAmount <= 0
        ? "none"
        : refundDue <= 0
        ? "collected"
        : refundCollected > 0
        ? "partial"
        : "pending";

    // Create Purchase Return record
    const [retRes]: any = await connection.query(
      `INSERT INTO purchase_returns
        (return_no, purchase_id, invoice_no, supplier_id, supplier_code, supplier_name, supplier_phone,
         return_date, total_return_amount, due_reduced, refund_amount, refund_collected, refund_due, refund_status, refund_method,
         po_net_before, po_net_after, po_due_before, po_due_after,
         reason, notes, recorded_by, recorded_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        returnNo,
        Number(po.id),
        po.invoice_no,
        po.supplier_id ? Number(po.supplier_id) : null,
        po.supplier_code || null,
        po.supplier_name,
        po.supplier_phone || null,
        cleanDate,
        totalReturnAmount.toFixed(2),
        dueReduced.toFixed(2),
        refundAmount.toFixed(2),
        refundCollected.toFixed(2),
        refundDue.toFixed(2),
        refundStatus,
        cleanMethod,
        poNetBefore.toFixed(2),
        poNetAfter.toFixed(2),
        poDueBefore.toFixed(2),
        poDueAfter.toFixed(2),
        cleanReason,
        notes ? String(notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const returnId = Number(retRes.insertId);

    // Log initial refund collection if collected immediately
    if (refundCollected > 0) {
      await connection.query(
        `INSERT INTO return_refund_collections
          (return_id, return_no, supplier_id, amount, collection_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          returnId,
          returnNo,
          po.supplier_id ? Number(po.supplier_id) : null,
          refundCollected.toFixed(2),
          cleanDate,
          cleanMethod,
          returnNo,
          `Refund collected immediately upon return #${returnNo}`,
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );
    }

    for (const item of computedItems) {
      await connection.query(
        `INSERT INTO purchase_return_items
          (return_id, purchase_item_id, product_id, product_title, product_sku, unit_cost, quantity, line_total, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          returnId,
          item.purchaseItemId,
          item.productId,
          item.productTitle,
          item.productSku,
          item.unitCost.toFixed(2),
          item.quantity,
          item.lineTotal.toFixed(2),
          item.reason || cleanReason,
        ]
      );
    }

    // Log transparent adjustment explanation in supplier_payments so ledger clearly shows WHY bill/due dropped
    if (po.supplier_id) {
      const explanationParts = [
        `Auto-adjustment from Purchase Return #${returnNo} (${cleanReason}).`,
        dueReduced > 0 ? `Due reduced: -৳${dueReduced.toFixed(2)}.` : "",
        refundAmount > 0 ? `Supplier refund/credit: ৳${refundAmount.toFixed(2)}.` : "",
        notes ? `Note: ${String(notes).trim()}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      await connection.query(
        `INSERT INTO supplier_payments
          (supplier_id, purchase_id, invoice_no, payment_type, amount, payment_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
         VALUES (?, ?, ?, 'purchase_return', ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(po.supplier_id),
          Number(po.id),
          po.invoice_no,
          effectiveAdjustment.toFixed(2),
          cleanDate,
          cleanMethod,
          returnNo,
          explanationParts,
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );
    }

    await connection.commit();

    const [createdRet]: any = await pool.query(
      "SELECT * FROM purchase_returns WHERE id = ?",
      [returnId]
    );
    const [createdItems]: any = await pool.query(
      "SELECT * FROM purchase_return_items WHERE return_id = ? ORDER BY id ASC",
      [returnId]
    );
    const [createdCollections]: any = await pool.query(
      "SELECT * FROM return_refund_collections WHERE return_id = ? ORDER BY collection_date DESC, id DESC",
      [returnId]
    );

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Purchase Return ${returnNo} (${po.invoice_no})`,
        details: `Returned ৳${totalReturnAmount.toFixed(2)} — Due reduced: ৳${dueReduced.toFixed(2)}, Refund/Credit: ৳${refundAmount.toFixed(2)} (${cleanReason})`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: `Return #${returnNo} processed! Due reduced by ৳${dueReduced.toFixed(2)}${
        refundAmount > 0 ? `, Refund/Credit ৳${refundAmount.toFixed(2)}` : ""
      }.`,
      data: normalizeReturn(
        createdRet[0],
        (createdItems || []).map(normalizeReturnItem),
        (createdCollections || []).map(normalizeRefundCollection)
      ),
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("createPurchaseReturn Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to process purchase return",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

/**
 * POST /api/purchase-returns/:id/collect-refund
 * Collects refund money owed by supplier from a purchase return and saves full collection history.
 */
export const collectReturnRefund = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensurePurchaseReturnTables();

  const returnId = Number(req.params.id);
  const amount = round2(Number(req.body.amount) || 0);
  const { paymentMethod, collectionDate, referenceNo, notes } = req.body;

  if (!Number.isFinite(returnId) || amount <= 0) {
    res.status(400).json({
      success: false,
      message: "Valid return ID and collection amount (> 0) are required.",
    });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows]: any = await connection.query(
      "SELECT * FROM purchase_returns WHERE id = ? FOR UPDATE",
      [returnId]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Purchase return not found." });
      return;
    }

    const ret = rows[0];
    const refundAmount = round2(Number(ret.refund_amount) || 0);
    const currentCollected = round2(Number(ret.refund_collected) || 0);
    const currentDue = round2(Number(ret.refund_due) || 0);

    if (currentDue <= 0) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "No pending refund due left on this return.",
      });
      return;
    }

    const applied = round2(Math.min(currentDue, amount));
    const newCollected = round2(Math.min(refundAmount, currentCollected + applied));
    const newDue = round2(Math.max(0, refundAmount - newCollected));
    const newStatus: "none" | "pending" | "partial" | "collected" =
      newDue <= 0 ? "collected" : newCollected > 0 ? "partial" : "pending";

    const cleanMethod = (ALLOWED_METHODS as readonly string[]).includes(paymentMethod)
      ? paymentMethod
      : ret.refund_method || "cash";
    const cleanDate =
      collectionDate && /^\d{4}-\d{2}-\d{2}$/.test(String(collectionDate))
        ? String(collectionDate)
        : new Date().toISOString().slice(0, 10);

    await connection.query(
      `UPDATE purchase_returns
       SET refund_collected = ?, refund_due = ?, refund_status = ?
       WHERE id = ?`,
      [newCollected.toFixed(2), newDue.toFixed(2), newStatus, returnId]
    );

    await connection.query(
      `INSERT INTO return_refund_collections
        (return_id, return_no, supplier_id, amount, collection_date, payment_method, reference_no, notes, recorded_by, recorded_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        returnId,
        ret.return_no,
        ret.supplier_id ? Number(ret.supplier_id) : null,
        applied.toFixed(2),
        cleanDate,
        cleanMethod,
        referenceNo ? String(referenceNo).trim() : null,
        notes ? String(notes).trim() : `Refund collected on ${ret.return_no}`,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || 1,
        userName: req.user?.name || "Admin",
        action: `Collected Return Refund (${ret.return_no})`,
        details: `Collected ৳${applied.toFixed(2)} from ${ret.supplier_name} — Remaining Refund Due: ৳${newDue.toFixed(2)}`,
        ipAddress: req.ip || "127.0.0.1",
      });
    } catch (_) {}

    res.json({
      success: true,
      message: `Collected ৳${applied.toFixed(2)} refund on #${ret.return_no}. Remaining due: ৳${newDue.toFixed(2)}.`,
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("collectReturnRefund Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to collect return refund",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};
