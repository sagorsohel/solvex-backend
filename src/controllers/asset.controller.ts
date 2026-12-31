import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";

const round2 = (n: number) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

const todayIso = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
};

export const ALLOWED_ASSET_CATEGORIES = [
  "furniture",
  "electronics",
  "machinery",
  "vehicle",
  "office_equipment",
  "property",
  "software",
  "other",
] as const;

export const ALLOWED_ASSET_STATUSES = ["active", "damaged", "disposed"] as const;

let assetsInitialized = false;

export const ensureAssetsTable = async (): Promise<void> => {
  if (assetsInitialized) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS business_assets (
        id INT AUTO_INCREMENT PRIMARY KEY,
        asset_code VARCHAR(40) NOT NULL UNIQUE,
        name VARCHAR(191) NOT NULL,
        category VARCHAR(60) NOT NULL DEFAULT 'other',
        purchase_date VARCHAR(20) NOT NULL,
        quantity INT NOT NULL DEFAULT 1,
        unit_value DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        purchase_value DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        current_value DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        vendor_name VARCHAR(191) NULL,
        reference_no VARCHAR(100) NULL,
        location VARCHAR(191) NULL,
        status ENUM('active', 'damaged', 'disposed') NOT NULL DEFAULT 'active',
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(191) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_ast_category (category),
        INDEX idx_ast_status (status),
        INDEX idx_ast_date (purchase_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    assetsInitialized = true;
  } catch (err) {
    console.error("ensureAssetsTable Error:", err);
  }
};

const generateAssetCode = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<string> => {
  const year = new Date().getFullYear();
  const prefix = `AST-${year}-`;
  const [rows]: any = await executor.query(
    `SELECT asset_code AS code FROM business_assets WHERE asset_code LIKE ? ORDER BY id DESC LIMIT 1`,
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
      "SELECT id FROM business_assets WHERE asset_code = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `${prefix}${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const normalizeAsset = (row: any) => ({
  id: Number(row.id),
  assetCode: String(row.asset_code),
  name: String(row.name || ""),
  category: String(row.category || "other"),
  purchaseDate: String(row.purchase_date || ""),
  quantity: Math.max(1, Number(row.quantity) || 1),
  unitValue: Number(row.unit_value) || 0,
  purchaseValue: Number(row.purchase_value) || 0,
  currentValue: Number(row.current_value) || 0,
  paymentMethod: String(row.payment_method || "cash"),
  vendorName: row.vendor_name || null,
  referenceNo: row.reference_no || null,
  location: row.location || null,
  status: (ALLOWED_ASSET_STATUSES.includes(row.status) ? row.status : "active") as
    | "active"
    | "damaged"
    | "disposed",
  notes: row.notes || null,
  createdBy: row.created_by ? Number(row.created_by) : null,
  createdByName: row.created_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const getAssets = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureAssetsTable();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const category = typeof req.query.category === "string" ? req.query.category.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";

    const where: string[] = [];
    const params: any[] = [];
    if (search) {
      where.push(
        "(name LIKE ? OR asset_code LIKE ? OR vendor_name LIKE ? OR location LIKE ? OR reference_no LIKE ? OR notes LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like, like);
    }
    if (category && category !== "all") {
      where.push("category = ?");
      params.push(category);
    }
    if (status && status !== "all" && (ALLOWED_ASSET_STATUSES as readonly string[]).includes(status)) {
      where.push("status = ?");
      params.push(status);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const [[rows], [statsRows]]: any = await Promise.all([
      pool.query(
        `SELECT * FROM business_assets ${whereSql} ORDER BY purchase_date DESC, id DESC`,
        params
      ),
      pool.query(`
        SELECT
          COUNT(*) AS totalAssets,
          SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS activeAssets,
          SUM(CASE WHEN status = 'damaged' THEN 1 ELSE 0 END) AS damagedAssets,
          SUM(CASE WHEN status = 'disposed' THEN 1 ELSE 0 END) AS disposedAssets,
          COALESCE(SUM(CASE WHEN status = 'active' THEN purchase_value ELSE 0 END), 0) AS activePurchaseValue,
          COALESCE(SUM(CASE WHEN status = 'active' THEN current_value ELSE 0 END), 0) AS activeCurrentValue,
          COALESCE(SUM(purchase_value), 0) AS totalPurchaseValue,
          COALESCE(SUM(quantity), 0) AS totalUnits
        FROM business_assets
      `),
    ]);

    const s = statsRows?.[0] || {};
    res.json({
      success: true,
      data: (rows || []).map(normalizeAsset),
      stats: {
        totalAssets: Number(s.totalAssets) || 0,
        activeAssets: Number(s.activeAssets) || 0,
        damagedAssets: Number(s.damagedAssets) || 0,
        disposedAssets: Number(s.disposedAssets) || 0,
        activePurchaseValue: round2(Number(s.activePurchaseValue) || 0),
        activeCurrentValue: round2(Number(s.activeCurrentValue) || 0),
        totalPurchaseValue: round2(Number(s.totalPurchaseValue) || 0),
        totalUnits: Number(s.totalUnits) || 0,
      },
    });
  } catch (error: any) {
    console.error("getAssets Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load assets",
      error: error.message,
    });
  }
};

export const createAsset = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureAssetsTable();
    const body = req.body || {};
    const name = String(body.name || "").trim();
    if (!name) {
      res.status(400).json({ success: false, message: "Asset name is required." });
      return;
    }

    const quantity = Math.max(1, Math.floor(Number(body.quantity) || 1));
    const unitValueRaw = Number(body.unitValue);
    const purchaseValueRaw = Number(body.purchaseValue);
    const purchaseValue =
      Number.isFinite(purchaseValueRaw) && purchaseValueRaw > 0
        ? round2(purchaseValueRaw)
        : Number.isFinite(unitValueRaw) && unitValueRaw > 0
        ? round2(unitValueRaw * quantity)
        : 0;
    const unitValue =
      Number.isFinite(unitValueRaw) && unitValueRaw > 0
        ? round2(unitValueRaw)
        : round2(purchaseValue / quantity);
    const currentValue =
      body.currentValue !== undefined && body.currentValue !== "" && body.currentValue !== null
        ? round2(Math.max(0, Number(body.currentValue) || 0))
        : purchaseValue;

    const category = String(body.category || "other").trim() || "other";
    const status = (ALLOWED_ASSET_STATUSES as readonly string[]).includes(body.status)
      ? body.status
      : "active";
    const purchaseDate =
      body.purchaseDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.purchaseDate))
        ? String(body.purchaseDate)
        : todayIso();

    const assetCode = await generateAssetCode(pool);
    const [result]: any = await pool.query(
      `INSERT INTO business_assets (
        asset_code, name, category, purchase_date, quantity, unit_value,
        purchase_value, current_value, payment_method, vendor_name,
        reference_no, location, status, notes, created_by, created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        assetCode,
        name,
        category,
        purchaseDate,
        quantity,
        unitValue.toFixed(2),
        purchaseValue.toFixed(2),
        currentValue.toFixed(2),
        String(body.paymentMethod || "cash"),
        body.vendorName ? String(body.vendorName).trim() : null,
        body.referenceNo ? String(body.referenceNo).trim() : null,
        body.location ? String(body.location).trim() : null,
        status,
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const [created]: any = await pool.query(
      "SELECT * FROM business_assets WHERE id = ? LIMIT 1",
      [result.insertId]
    );

    res.status(201).json({
      success: true,
      message: `Asset #${assetCode} (${name}) added.`,
      data: normalizeAsset(created[0]),
    });
  } catch (error: any) {
    console.error("createAsset Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to add asset",
      error: error.message,
    });
  }
};

export const updateAsset = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureAssetsTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid asset ID" });
      return;
    }

    const [existingRows]: any = await pool.query(
      "SELECT * FROM business_assets WHERE id = ? LIMIT 1",
      [id]
    );
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Asset not found" });
      return;
    }
    const existing = existingRows[0];
    const body = req.body || {};

    const name = body.name !== undefined ? String(body.name || "").trim() : existing.name;
    if (!name) {
      res.status(400).json({ success: false, message: "Asset name is required." });
      return;
    }

    const quantity =
      body.quantity !== undefined
        ? Math.max(1, Math.floor(Number(body.quantity) || 1))
        : Math.max(1, Number(existing.quantity) || 1);
    const unitValueRaw =
      body.unitValue !== undefined ? Number(body.unitValue) : Number(existing.unit_value);
    const purchaseValueRaw =
      body.purchaseValue !== undefined
        ? Number(body.purchaseValue)
        : Number(existing.purchase_value);
    const purchaseValue =
      Number.isFinite(purchaseValueRaw) && purchaseValueRaw >= 0
        ? round2(purchaseValueRaw)
        : round2(Math.max(0, unitValueRaw * quantity));
    const unitValue =
      body.unitValue !== undefined && Number.isFinite(unitValueRaw) && unitValueRaw >= 0
        ? round2(unitValueRaw)
        : round2(purchaseValue / quantity);
    const currentValue =
      body.currentValue !== undefined && body.currentValue !== "" && body.currentValue !== null
        ? round2(Math.max(0, Number(body.currentValue) || 0))
        : Number(existing.current_value) || purchaseValue;

    const category =
      body.category !== undefined ? String(body.category || "other").trim() || "other" : existing.category;
    const status =
      body.status && (ALLOWED_ASSET_STATUSES as readonly string[]).includes(body.status)
        ? body.status
        : existing.status;
    const purchaseDate =
      body.purchaseDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.purchaseDate))
        ? String(body.purchaseDate)
        : String(existing.purchase_date).slice(0, 10);

    await pool.query(
      `UPDATE business_assets
       SET name = ?, category = ?, purchase_date = ?, quantity = ?, unit_value = ?,
           purchase_value = ?, current_value = ?, payment_method = ?, vendor_name = ?,
           reference_no = ?, location = ?, status = ?, notes = ?
       WHERE id = ?`,
      [
        name,
        category,
        purchaseDate,
        quantity,
        unitValue.toFixed(2),
        purchaseValue.toFixed(2),
        currentValue.toFixed(2),
        body.paymentMethod !== undefined ? String(body.paymentMethod || "cash") : existing.payment_method,
        body.vendorName !== undefined ? (String(body.vendorName || "").trim() || null) : existing.vendor_name,
        body.referenceNo !== undefined ? (String(body.referenceNo || "").trim() || null) : existing.reference_no,
        body.location !== undefined ? (String(body.location || "").trim() || null) : existing.location,
        status,
        body.notes !== undefined ? (String(body.notes || "").trim() || null) : existing.notes,
        id,
      ]
    );

    const [updated]: any = await pool.query(
      "SELECT * FROM business_assets WHERE id = ? LIMIT 1",
      [id]
    );
    res.json({
      success: true,
      message: `Asset #${existing.asset_code} updated.`,
      data: normalizeAsset(updated[0]),
    });
  } catch (error: any) {
    console.error("updateAsset Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update asset",
      error: error.message,
    });
  }
};

export const deleteAsset = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureAssetsTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid asset ID" });
      return;
    }
    const [del]: any = await pool.query("DELETE FROM business_assets WHERE id = ?", [id]);
    if (!del?.affectedRows) {
      res.status(404).json({ success: false, message: "Asset not found" });
      return;
    }
    res.json({ success: true, message: "Asset deleted successfully." });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: "Failed to delete asset",
      error: error.message,
    });
  }
};
