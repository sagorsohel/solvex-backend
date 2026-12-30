import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";
import { ensureInventoryTable } from "./inventory.controller.js";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const todayIso = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
};

let tablesInitialized = false;

export const ensureBranchTables = async (): Promise<void> => {
  if (tablesInitialized) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS branches (
        id INT AUTO_INCREMENT PRIMARY KEY,
        branch_code VARCHAR(32) UNIQUE NOT NULL,
        name VARCHAR(191) NOT NULL,
        phone VARCHAR(50) NULL,
        email VARCHAR(191) NULL,
        manager_name VARCHAR(150) NULL,
        address TEXT NULL,
        is_main TINYINT(1) NOT NULL DEFAULT 0,
        status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_br_status (status),
        INDEX idx_br_name (name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS branch_inventory (
        id INT AUTO_INCREMENT PRIMARY KEY,
        branch_id INT NOT NULL,
        inventory_item_id INT NOT NULL,
        title VARCHAR(255) NOT NULL,
        sku VARCHAR(100) NULL,
        category VARCHAR(150) NULL,
        image VARCHAR(500) NULL,
        purchase_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        selling_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        stock INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_branch_item (branch_id, inventory_item_id),
        INDEX idx_bi_branch (branch_id),
        INDEX idx_bi_stock (stock),
        CONSTRAINT fk_bi_branch FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS branch_transfers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        transfer_no VARCHAR(40) UNIQUE NOT NULL,
        from_branch_id INT NULL,
        from_branch_code VARCHAR(32) NULL,
        from_branch_name VARCHAR(191) NOT NULL DEFAULT 'Main Accounting Inventory',
        branch_id INT NULL,
        branch_code VARCHAR(32) NULL,
        branch_name VARCHAR(191) NOT NULL,
        transfer_date VARCHAR(20) NOT NULL,
        total_items INT NOT NULL DEFAULT 0,
        total_units INT NOT NULL DEFAULT 0,
        total_cost_value DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        total_selling_value DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        status ENUM('completed', 'reversed') NOT NULL DEFAULT 'completed',
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_bt_from_branch (from_branch_id),
        INDEX idx_bt_branch (branch_id),
        INDEX idx_bt_date (transfer_date),
        INDEX idx_bt_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Safe migration for pre-existing branches table: add is_main column
    const dbName = process.env.DB_NAME || "solvex_db";
    const [brCols]: any = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'branches'`,
      [dbName]
    );
    const brColNames = new Set((brCols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));
    if (!brColNames.has("is_main")) {
      try {
        await pool.query("ALTER TABLE branches ADD COLUMN is_main TINYINT(1) NOT NULL DEFAULT 0 AFTER address");
        console.log("[DB Migration] Added column branches.is_main");
      } catch {}
    }

    // Safe migration for pre-existing branch_transfers tables (add source columns & allow NULL branch_id for Main Inventory dest)
    const [btCols]: any = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'branch_transfers'`,
      [dbName]
    );
    const btColNames = new Set((btCols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));
    if (!btColNames.has("from_branch_id")) {
      try {
        await pool.query("ALTER TABLE branch_transfers ADD COLUMN from_branch_id INT NULL AFTER transfer_no");
      } catch {}
    }
    if (!btColNames.has("from_branch_code")) {
      try {
        await pool.query("ALTER TABLE branch_transfers ADD COLUMN from_branch_code VARCHAR(32) NULL AFTER from_branch_id");
      } catch {}
    }
    if (!btColNames.has("from_branch_name")) {
      try {
        await pool.query(
          "ALTER TABLE branch_transfers ADD COLUMN from_branch_name VARCHAR(191) NOT NULL DEFAULT 'Main Accounting Inventory' AFTER from_branch_code"
        );
      } catch {}
    }
    try {
      await pool.query("ALTER TABLE branch_transfers MODIFY COLUMN branch_id INT NULL");
    } catch {}

    await pool.query(`
      CREATE TABLE IF NOT EXISTS branch_transfer_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        transfer_id INT NOT NULL,
        inventory_item_id INT NOT NULL,
        product_title VARCHAR(255) NOT NULL,
        product_sku VARCHAR(100) NULL,
        product_category VARCHAR(150) NULL,
        unit_purchase_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        unit_selling_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        quantity INT NOT NULL DEFAULT 1,
        line_cost_value DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        line_selling_value DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        INDEX idx_bti_transfer (transfer_id),
        CONSTRAINT fk_bti_transfer FOREIGN KEY (transfer_id) REFERENCES branch_transfers(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    tablesInitialized = true;
  } catch (err: any) {
    console.error("ensureBranchTables Error:", err?.message || err);
  }
};

const generateBranchCode = async (executor: {
  query: (sql: string, params?: any[]) => Promise<any>;
}): Promise<string> => {
  const [rows]: any = await executor.query(
    "SELECT branch_code FROM branches ORDER BY id DESC LIMIT 1"
  );
  let nextSeq = 1;
  if (rows?.[0]?.branch_code) {
    const parts = String(rows[0].branch_code).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(last) && last > 0) nextSeq = last + 1;
  }
  let candidate = `BR-${String(nextSeq).padStart(4, "0")}`;
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      "SELECT id FROM branches WHERE branch_code = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `BR-${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const generateTransferNo = async (executor: {
  query: (sql: string, params?: any[]) => Promise<any>;
}): Promise<string> => {
  const year = new Date().getFullYear();
  const [rows]: any = await executor.query(
    "SELECT transfer_no FROM branch_transfers WHERE transfer_no LIKE ? ORDER BY id DESC LIMIT 1",
    [`TR-${year}-%`]
  );
  let nextSeq = 1;
  if (rows?.[0]?.transfer_no) {
    const parts = String(rows[0].transfer_no).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(last) && last > 0) nextSeq = last + 1;
  }
  let candidate = `TR-${year}-${String(nextSeq).padStart(4, "0")}`;
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      "SELECT id FROM branch_transfers WHERE transfer_no = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `TR-${year}-${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const normalizeBranch = (row: any) => ({
  id: Number(row.id),
  branchCode: row.branch_code,
  name: row.name,
  phone: row.phone || null,
  email: row.email || null,
  managerName: row.manager_name || null,
  address: row.address || null,
  isMain: Boolean(row.is_main),
  status: row.status === "inactive" ? "inactive" : "active",
  notes: row.notes || null,
  totalItems: Number(row.total_items) || 0,
  totalUnits: Number(row.total_units) || 0,
  totalCostValue: Number(row.total_cost_value) || 0,
  totalSellingValue: Number(row.total_selling_value) || 0,
  transfersCount: Number(row.transfers_count) || 0,
  createdBy: row.created_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const normalizeBranchItem = (row: any) => ({
  id: Number(row.id),
  branchId: Number(row.branch_id),
  inventoryItemId: Number(row.inventory_item_id),
  title: row.title,
  sku: row.sku || null,
  category: row.category || null,
  image: row.image || null,
  purchasePrice: Number(row.purchase_price) || 0,
  sellingPrice: Number(row.selling_price) || 0,
  stock: Number(row.stock) || 0,
  updatedAt: row.updated_at,
});

const normalizeTransferItem = (row: any) => ({
  id: Number(row.id),
  transferId: Number(row.transfer_id),
  inventoryItemId: Number(row.inventory_item_id),
  productTitle: row.product_title,
  productSku: row.product_sku || null,
  productCategory: row.product_category || null,
  unitPurchasePrice: Number(row.unit_purchase_price) || 0,
  unitSellingPrice: Number(row.unit_selling_price) || 0,
  quantity: Number(row.quantity) || 0,
  lineCostValue: Number(row.line_cost_value) || 0,
  lineSellingValue: Number(row.line_selling_value) || 0,
});

const normalizeTransfer = (row: any, items: any[] = []) => ({
  id: Number(row.id),
  transferNo: row.transfer_no,
  fromBranchId: row.from_branch_id ? Number(row.from_branch_id) : null,
  fromBranchCode: row.from_branch_code || null,
  fromBranchName: row.from_branch_name || "Main Accounting Inventory",
  branchId: row.branch_id ? Number(row.branch_id) : null,
  branchCode: row.branch_code || null,
  branchName: row.branch_name || "Main Accounting Inventory",
  transferDate: row.transfer_date,
  totalItems: Number(row.total_items) || 0,
  totalUnits: Number(row.total_units) || 0,
  totalCostValue: Number(row.total_cost_value) || 0,
  totalSellingValue: Number(row.total_selling_value) || 0,
  status: row.status === "reversed" ? "reversed" : "completed",
  notes: row.notes || null,
  createdBy: row.created_by_name || null,
  createdAt: row.created_at,
  items,
});

// ==========================================
// BRANCHES CRUD
// ==========================================

export const getBranches = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBranchTables();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(b.name LIKE ? OR b.branch_code LIKE ? OR b.phone LIKE ? OR b.manager_name LIKE ? OR b.address LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    if (status && status !== "all" && ["active", "inactive"].includes(status)) {
      whereClauses.push("b.status = ?");
      params.push(status);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `
      SELECT
        b.*,
        (SELECT COUNT(*) FROM branch_inventory bi WHERE bi.branch_id = b.id AND bi.stock > 0) AS total_items,
        (SELECT COALESCE(SUM(bi.stock), 0) FROM branch_inventory bi WHERE bi.branch_id = b.id) AS total_units,
        (SELECT COALESCE(SUM(bi.stock * bi.purchase_price), 0) FROM branch_inventory bi WHERE bi.branch_id = b.id AND bi.stock > 0) AS total_cost_value,
        (SELECT COALESCE(SUM(bi.stock * bi.selling_price), 0) FROM branch_inventory bi WHERE bi.branch_id = b.id AND bi.stock > 0) AS total_selling_value,
        (SELECT COUNT(*) FROM branch_transfers bt WHERE bt.branch_id = b.id OR bt.from_branch_id = b.id) AS transfers_count
      FROM branches b
      ${whereSql}
      ORDER BY b.is_main DESC, b.id DESC
      `,
      params
    );

    const [statsRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalBranches,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS activeBranches
      FROM branches
    `);
    const [stockStatsRows]: any = await pool.query(`
      SELECT
        COALESCE(SUM(stock), 0) AS totalBranchUnits,
        COALESCE(SUM(CASE WHEN stock > 0 THEN stock * purchase_price ELSE 0 END), 0) AS totalBranchCostValue,
        COALESCE(SUM(CASE WHEN stock > 0 THEN stock * selling_price ELSE 0 END), 0) AS totalBranchSellingValue
      FROM branch_inventory
    `);
    const [trStatsRows]: any = await pool.query(`
      SELECT COUNT(*) AS totalTransfers
      FROM branch_transfers
      WHERE status = 'completed'
    `);

    const s = statsRows?.[0] || {};
    const st = stockStatsRows?.[0] || {};

    res.json({
      success: true,
      data: (rows || []).map(normalizeBranch),
      stats: {
        totalBranches: Number(s.totalBranches) || 0,
        activeBranches: Number(s.activeBranches) || 0,
        totalBranchUnits: Number(st.totalBranchUnits) || 0,
        totalBranchCostValue: Number(st.totalBranchCostValue) || 0,
        totalBranchSellingValue: Number(st.totalBranchSellingValue) || 0,
        totalTransfers: Number(trStatsRows?.[0]?.totalTransfers) || 0,
      },
    });
  } catch (error: any) {
    console.error("getBranches Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load branches",
      error: error.message,
    });
  }
};

export const getBranchById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBranchTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid branch ID" });
      return;
    }

    const [rows]: any = await pool.query(
      `
      SELECT
        b.*,
        (SELECT COUNT(*) FROM branch_inventory bi WHERE bi.branch_id = b.id AND bi.stock > 0) AS total_items,
        (SELECT COALESCE(SUM(bi.stock), 0) FROM branch_inventory bi WHERE bi.branch_id = b.id) AS total_units,
        (SELECT COALESCE(SUM(bi.stock * bi.purchase_price), 0) FROM branch_inventory bi WHERE bi.branch_id = b.id AND bi.stock > 0) AS total_cost_value,
        (SELECT COALESCE(SUM(bi.stock * bi.selling_price), 0) FROM branch_inventory bi WHERE bi.branch_id = b.id AND bi.stock > 0) AS total_selling_value,
        (SELECT COUNT(*) FROM branch_transfers bt WHERE bt.branch_id = b.id OR bt.from_branch_id = b.id) AS transfers_count
      FROM branches b
      WHERE b.id = ?
      LIMIT 1
      `,
      [id]
    );
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Branch not found" });
      return;
    }

    const [stockRows]: any = await pool.query(
      "SELECT * FROM branch_inventory WHERE branch_id = ? ORDER BY stock DESC, title ASC",
      [id]
    );

    const [transferRows]: any = await pool.query(
      "SELECT * FROM branch_transfers WHERE branch_id = ? OR from_branch_id = ? ORDER BY transfer_date DESC, id DESC",
      [id, id]
    );
    const trIds = (transferRows || []).map((t: any) => Number(t.id));
    const itemsByTransfer: Record<number, any[]> = {};
    if (trIds.length > 0) {
      const [trItemRows]: any = await pool.query(
        "SELECT * FROM branch_transfer_items WHERE transfer_id IN (?) ORDER BY id ASC",
        [trIds]
      );
      for (const it of trItemRows || []) {
        const tid = Number(it.transfer_id);
        if (!itemsByTransfer[tid]) itemsByTransfer[tid] = [];
        itemsByTransfer[tid].push(normalizeTransferItem(it));
      }
    }

    res.json({
      success: true,
      data: {
        ...normalizeBranch(rows[0]),
        stockItems: (stockRows || []).map(normalizeBranchItem),
        transfers: (transferRows || []).map((t: any) =>
          normalizeTransfer(t, itemsByTransfer[Number(t.id)] || [])
        ),
      },
    });
  } catch (error: any) {
    console.error("getBranchById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load branch details",
      error: error.message,
    });
  }
};

export const createBranch = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBranchTables();
    const body = req.body || {};
    const name = String(body.name || "").trim();
    if (!name) {
      res.status(400).json({ success: false, message: "Branch name is required." });
      return;
    }

    const code = await generateBranchCode(pool);
    const status = body.isMain ? "active" : body.status === "inactive" ? "inactive" : "active";
    const isMain = Boolean(body.isMain);

    if (isMain) {
      await pool.query("UPDATE branches SET is_main = 0");
    }

    const [result]: any = await pool.query(
      `INSERT INTO branches (
        branch_code, name, phone, email, manager_name, address, is_main, status, notes, created_by, created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        name,
        body.phone ? String(body.phone).trim() : null,
        body.email ? String(body.email).trim() : null,
        body.managerName ? String(body.managerName).trim() : null,
        body.address ? String(body.address).trim() : null,
        isMain ? 1 : 0,
        status,
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const [created]: any = await pool.query("SELECT * FROM branches WHERE id = ? LIMIT 1", [
      result.insertId,
    ]);

    res.status(201).json({
      success: true,
      message: `Branch "${name}" created successfully.`,
      data: normalizeBranch(created[0]),
    });
  } catch (error: any) {
    console.error("createBranch Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to create branch",
      error: error.message,
    });
  }
};

export const updateBranch = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBranchTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid branch ID" });
      return;
    }

    const [existingRows]: any = await pool.query(
      "SELECT * FROM branches WHERE id = ? LIMIT 1",
      [id]
    );
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Branch not found" });
      return;
    }
    const existing = existingRows[0];
    const body = req.body || {};

    const nextName =
      body.name !== undefined ? String(body.name).trim() : existing.name;
    if (!nextName) {
      res.status(400).json({ success: false, message: "Branch name is required." });
      return;
    }

    const strOrNull = (val: any, fallback: any) =>
      val !== undefined ? (val ? String(val).trim() : null) : fallback;

    const nextIsMain =
      body.isMain !== undefined ? Boolean(body.isMain) : Boolean(existing.is_main);
    if (body.isMain === true) {
      await pool.query("UPDATE branches SET is_main = 0 WHERE id != ?", [id]);
    }
    const nextStatus = nextIsMain
      ? "active"
      : body.status !== undefined
      ? body.status === "inactive"
        ? "inactive"
        : "active"
      : existing.status;

    await pool.query(
      `UPDATE branches
       SET name = ?,
           phone = ?,
           email = ?,
           manager_name = ?,
           address = ?,
           is_main = ?,
           status = ?,
           notes = ?
       WHERE id = ?`,
      [
        nextName,
        strOrNull(body.phone, existing.phone),
        strOrNull(body.email, existing.email),
        strOrNull(body.managerName, existing.manager_name),
        strOrNull(body.address, existing.address),
        nextIsMain ? 1 : 0,
        nextStatus,
        strOrNull(body.notes, existing.notes),
        id,
      ]
    );

    const [updated]: any = await pool.query("SELECT * FROM branches WHERE id = ? LIMIT 1", [
      id,
    ]);

    res.json({
      success: true,
      message: "Branch updated successfully.",
      data: normalizeBranch(updated[0]),
    });
  } catch (error: any) {
    console.error("updateBranch Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update branch",
      error: error.message,
    });
  }
};

export const setMainBranch = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  const connection = await pool.getConnection();
  try {
    await ensureBranchTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid branch ID" });
      return;
    }

    await connection.beginTransaction();
    const [rows]: any = await connection.query(
      "SELECT id, name FROM branches WHERE id = ? LIMIT 1 FOR UPDATE",
      [id]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Branch not found" });
      return;
    }

    // Only one branch can ever be Main Branch at a time
    await connection.query("UPDATE branches SET is_main = 0");
    await connection.query(
      "UPDATE branches SET is_main = 1, status = 'active' WHERE id = ?",
      [id]
    );
    await connection.commit();

    const [updated]: any = await pool.query(
      "SELECT * FROM branches WHERE id = ? LIMIT 1",
      [id]
    );

    res.json({
      success: true,
      message: `"${rows[0].name}" is now set as the Main Branch. Previous main branch flag was removed automatically.`,
      data: normalizeBranch(updated[0]),
    });
  } catch (error: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    res.status(500).json({
      success: false,
      message: "Failed to set main branch",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const deleteBranch = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBranchTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid branch ID" });
      return;
    }

    const [stockRows]: any = await pool.query(
      "SELECT COALESCE(SUM(stock), 0) AS remaining FROM branch_inventory WHERE branch_id = ?",
      [id]
    );
    const remaining = Number(stockRows?.[0]?.remaining) || 0;
    if (remaining > 0) {
      res.status(400).json({
        success: false,
        message: `Cannot delete branch with ${remaining} unit(s) still in stock. Reverse transfers first.`,
      });
      return;
    }

    const [delRes]: any = await pool.query("DELETE FROM branches WHERE id = ?", [id]);
    if (!delRes?.affectedRows) {
      res.status(404).json({ success: false, message: "Branch not found" });
      return;
    }

    res.json({
      success: true,
      message: "Branch deleted successfully.",
    });
  } catch (error: any) {
    console.error("deleteBranch Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete branch",
      error: error.message,
    });
  }
};

// ==========================================
// BRANCH STOCK TRANSFERS & HISTORY
// ==========================================

export const getBranchTransfers = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBranchTables();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const branchId = req.query.branchId ? Number(req.query.branchId) : null;
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(bt.transfer_no LIKE ? OR bt.branch_name LIKE ? OR bt.branch_code LIKE ? OR bt.from_branch_name LIKE ? OR bt.from_branch_code LIKE ? OR bt.notes LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like, like);
    }

    if (branchId && Number.isFinite(branchId)) {
      whereClauses.push("(bt.branch_id = ? OR bt.from_branch_id = ?)");
      params.push(branchId, branchId);
    }

    if (status && status !== "all" && ["completed", "reversed"].includes(status)) {
      whereClauses.push("bt.status = ?");
      params.push(status);
    }

    if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      whereClauses.push("bt.transfer_date >= ?");
      params.push(startDate);
    }

    if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      whereClauses.push("bt.transfer_date <= ?");
      params.push(endDate);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `SELECT bt.* FROM branch_transfers bt ${whereSql} ORDER BY bt.transfer_date DESC, bt.id DESC`,
      params
    );

    const trIds = (rows || []).map((r: any) => Number(r.id));
    const itemsByTransfer: Record<number, any[]> = {};
    if (trIds.length > 0) {
      const [itemRows]: any = await pool.query(
        "SELECT * FROM branch_transfer_items WHERE transfer_id IN (?) ORDER BY id ASC",
        [trIds]
      );
      for (const it of itemRows || []) {
        const tid = Number(it.transfer_id);
        if (!itemsByTransfer[tid]) itemsByTransfer[tid] = [];
        itemsByTransfer[tid].push(normalizeTransferItem(it));
      }
    }

    const [statsRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalTransfers,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completedCount,
        SUM(CASE WHEN status = 'reversed' THEN 1 ELSE 0 END) AS reversedCount,
        COALESCE(SUM(CASE WHEN status = 'completed' THEN total_units ELSE 0 END), 0) AS totalUnitsTransferred,
        COALESCE(SUM(CASE WHEN status = 'completed' THEN total_cost_value ELSE 0 END), 0) AS totalCostTransferred
      FROM branch_transfers
    `);
    const s = statsRows?.[0] || {};

    res.json({
      success: true,
      data: (rows || []).map((r: any) =>
        normalizeTransfer(r, itemsByTransfer[Number(r.id)] || [])
      ),
      stats: {
        totalTransfers: Number(s.totalTransfers) || 0,
        completedCount: Number(s.completedCount) || 0,
        reversedCount: Number(s.reversedCount) || 0,
        totalUnitsTransferred: Number(s.totalUnitsTransferred) || 0,
        totalCostTransferred: Number(s.totalCostTransferred) || 0,
      },
    });
  } catch (error: any) {
    console.error("getBranchTransfers Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load transfer history",
      error: error.message,
    });
  }
};

export const createBranchTransfer = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await Promise.all([ensureInventoryTable(), ensureBranchTables()]);
  const connection = await pool.getConnection();
  try {
    const body = req.body || {};

    const parseLocId = (val: any): number | null => {
      if (val === undefined || val === null || val === "" || val === "main") return null;
      const n = Number(val);
      return Number.isFinite(n) && n > 0 ? n : null;
    };

    const fromBranchId = parseLocId(body.fromBranchId);
    const toBranchId = parseLocId(
      body.toBranchId !== undefined ? body.toBranchId : body.branchId
    );
    const rawItems = Array.isArray(body.items) ? body.items : [];

    if (fromBranchId === toBranchId) {
      res.status(400).json({
        success: false,
        message: "Source and destination must be different.",
      });
      return;
    }
    if (rawItems.length === 0) {
      res.status(400).json({
        success: false,
        message: "Add at least one product to transfer.",
      });
      return;
    }

    await connection.beginTransaction();

    let fromBranch: { id: number | null; code: string | null; name: string } = {
      id: null,
      code: "MAIN",
      name: "Main Accounting Inventory",
    };
    let toBranch: { id: number | null; code: string | null; name: string } = {
      id: null,
      code: "MAIN",
      name: "Main Accounting Inventory",
    };

    if (fromBranchId !== null) {
      const [rows]: any = await connection.query(
        "SELECT * FROM branches WHERE id = ? FOR UPDATE",
        [fromBranchId]
      );
      if (!rows || rows.length === 0) {
        await connection.rollback();
        res.status(404).json({ success: false, message: "Source branch not found." });
        return;
      }
      fromBranch = {
        id: Number(rows[0].id),
        code: rows[0].branch_code,
        name: rows[0].name,
      };
    }

    if (toBranchId !== null) {
      const [rows]: any = await connection.query(
        "SELECT * FROM branches WHERE id = ? FOR UPDATE",
        [toBranchId]
      );
      if (!rows || rows.length === 0) {
        await connection.rollback();
        res.status(404).json({ success: false, message: "Destination branch not found." });
        return;
      }
      if (rows[0].status !== "active") {
        await connection.rollback();
        res.status(400).json({
          success: false,
          message: "Cannot transfer stock to an inactive branch.",
        });
        return;
      }
      toBranch = {
        id: Number(rows[0].id),
        code: rows[0].branch_code,
        name: rows[0].name,
      };
    }

    // Aggregate quantities per inventory item ID
    const qtyByItem = new Map<number, number>();
    for (const raw of rawItems) {
      const itemId = Number(raw?.inventoryItemId ?? raw?.productId);
      const qty = Math.floor(Number(raw?.quantity) || 0);
      if (!Number.isFinite(itemId) || qty <= 0) continue;
      qtyByItem.set(itemId, (qtyByItem.get(itemId) || 0) + qty);
    }

    if (qtyByItem.size === 0) {
      await connection.rollback();
      res.status(400).json({
        success: false,
        message: "All transfer quantities must be at least 1.",
      });
      return;
    }

    const computedItems: Array<{
      inventoryItemId: number;
      title: string;
      sku: string | null;
      category: string | null;
      image: string | null;
      buyPrice: number;
      sellPrice: number;
      quantity: number;
      lineCost: number;
      lineSell: number;
    }> = [];

    let totalUnits = 0;
    let totalCostValue = 0;
    let totalSellingValue = 0;

    for (const [itemId, qty] of qtyByItem.entries()) {
      let item: any = null;

      if (fromBranchId === null) {
        // Deduct from Main Accounting Inventory
        const [invRows]: any = await connection.query(
          "SELECT id, title, sku, category, image, purchase_price, selling_price, price, stock FROM inventory_items WHERE id = ? FOR UPDATE",
          [itemId]
        );
        if (!invRows || invRows.length === 0) {
          await connection.rollback();
          res.status(404).json({
            success: false,
            message: `Inventory item #${itemId} not found in Main Inventory.`,
          });
          return;
        }
        item = invRows[0];
        const available = Number(item.stock) || 0;
        if (available < qty) {
          await connection.rollback();
          res.status(400).json({
            success: false,
            message: `Insufficient stock for "${item.title}" in Main Inventory. Available: ${available}, requested: ${qty}.`,
          });
          return;
        }
        await connection.query(
          "UPDATE inventory_items SET stock = GREATEST(stock - ?, 0) WHERE id = ?",
          [qty, itemId]
        );
      } else {
        // Deduct from Source Branch Inventory
        const [biRows]: any = await connection.query(
          "SELECT inventory_item_id AS id, title, sku, category, image, purchase_price, selling_price, stock FROM branch_inventory WHERE branch_id = ? AND inventory_item_id = ? FOR UPDATE",
          [fromBranchId, itemId]
        );
        if (!biRows || biRows.length === 0) {
          await connection.rollback();
          res.status(404).json({
            success: false,
            message: `Product #${itemId} not found in ${fromBranch.name}.`,
          });
          return;
        }
        item = biRows[0];
        const available = Number(item.stock) || 0;
        if (available < qty) {
          await connection.rollback();
          res.status(400).json({
            success: false,
            message: `Insufficient stock for "${item.title}" in ${fromBranch.name}. Available: ${available}, requested: ${qty}.`,
          });
          return;
        }
        await connection.query(
          "UPDATE branch_inventory SET stock = GREATEST(stock - ?, 0) WHERE branch_id = ? AND inventory_item_id = ?",
          [qty, fromBranchId, itemId]
        );
      }

      const buyPrice = round2(Number(item.purchase_price) || 0);
      const sellPrice = round2(
        Number(item.selling_price) > 0
          ? Number(item.selling_price)
          : Number(item.price) || 0
      );
      const lineCost = round2(buyPrice * qty);
      const lineSell = round2(sellPrice * qty);

      // Add into Destination
      if (toBranchId === null) {
        // Add back into Main Accounting Inventory
        const [existsMain]: any = await connection.query(
          "SELECT id FROM inventory_items WHERE id = ? LIMIT 1",
          [itemId]
        );
        if (existsMain && existsMain.length > 0) {
          await connection.query(
            "UPDATE inventory_items SET stock = stock + ? WHERE id = ?",
            [qty, itemId]
          );
        } else {
          await connection.query(
            `INSERT INTO inventory_items
              (id, title, sku, category, image, purchase_price, selling_price, price, stock, status, is_upcoming)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', 0)`,
            [
              itemId,
              item.title,
              item.sku || null,
              item.category || "Solar Solutions",
              item.image || null,
              buyPrice.toFixed(2),
              sellPrice.toFixed(2),
              sellPrice.toFixed(2),
              qty,
            ]
          );
        }
      } else {
        await connection.query(
          `INSERT INTO branch_inventory
            (branch_id, inventory_item_id, title, sku, category, image, purchase_price, selling_price, stock)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             title = VALUES(title),
             sku = VALUES(sku),
             category = VALUES(category),
             image = VALUES(image),
             purchase_price = VALUES(purchase_price),
             selling_price = VALUES(selling_price),
             stock = stock + VALUES(stock)`,
          [
            toBranchId,
            itemId,
            item.title,
            item.sku || null,
            item.category || null,
            item.image || null,
            buyPrice.toFixed(2),
            sellPrice.toFixed(2),
            qty,
          ]
        );
      }

      computedItems.push({
        inventoryItemId: itemId,
        title: item.title,
        sku: item.sku || null,
        category: item.category || null,
        image: item.image || null,
        buyPrice,
        sellPrice,
        quantity: qty,
        lineCost,
        lineSell,
      });

      totalUnits += qty;
      totalCostValue = round2(totalCostValue + lineCost);
      totalSellingValue = round2(totalSellingValue + lineSell);
    }

    const transferNo = await generateTransferNo(connection);
    const transferDate =
      body.transferDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.transferDate))
        ? String(body.transferDate)
        : todayIso();

    const [trResult]: any = await connection.query(
      `INSERT INTO branch_transfers (
        transfer_no, from_branch_id, from_branch_code, from_branch_name,
        branch_id, branch_code, branch_name, transfer_date,
        total_items, total_units, total_cost_value, total_selling_value,
        status, notes, created_by, created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?)`,
      [
        transferNo,
        fromBranch.id,
        fromBranch.code,
        fromBranch.name,
        toBranch.id,
        toBranch.code,
        toBranch.name,
        transferDate,
        computedItems.length,
        totalUnits,
        totalCostValue.toFixed(2),
        totalSellingValue.toFixed(2),
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const transferId = Number(trResult.insertId);
    for (const ci of computedItems) {
      await connection.query(
        `INSERT INTO branch_transfer_items (
          transfer_id, inventory_item_id, product_title, product_sku, product_category,
          unit_purchase_price, unit_selling_price, quantity, line_cost_value, line_selling_value
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          transferId,
          ci.inventoryItemId,
          ci.title,
          ci.sku,
          ci.category,
          ci.buyPrice.toFixed(2),
          ci.sellPrice.toFixed(2),
          ci.quantity,
          ci.lineCost.toFixed(2),
          ci.lineSell.toFixed(2),
        ]
      );
    }

    await connection.commit();

    const [createdRow]: any = await pool.query(
      "SELECT * FROM branch_transfers WHERE id = ? LIMIT 1",
      [transferId]
    );
    const [createdItems]: any = await pool.query(
      "SELECT * FROM branch_transfer_items WHERE transfer_id = ? ORDER BY id ASC",
      [transferId]
    );

    res.status(201).json({
      success: true,
      message: `Transfer #${transferNo} completed — ${totalUnits} unit(s) moved from ${fromBranch.name} to ${toBranch.name}.`,
      data: normalizeTransfer(createdRow[0], (createdItems || []).map(normalizeTransferItem)),
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("createBranchTransfer Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to complete transfer",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const reverseBranchTransfer = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await Promise.all([ensureInventoryTable(), ensureBranchTables()]);
  const connection = await pool.getConnection();
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid transfer ID" });
      return;
    }

    await connection.beginTransaction();

    const [trRows]: any = await connection.query(
      "SELECT * FROM branch_transfers WHERE id = ? FOR UPDATE",
      [id]
    );
    if (!trRows || trRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Transfer not found" });
      return;
    }
    const tr = trRows[0];
    if (tr.status === "reversed") {
      await connection.rollback();
      res.status(400).json({ success: false, message: "Transfer already reversed." });
      return;
    }

    const fromBranchId = tr.from_branch_id ? Number(tr.from_branch_id) : null;
    const toBranchId = tr.branch_id ? Number(tr.branch_id) : null;

    const [items]: any = await connection.query(
      "SELECT * FROM branch_transfer_items WHERE transfer_id = ?",
      [id]
    );

    for (const it of items || []) {
      const qty = Number(it.quantity) || 0;
      const itemId = Number(it.inventory_item_id);
      if (qty <= 0) continue;

      // Deduct back from destination
      if (toBranchId === null) {
        await connection.query(
          "UPDATE inventory_items SET stock = GREATEST(stock - ?, 0) WHERE id = ?",
          [qty, itemId]
        );
      } else {
        await connection.query(
          "UPDATE branch_inventory SET stock = GREATEST(stock - ?, 0) WHERE branch_id = ? AND inventory_item_id = ?",
          [qty, toBranchId, itemId]
        );
      }

      // Return back to source
      if (fromBranchId === null) {
        await connection.query(
          "UPDATE inventory_items SET stock = stock + ? WHERE id = ?",
          [qty, itemId]
        );
      } else {
        await connection.query(
          `INSERT INTO branch_inventory
            (branch_id, inventory_item_id, title, sku, category, purchase_price, selling_price, stock)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE stock = stock + VALUES(stock)`,
          [
            fromBranchId,
            itemId,
            it.product_title,
            it.product_sku || null,
            it.product_category || null,
            Number(it.unit_purchase_price).toFixed(2),
            Number(it.unit_selling_price).toFixed(2),
            qty,
          ]
        );
      }
    }

    await connection.query(
      "UPDATE branch_transfers SET status = 'reversed' WHERE id = ?",
      [id]
    );

    await connection.commit();
    res.json({
      success: true,
      message: `Transfer #${tr.transfer_no} reversed — stock returned to ${tr.from_branch_name || "Main Inventory"}.`,
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("reverseBranchTransfer Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to reverse transfer",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};
