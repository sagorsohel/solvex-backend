import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";
import { ensureBranchTables } from "./branch.controller.js";

const slugify = (text: string) =>
  text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "item";

const toMoneyString = (val: unknown, fallback = "0.00"): string => {
  if (val === undefined || val === null || val === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num.toFixed(2);
};

let inventoryInitialized = false;

const todayIsoInv = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
};

const round2Inv = (n: number) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

export const generateUniqueBatchNo = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> } = pool
): Promise<string> => {
  const year = new Date().getFullYear();
  const prefix = `BCH-${year}-`;
  const [rows]: any = await executor.query(
    `SELECT batch_no FROM inventory_batches WHERE batch_no LIKE ? ORDER BY id DESC LIMIT 30`,
    [`${prefix}%`]
  );
  let maxSeq = 0;
  for (const r of rows || []) {
    const parts = String(r.batch_no || "").split("-");
    const n = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
  }
  for (let i = maxSeq + 1; i <= maxSeq + 500; i++) {
    const candidate = `${prefix}${String(i).padStart(4, "0")}`;
    const [exists]: any = await executor.query(
      "SELECT id FROM inventory_batches WHERE batch_no = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) return candidate;
  }
  return `${prefix}${Date.now().toString().slice(-6)}`;
};

export interface CreateBatchInput {
  inventoryItemId: number;
  branchId?: number | null;
  sourceType: "opening" | "purchase" | "legacy_sync";
  purchaseId?: number | null;
  purchaseItemId?: number | null;
  purchaseInvoiceNo?: string | null;
  receivedDate?: string | null;
  baseUnitCost: number;
  extraCostPerUnit?: number;
  sellingPrice: number;
  qty: number;
  notes?: string | null;
}

export const createInventoryBatch = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  input: CreateBatchInput
): Promise<{ id: number; batchNo: string } | null> => {
  const qty = Math.floor(Number(input.qty) || 0);
  if (qty <= 0 || !Number.isFinite(input.inventoryItemId)) return null;

  const baseCost = round2Inv(Math.max(0, Number(input.baseUnitCost) || 0));
  const extraCost = round2Inv(Math.max(0, Number(input.extraCostPerUnit) || 0));
  const unitCost = round2Inv(baseCost + extraCost);
  const sellPrice = round2Inv(Math.max(0, Number(input.sellingPrice) || 0));
  const receivedDate =
    input.receivedDate && /^\d{4}-\d{2}-\d{2}$/.test(input.receivedDate)
      ? input.receivedDate
      : todayIsoInv();
  const batchNo = await generateUniqueBatchNo(executor);

  const [res]: any = await executor.query(
    `INSERT INTO inventory_batches (
      batch_no, inventory_item_id, branch_id, source_type,
      purchase_id, purchase_item_id, purchase_invoice_no,
      received_date, base_unit_cost, extra_cost_per_unit, unit_cost,
      selling_price, initial_qty, remaining_qty, status, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    [
      batchNo,
      input.inventoryItemId,
      input.branchId ?? null,
      input.sourceType,
      input.purchaseId ?? null,
      input.purchaseItemId ?? null,
      input.purchaseInvoiceNo ?? null,
      receivedDate,
      baseCost.toFixed(2),
      extraCost.toFixed(2),
      unitCost.toFixed(2),
      sellPrice.toFixed(2),
      qty,
      qty,
      input.notes ?? null,
    ]
  );

  return { id: Number(res.insertId), batchNo };
};

export interface FifoDeductionChunk {
  batchId: number | null;
  batchNo: string;
  sourceType: "opening" | "purchase" | "legacy_sync" | "fallback";
  purchaseInvoiceNo: string | null;
  receivedDate: string | null;
  quantity: number;
  baseUnitCost: number;
  extraCostPerUnit: number;
  unitCost: number;
  lineCost: number;
}

export const deductFifoBatches = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  inventoryItemId: number,
  requestedQty: number,
  fallbackUnitCost: number
): Promise<{
  totalCost: number;
  totalBaseCost: number;
  totalExtraCost: number;
  weightedUnitCost: number;
  chunks: FifoDeductionChunk[];
}> => {
  let remainingToDeduct = Math.max(0, Math.floor(Number(requestedQty) || 0));
  const chunks: FifoDeductionChunk[] = [];
  if (remainingToDeduct <= 0) {
    return {
      totalCost: 0,
      totalBaseCost: 0,
      totalExtraCost: 0,
      weightedUnitCost: fallbackUnitCost,
      chunks,
    };
  }

  const [batchRows]: any = await executor.query(
    `SELECT * FROM inventory_batches
     WHERE inventory_item_id = ? AND remaining_qty > 0 AND status = 'active'
     ORDER BY received_date ASC, id ASC
     FOR UPDATE`,
    [inventoryItemId]
  );

  let totalCost = 0;
  let totalBaseCost = 0;
  let totalExtraCost = 0;

  for (const b of batchRows || []) {
    if (remainingToDeduct <= 0) break;
    const avail = Math.max(0, Number(b.remaining_qty) || 0);
    if (avail <= 0) continue;

    const take = Math.min(remainingToDeduct, avail);
    const nextRem = avail - take;
    const nextStatus = nextRem <= 0 ? "exhausted" : "active";

    await executor.query(
      `UPDATE inventory_batches SET remaining_qty = ?, status = ? WHERE id = ?`,
      [nextRem, nextStatus, Number(b.id)]
    );

    const baseCost = round2Inv(Number(b.base_unit_cost) || 0);
    const extraCost = round2Inv(Number(b.extra_cost_per_unit) || 0);
    const unitCost = round2Inv(Number(b.unit_cost) || baseCost + extraCost);
    const lineCost = round2Inv(take * unitCost);

    totalCost = round2Inv(totalCost + lineCost);
    totalBaseCost = round2Inv(totalBaseCost + round2Inv(take * baseCost));
    totalExtraCost = round2Inv(totalExtraCost + round2Inv(take * extraCost));

    chunks.push({
      batchId: Number(b.id),
      batchNo: String(b.batch_no),
      sourceType: b.source_type || "legacy_sync",
      purchaseInvoiceNo: b.purchase_invoice_no || null,
      receivedDate: b.received_date || null,
      quantity: take,
      baseUnitCost: baseCost,
      extraCostPerUnit: extraCost,
      unitCost,
      lineCost,
    });

    remainingToDeduct -= take;
  }

  // Graceful fallback if legacy stock exists without matching batch rows
  if (remainingToDeduct > 0) {
    const unitCost = round2Inv(Math.max(0, Number(fallbackUnitCost) || 0));
    const lineCost = round2Inv(remainingToDeduct * unitCost);
    totalCost = round2Inv(totalCost + lineCost);
    totalBaseCost = round2Inv(totalBaseCost + lineCost);
    chunks.push({
      batchId: null,
      batchNo: "LEGACY",
      sourceType: "fallback",
      purchaseInvoiceNo: null,
      receivedDate: null,
      quantity: remainingToDeduct,
      baseUnitCost: unitCost,
      extraCostPerUnit: 0,
      unitCost,
      lineCost,
    });
  }

  const weightedUnitCost =
    requestedQty > 0 ? round2Inv(totalCost / requestedQty) : round2Inv(fallbackUnitCost);

  return {
    totalCost,
    totalBaseCost,
    totalExtraCost,
    weightedUnitCost,
    chunks,
  };
};

export const generateUniqueInventorySku = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> } = pool
): Promise<string> => {
  const year = new Date().getFullYear();
  const prefix = `SKU-${year}-`;
  const [rows]: any = await executor.query(
    `SELECT sku FROM inventory_items WHERE sku LIKE ? ORDER BY id DESC LIMIT 50`,
    [`${prefix}%`]
  );
  let maxSeq = 0;
  for (const r of rows || []) {
    const parts = String(r.sku || "").split("-");
    const n = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
  }
  for (let i = maxSeq + 1; i <= maxSeq + 500; i++) {
    const candidate = `${prefix}${String(i).padStart(5, "0")}`;
    const [check]: any = await executor.query(
      "SELECT id FROM inventory_items WHERE sku = ? LIMIT 1",
      [candidate]
    );
    if (!check || check.length === 0) return candidate;
  }
  return `SKU-${Date.now().toString().slice(-8)}`;
};

export const generateUniqueInventoryBarcode = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> } = pool
): Promise<string> => {
  const year = String(new Date().getFullYear()).slice(-2);
  const basePrefix = `89${year}`;
  const [rows]: any = await executor.query(
    `SELECT barcode FROM inventory_items WHERE barcode LIKE ? ORDER BY id DESC LIMIT 50`,
    [`${basePrefix}%`]
  );
  let maxSeq = 0;
  for (const r of rows || []) {
    const raw = String(r.barcode || "");
    if (raw.startsWith(basePrefix)) {
      const n = parseInt(raw.slice(basePrefix.length), 10);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  for (let i = maxSeq + 1; i <= maxSeq + 500; i++) {
    const candidate = `${basePrefix}${String(i).padStart(8, "0")}`;
    const [check]: any = await executor.query(
      "SELECT id FROM inventory_items WHERE barcode = ? LIMIT 1",
      [candidate]
    );
    if (!check || check.length === 0) return candidate;
  }
  return `${basePrefix}${Date.now().toString().slice(-8)}`;
};

/**
 * Ensures the completely standalone `inventory_items` table exists.
 * ZERO link-up or automatic copying from the main website's `products` table.
 */
export const ensureInventoryTable = async (): Promise<void> => {
  if (inventoryInitialized) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inventory_meta (
        meta_key VARCHAR(100) PRIMARY KEY,
        meta_value VARCHAR(255) NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS inventory_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        slug VARCHAR(191) NULL,
        sku VARCHAR(100) NULL,
        barcode VARCHAR(100) NULL,
        category VARCHAR(150) NULL,
        model VARCHAR(191) NULL,
        purchase_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        selling_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        stock INT NOT NULL DEFAULT 0,
        status ENUM('published', 'draft') NOT NULL DEFAULT 'published',
        is_featured TINYINT(1) NOT NULL DEFAULT 0,
        is_upcoming TINYINT(1) NOT NULL DEFAULT 0,
        image VARCHAR(500) NULL,
        description LONGTEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_inv_sku (sku),
        INDEX idx_inv_barcode (barcode),
        INDEX idx_inv_category (category),
        INDEX idx_inv_model (model),
        INDEX idx_inv_status (status),
        INDEX idx_inv_stock (stock)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Add standalone `model` and `barcode` columns safely if upgrading an existing table
    const dbName = process.env.DB_NAME || "solvex_db";
    const [existingCols]: any = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'inventory_items'`,
      [dbName]
    );
    const colSet = new Set(
      (existingCols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase())
    );

    const addIfMissing = async (col: string, def: string) => {
      if (colSet.has(col.toLowerCase())) return;
      try {
        await pool.query(`ALTER TABLE inventory_items ADD COLUMN \`${col}\` ${def}`);
        console.log(`[DB Migration] Added column inventory_items.${col}`);
      } catch (e: any) {
        console.warn(`Could not add inventory_items.${col}:`, e?.message);
      }
    };

    await addIfMissing("model", "VARCHAR(191) NULL AFTER category");
    await addIfMissing("barcode", "VARCHAR(100) NULL AFTER sku");
    await addIfMissing("low_stock_threshold", "INT NOT NULL DEFAULT 5 AFTER stock");
    await addIfMissing("opening_stock_used", "TINYINT(1) NOT NULL DEFAULT 0 AFTER low_stock_threshold");

    // FIFO Inventory Batches table (additive, zero data loss)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inventory_batches (
        id INT AUTO_INCREMENT PRIMARY KEY,
        batch_no VARCHAR(40) NOT NULL UNIQUE,
        inventory_item_id INT NOT NULL,
        branch_id INT NULL,
        source_type ENUM('opening', 'purchase', 'legacy_sync') NOT NULL DEFAULT 'purchase',
        purchase_id INT NULL,
        purchase_item_id INT NULL,
        purchase_invoice_no VARCHAR(50) NULL,
        received_date VARCHAR(20) NOT NULL,
        base_unit_cost DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        extra_cost_per_unit DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        unit_cost DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        selling_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        initial_qty INT NOT NULL DEFAULT 0,
        remaining_qty INT NOT NULL DEFAULT 0,
        status ENUM('active', 'exhausted') NOT NULL DEFAULT 'active',
        notes TEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_ib_item_fifo (inventory_item_id, status, received_date, id),
        INDEX idx_ib_purchase (purchase_id),
        INDEX idx_ib_purchase_item (purchase_item_id),
        INDEX idx_ib_branch (branch_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Audit table linking every sale item to exact FIFO batches consumed
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sale_item_batches (
        id INT AUTO_INCREMENT PRIMARY KEY,
        sale_id INT NOT NULL,
        sale_item_id INT NOT NULL,
        inventory_item_id INT NULL,
        batch_id INT NULL,
        batch_no VARCHAR(40) NOT NULL,
        batch_source_type VARCHAR(30) NOT NULL DEFAULT 'purchase',
        purchase_invoice_no VARCHAR(50) NULL,
        batch_received_date VARCHAR(20) NULL,
        quantity INT NOT NULL DEFAULT 1,
        base_unit_cost DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        extra_cost_per_unit DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        unit_cost DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        unit_selling_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        line_cost DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        line_revenue DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        line_profit DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_sib_sale (sale_id),
        INDEX idx_sib_sale_item (sale_item_id),
        INDEX idx_sib_batch (batch_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Backfill barcodes only for existing rows missing one (safe, non-destructive)
    const [missingBarcodeRows]: any = await pool.query(
      `SELECT id FROM inventory_items WHERE barcode IS NULL OR barcode = '' ORDER BY id ASC LIMIT 500`
    );
    for (const row of missingBarcodeRows || []) {
      const bc = await generateUniqueInventoryBarcode();
      await pool.query("UPDATE inventory_items SET barcode = ? WHERE id = ?", [
        bc,
        row.id,
      ]);
    }

    // One-time safe production backfill: create legacy_sync batches for existing stock > 0
    // and lock opening_stock_used for items that already have stock or purchase history.
    const [metaRows]: any = await pool.query(
      `SELECT meta_value FROM inventory_meta WHERE meta_key = 'fifo_batches_backfill_v1' LIMIT 1`
    );
    if (!metaRows || metaRows.length === 0) {
      const [existingStockItems]: any = await pool.query(
        `SELECT i.id, i.stock, i.purchase_price, i.selling_price, i.price, i.created_at,
                (SELECT COUNT(*) FROM inventory_batches b WHERE b.inventory_item_id = i.id) AS batch_cnt
         FROM inventory_items i`
      );
      for (const item of existingStockItems || []) {
        const qty = Math.max(0, Number(item.stock) || 0);
        const batchCnt = Number(item.batch_cnt) || 0;
        if (qty > 0 && batchCnt === 0) {
          const buy = Number(item.purchase_price) || 0;
          const sell =
            Number(item.selling_price) > 0
              ? Number(item.selling_price)
              : Number(item.price) || 0;
          const dt = item.created_at
            ? new Date(item.created_at).toISOString().slice(0, 10)
            : todayIsoInv();
          await createInventoryBatch(pool, {
            inventoryItemId: Number(item.id),
            branchId: null,
            sourceType: "legacy_sync",
            receivedDate: dt,
            baseUnitCost: buy,
            extraCostPerUnit: 0,
            sellingPrice: sell,
            qty,
            notes: "Auto-migrated existing production stock",
          });
          await pool.query(
            "UPDATE inventory_items SET opening_stock_used = 1 WHERE id = ?",
            [Number(item.id)]
          );
        }
      }

      // Also backfill branch_inventory stock > 0 if present
      try {
        await ensureBranchTables();
        const [brStockRows]: any = await pool.query(
          `SELECT bi.branch_id, bi.inventory_item_id, bi.stock, bi.purchase_price, bi.selling_price
           FROM branch_inventory bi
           WHERE bi.stock > 0`
        );
        for (const br of brStockRows || []) {
          const [existsBr]: any = await pool.query(
            "SELECT id FROM inventory_batches WHERE inventory_item_id = ? AND branch_id = ? LIMIT 1",
            [Number(br.inventory_item_id), Number(br.branch_id)]
          );
          if (!existsBr || existsBr.length === 0) {
            await createInventoryBatch(pool, {
              inventoryItemId: Number(br.inventory_item_id),
              branchId: Number(br.branch_id),
              sourceType: "legacy_sync",
              receivedDate: todayIsoInv(),
              baseUnitCost: Number(br.purchase_price) || 0,
              extraCostPerUnit: 0,
              sellingPrice: Number(br.selling_price) || 0,
              qty: Number(br.stock) || 0,
              notes: "Auto-migrated existing branch stock",
            });
            await pool.query(
              "UPDATE inventory_items SET opening_stock_used = 1 WHERE id = ?",
              [Number(br.inventory_item_id)]
            );
          }
        }
      } catch {
        // branch_inventory may not exist on fresh DB
      }

      // Lock opening_stock_used on any item that already has purchase_items history
      try {
        await pool.query(`
          UPDATE inventory_items i
          INNER JOIN (SELECT DISTINCT product_id FROM purchase_items WHERE product_id IS NOT NULL) pi
            ON pi.product_id = i.id
          SET i.opening_stock_used = 1
        `);
      } catch {
        // purchase_items may not exist yet
      }

      await pool.query(
        "INSERT INTO inventory_meta (meta_key, meta_value) VALUES ('fifo_batches_backfill_v1', '1') ON DUPLICATE KEY UPDATE meta_value = '1'"
      );
      console.log("[DB Migration] Completed safe FIFO batch backfill v1");
    }

    // Mark table independent so legacy copy flag never triggers
    await pool.query(
      "INSERT INTO inventory_meta (meta_key, meta_value) VALUES ('initial_copy_done', '1') ON DUPLICATE KEY UPDATE meta_value = '1'"
    );

    inventoryInitialized = true;
  } catch (err: any) {
    console.error("ensureInventoryTable Error:", err?.message || err);
  }
};

const normalizeInventoryItem = (row: any) => {
  const purchasePrice = Number(row.purchase_price) || 0;
  const sellingPrice =
    Number(row.selling_price) > 0 ? Number(row.selling_price) : Number(row.price) || 0;
  const stock = Number(row.stock) || 0;

  return {
    id: Number(row.id),
    title: row.title || "",
    slug: row.slug || null,
    sku: row.sku || null,
    barcode: row.barcode || null,
    category: row.category || "",
    model: row.model || "",
    purchase_price: purchasePrice,
    selling_price: sellingPrice,
    price: sellingPrice,
    stock,
    low_stock_threshold:
      row.low_stock_threshold !== undefined && row.low_stock_threshold !== null
        ? Math.max(0, Number(row.low_stock_threshold) || 0)
        : 5,
    opening_stock_used: Boolean(row.opening_stock_used),
    status: row.status === "draft" ? "draft" : "published",
    image: row.image || null,
    description: row.description || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
};

export const getNextInventorySku = async (
  _req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureInventoryTable();
    const [sku, barcode] = await Promise.all([
      generateUniqueInventorySku(),
      generateUniqueInventoryBarcode(),
    ]);
    res.json({ success: true, sku, barcode });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: "Failed to generate SKU/Barcode",
      error: error.message,
    });
  }
};

export const getInventoryItems = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureInventoryTable();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const category =
      typeof req.query.category === "string" ? req.query.category.trim() : "";
    const stockFilter =
      typeof req.query.stockFilter === "string" ? req.query.stockFilter.trim() : "";
    const sortBy = typeof req.query.sortBy === "string" ? req.query.sortBy.trim() : "newest";
    const thresholdRaw = Number(req.query.lowStockThreshold);
    const lowStockThreshold =
      Number.isFinite(thresholdRaw) && thresholdRaw >= 1 && thresholdRaw <= 1000
        ? Math.floor(thresholdRaw)
        : 5;

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(title LIKE ? OR sku LIKE ? OR barcode LIKE ? OR category LIKE ? OR model LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    if (category && category !== "all") {
      whereClauses.push("category = ?");
      params.push(category);
    }

    if (stockFilter === "in_stock") {
      whereClauses.push("stock > 0");
    } else if (stockFilter === "low_stock") {
      whereClauses.push("stock > 0 AND stock <= ?");
      params.push(lowStockThreshold);
    } else if (stockFilter === "out_of_stock") {
      whereClauses.push("stock <= 0");
    }

    const orderMap: Record<string, string> = {
      newest: "id DESC",
      oldest: "id ASC",
      name_asc: "title ASC, id DESC",
      stock_asc: "stock ASC, title ASC",
      stock_desc: "stock DESC, title ASC",
      price_desc: "COALESCE(NULLIF(selling_price, 0), price) DESC, id DESC",
      price_asc: "COALESCE(NULLIF(selling_price, 0), price) ASC, id DESC",
      cost_desc: "purchase_price DESC, id DESC",
    };
    const orderBySql = orderMap[sortBy] || orderMap.newest;
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    // Explicit lightweight column projection — excludes giant legacy CMS columns
    // (features, gallery_images, datasheet_specs, brochures, translations, full description)
    // so list responses stay tiny and ultra-fast.
    const LIST_COLS = `id, title, slug, sku, barcode, category, model, purchase_price, selling_price, price, stock, low_stock_threshold, opening_stock_used, status, image, LEFT(description, 160) AS description, created_at, updated_at`;

    // Fetch matching rows (stock filter applied below using total_stock = main + branches)
    const baseWhereClauses: string[] = [];
    const baseParams: any[] = [];
    if (search) {
      baseWhereClauses.push(
        "(title LIKE ? OR sku LIKE ? OR barcode LIKE ? OR category LIKE ? OR model LIKE ?)"
      );
      const like = `%${search}%`;
      baseParams.push(like, like, like, like, like);
    }
    if (category && category !== "all") {
      baseWhereClauses.push("category = ?");
      baseParams.push(category);
    }
    const baseWhereSql =
      baseWhereClauses.length > 0 ? `WHERE ${baseWhereClauses.join(" AND ")}` : "";
    const hasFilter = baseWhereClauses.length > 0;

    // Run independent queries in parallel for minimum latency
    const [rowsResult, biResult, batchResult, statsRowsResult, catResult] = await Promise.all([
      pool.query(
        `SELECT ${LIST_COLS} FROM inventory_items ${baseWhereSql} ORDER BY ${orderBySql}`,
        baseParams
      ),
      ensureBranchTables()
        .then(() =>
          pool.query(`
            SELECT bi.inventory_item_id, bi.branch_id, bi.stock,
                   b.name AS branch_name, b.branch_code, b.is_main
            FROM branch_inventory bi
            INNER JOIN branches b ON b.id = bi.branch_id
            WHERE bi.stock > 0
            ORDER BY b.is_main DESC, b.name ASC
          `)
        )
        .catch(() => [[]]),
      pool
        .query(`
          SELECT inventory_item_id, batch_no, source_type, received_date,
                 base_unit_cost, extra_cost_per_unit, unit_cost, selling_price,
                 initial_qty, remaining_qty, status
          FROM inventory_batches
          ORDER BY received_date ASC, id ASC
        `)
        .catch(() => [[]]),
      hasFilter
        ? pool.query(
            `SELECT id, stock, low_stock_threshold, purchase_price, selling_price, price FROM inventory_items`
          )
        : Promise.resolve([null]),
      hasFilter
        ? pool.query(
            "SELECT DISTINCT category FROM inventory_items WHERE category IS NOT NULL AND category != '' ORDER BY category ASC"
          )
        : Promise.resolve([null]),
    ]);

    const rows: any[] = (rowsResult as any)?.[0] || [];
    const biRows: any[] = (biResult as any)?.[0] || [];
    const allBatchRows: any[] = (batchResult as any)?.[0] || [];

    // Summarize FIFO batches per inventory item
    const batchSummaryMap = new Map<
      number,
      {
        totalBatches: number;
        activeBatches: number;
        totalRemainingCost: number;
        totalRemainingQty: number;
        fifoNextCost: number | null;
        activePreview: Array<{
          batchNo: string;
          sourceType: string;
          receivedDate: string;
          remainingQty: number;
          baseUnitCost: number;
          extraCostPerUnit: number;
          unitCost: number;
        }>;
      }
    >();
    for (const b of allBatchRows) {
      const iid = Number(b.inventory_item_id);
      if (!batchSummaryMap.has(iid)) {
        batchSummaryMap.set(iid, {
          totalBatches: 0,
          activeBatches: 0,
          totalRemainingCost: 0,
          totalRemainingQty: 0,
          fifoNextCost: null,
          activePreview: [],
        });
      }
      const entry = batchSummaryMap.get(iid)!;
      entry.totalBatches += 1;
      const rem = Math.max(0, Number(b.remaining_qty) || 0);
      if (rem > 0 && b.status === "active") {
        const unitCost = Number(b.unit_cost) || 0;
        entry.activeBatches += 1;
        entry.totalRemainingQty += rem;
        entry.totalRemainingCost = round2Inv(entry.totalRemainingCost + rem * unitCost);
        if (entry.fifoNextCost === null) entry.fifoNextCost = unitCost;
        if (entry.activePreview.length < 10) {
          entry.activePreview.push({
            batchNo: String(b.batch_no),
            sourceType: String(b.source_type || "purchase"),
            receivedDate: String(b.received_date || ""),
            remainingQty: rem,
            baseUnitCost: Number(b.base_unit_cost) || 0,
            extraCostPerUnit: Number(b.extra_cost_per_unit) || 0,
            unitCost,
          });
        }
      }
    }

    const branchMap = new Map<
      number,
      {
        totalBranchStock: number;
        branches: Array<{
          branchId: number;
          branchName: string;
          branchCode: string;
          isMain: boolean;
          stock: number;
        }>;
      }
    >();
    for (const bi of biRows) {
      const iid = Number(bi.inventory_item_id);
      const qty = Math.max(0, Number(bi.stock) || 0);
      if (!branchMap.has(iid)) {
        branchMap.set(iid, { totalBranchStock: 0, branches: [] });
      }
      const entry = branchMap.get(iid)!;
      entry.totalBranchStock += qty;
      entry.branches.push({
        branchId: Number(bi.branch_id),
        branchName: bi.branch_name,
        branchCode: bi.branch_code,
        isMain: Boolean(bi.is_main),
        stock: qty,
      });
    }

    // Reuse already-fetched rows when unfiltered (saves an entire DB query!)
    const allItemsForStats: any[] = hasFilter
      ? (statsRowsResult as any)?.[0] || []
      : rows;

    let totalStockUnits = 0;
    let mainStockUnits = 0;
    let branchStockUnits = 0;
    let totalCostValue = 0;
    let totalSellingValue = 0;
    let inStockCount = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;

    const catSet = new Set<string>();
    for (const r of allItemsForStats) {
      if (!hasFilter && r.category) catSet.add(String(r.category));
      const iid = Number(r.id);
      const mainQty = Math.max(0, Number(r.stock) || 0);
      const brQty = branchMap.get(iid)?.totalBranchStock || 0;
      const totQty = mainQty + brQty;
      const buy = Number(r.purchase_price) || 0;
      const sell = Number(r.selling_price) > 0 ? Number(r.selling_price) : Number(r.price) || 0;
      const itemThreshold =
        r.low_stock_threshold !== undefined && r.low_stock_threshold !== null
          ? Math.max(0, Number(r.low_stock_threshold) || 0)
          : lowStockThreshold;
      const bs = batchSummaryMap.get(iid);

      mainStockUnits += mainQty;
      branchStockUnits += brQty;
      totalStockUnits += totQty;
      if (totQty > 0) {
        // Use exact FIFO batch valuation when batches exist
        const costVal =
          bs && bs.totalRemainingQty > 0
            ? bs.totalRemainingCost + Math.max(0, totQty - bs.totalRemainingQty) * buy
            : totQty * buy;
        totalCostValue = round2Inv(totalCostValue + costVal);
        totalSellingValue = round2Inv(totalSellingValue + totQty * sell);
        inStockCount += 1;
        if (itemThreshold > 0 && totQty <= itemThreshold) lowStockCount += 1;
      } else {
        outOfStockCount += 1;
      }
    }

    const enrichedRows = rows
      .map((row: any) => {
        const norm = normalizeInventoryItem(row);
        const brInfo = branchMap.get(norm.id);
        const branchStock = brInfo?.totalBranchStock || 0;
        const totalStock = norm.stock + branchStock;
        const bs = batchSummaryMap.get(norm.id);
        const itemThreshold = norm.low_stock_threshold ?? lowStockThreshold;
        const isLowStock =
          totalStock > 0 && itemThreshold > 0 && totalStock <= itemThreshold;
        return {
          ...norm,
          branch_stock: branchStock,
          total_stock: totalStock,
          branch_breakdown: brInfo?.branches || [],
          batch_count: bs?.totalBatches || 0,
          active_batch_count: bs?.activeBatches || 0,
          fifo_next_cost: bs?.fifoNextCost ?? norm.purchase_price,
          active_batches: bs?.activePreview || [],
          is_low_stock: isLowStock,
        };
      })
      .filter((item: any) => {
        if (stockFilter === "in_stock") return item.total_stock > 0;
        if (stockFilter === "low_stock") return item.is_low_stock;
        if (stockFilter === "out_of_stock") return item.total_stock <= 0;
        return true;
      });

    if (sortBy === "stock_asc") {
      enrichedRows.sort((a: any, b: any) => a.total_stock - b.total_stock);
    } else if (sortBy === "stock_desc") {
      enrichedRows.sort((a: any, b: any) => b.total_stock - a.total_stock);
    }

    const categories = hasFilter
      ? ((catResult as any)?.[0] || []).map((c: any) => c.category)
      : Array.from(catSet).sort((a, b) => a.localeCompare(b));

    void whereSql;

    res.json({
      success: true,
      data: enrichedRows,
      categories,
      stats: {
        totalItems: allItemsForStats.length,
        totalStockUnits,
        mainStockUnits,
        branchStockUnits,
        totalCostValue,
        totalSellingValue,
        expectedProfit: Math.max(0, totalSellingValue - totalCostValue),
        inStockCount,
        lowStockCount,
        outOfStockCount,
      },
    });
  } catch (error: any) {
    console.error("getInventoryItems Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load inventory items",
      error: error.message,
    });
  }
};

export const getInventoryItemById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureInventoryTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid inventory item ID" });
      return;
    }

    const [rows]: any = await pool.query(
      "SELECT * FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );

    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Inventory item not found" });
      return;
    }

    res.json({ success: true, data: normalizeInventoryItem(rows[0]) });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: "Failed to load inventory item",
      error: error.message,
    });
  }
};

export const createInventoryItem = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureInventoryTable();
    const body = req.body || {};

    // Auto-generate SKU & Barcode whenever left blank
    let finalSku = body.sku ? String(body.sku).trim() : "";
    if (!finalSku) {
      finalSku = await generateUniqueInventorySku();
    } else {
      const [exists]: any = await pool.query(
        "SELECT id FROM inventory_items WHERE sku = ? LIMIT 1",
        [finalSku]
      );
      if (exists && exists.length > 0) {
        res.status(400).json({
          success: false,
          message: `SKU "${finalSku}" already exists in inventory.`,
        });
        return;
      }
    }

    let finalBarcode = body.barcode ? String(body.barcode).trim() : "";
    if (!finalBarcode) {
      finalBarcode = await generateUniqueInventoryBarcode();
    } else {
      const [existsBc]: any = await pool.query(
        "SELECT id FROM inventory_items WHERE barcode = ? LIMIT 1",
        [finalBarcode]
      );
      if (existsBc && existsBc.length > 0) {
        res.status(400).json({
          success: false,
          message: `Barcode "${finalBarcode}" already exists in inventory.`,
        });
        return;
      }
    }

    // All fields are optional — fallback cleanly if product name is omitted
    const rawTitle = String(body.title ?? body.name ?? "").trim();
    const cleanTitle = rawTitle || `Item ${finalSku}`;
    const category = String(body.category || "").trim() || null;
    const model = String(body.model || "").trim() || null;
    const buyStr = toMoneyString(body.purchasePrice ?? body.purchase_price, "0.00");
    const sellStr = toMoneyString(
      body.sellingPrice ?? body.selling_price ?? body.price,
      "0.00"
    );
    // Strict opening stock control:
    // Stock is ONLY added at creation when "Already have in stock / warehouse" is checked.
    // Otherwise stock starts at 0 and can only increase via Purchase POS.
    const hasOpeningStock = Boolean(body.hasOpeningStock ?? body.alreadyInStock);
    const openingQty = hasOpeningStock
      ? Math.max(0, Math.floor(Number(body.stock ?? body.openingStock) || 0))
      : 0;
    const rawBranchId = body.branchId ? Number(body.branchId) : null;
    const targetBranchId =
      hasOpeningStock && openingQty > 0 && rawBranchId && Number.isFinite(rawBranchId)
        ? rawBranchId
        : null;

    let validatedBranchId: number | null = null;
    if (targetBranchId) {
      await ensureBranchTables();
      const [brRows]: any = await pool.query(
        "SELECT id FROM branches WHERE id = ? LIMIT 1",
        [targetBranchId]
      );
      if (brRows && brRows.length > 0) {
        validatedBranchId = Number(brRows[0].id);
      }
    }

    // If opening stock is assigned to a specific branch, keep main inventory stock at 0
    // and place the opening stock directly inside that branch's inventory.
    const mainInitialStock = validatedBranchId ? 0 : openingQty;
    const rawThreshold = body.lowStockThreshold ?? body.low_stock_threshold;
    const lowStockThreshold =
      rawThreshold !== undefined && rawThreshold !== null && rawThreshold !== ""
        ? Math.max(0, Math.floor(Number(rawThreshold) || 0))
        : 5;
    const openingStockUsed = openingQty > 0 ? 1 : 0;

    const slug = `${slugify(cleanTitle)}-${Date.now().toString().slice(-4)}`;
    const image = body.image ? String(body.image).trim() : null;
    const description = body.description ? String(body.description).trim() : null;

    const [result]: any = await pool.query(
      `INSERT INTO inventory_items
        (title, slug, sku, barcode, category, model, purchase_price, selling_price, price, stock, low_stock_threshold, opening_stock_used, status, image, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?)`,
      [
        cleanTitle,
        slug,
        finalSku,
        finalBarcode,
        category,
        model,
        buyStr,
        sellStr,
        sellStr,
        mainInitialStock,
        lowStockThreshold,
        openingStockUsed,
        image,
        description,
      ]
    );

    const newItemId = Number(result.insertId);
    if (validatedBranchId && openingQty > 0) {
      await pool.query(
        `INSERT INTO branch_inventory
          (branch_id, inventory_item_id, title, sku, category, image, purchase_price, selling_price, stock)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           stock = stock + VALUES(stock),
           title = VALUES(title),
           sku = VALUES(sku),
           category = VALUES(category),
           image = VALUES(image),
           purchase_price = VALUES(purchase_price),
           selling_price = VALUES(selling_price)`,
        [
          validatedBranchId,
          newItemId,
          cleanTitle,
          finalSku,
          category,
          image,
          buyStr,
          sellStr,
          openingQty,
        ]
      );
    }

    // Automatically create FIFO Opening Batch when opening stock is added
    let createdBatch: { id: number; batchNo: string } | null = null;
    if (openingQty > 0) {
      createdBatch = await createInventoryBatch(pool, {
        inventoryItemId: newItemId,
        branchId: validatedBranchId,
        sourceType: "opening",
        receivedDate: todayIsoInv(),
        baseUnitCost: Number(buyStr) || 0,
        extraCostPerUnit: 0,
        sellingPrice: Number(sellStr) || 0,
        qty: openingQty,
        notes: validatedBranchId
          ? "Opening stock added directly to branch"
          : "Opening stock added to Main Warehouse",
      });
    }

    const [created]: any = await pool.query(
      "SELECT * FROM inventory_items WHERE id = ? LIMIT 1",
      [newItemId]
    );

    res.status(201).json({
      success: true,
      message: validatedBranchId
        ? `Inventory item added with ${openingQty} opening unit(s) in selected branch${
            createdBatch ? ` (Batch ${createdBatch.batchNo})` : ""
          }.`
        : openingQty > 0
        ? `Inventory item added with ${openingQty} opening unit(s) in Main Warehouse${
            createdBatch ? ` (Batch ${createdBatch.batchNo})` : ""
          }.`
        : "Inventory item added (stock: 0). Add stock via Purchase POS or one-time Opening Stock in Edit.",
      data: normalizeInventoryItem(created[0]),
      batch: createdBatch,
    });
  } catch (error: any) {
    console.error("createInventoryItem Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to add inventory item",
      error: error.message,
    });
  }
};

export const updateInventoryItem = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureInventoryTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid inventory item ID" });
      return;
    }

    const [existingRows]: any = await pool.query(
      "SELECT * FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Inventory item not found" });
      return;
    }
    const existing = existingRows[0];
    const body = req.body || {};

    let nextSku =
      body.sku !== undefined ? String(body.sku || "").trim() : existing.sku;
    if (!nextSku) nextSku = await generateUniqueInventorySku();
    if (nextSku !== existing.sku) {
      const [dup]: any = await pool.query(
        "SELECT id FROM inventory_items WHERE sku = ? AND id != ? LIMIT 1",
        [nextSku, id]
      );
      if (dup && dup.length > 0) {
        res.status(400).json({
          success: false,
          message: `SKU "${nextSku}" already exists in inventory.`,
        });
        return;
      }
    }

    let nextBarcode =
      body.barcode !== undefined ? String(body.barcode || "").trim() : existing.barcode;
    if (!nextBarcode) nextBarcode = await generateUniqueInventoryBarcode();
    if (nextBarcode !== existing.barcode) {
      const [dupBc]: any = await pool.query(
        "SELECT id FROM inventory_items WHERE barcode = ? AND id != ? LIMIT 1",
        [nextBarcode, id]
      );
      if (dupBc && dupBc.length > 0) {
        res.status(400).json({
          success: false,
          message: `Barcode "${nextBarcode}" already exists in inventory.`,
        });
        return;
      }
    }

    const nextTitle =
      body.title !== undefined || body.name !== undefined
        ? String(body.title ?? body.name ?? "").trim() || `Item ${nextSku}`
        : existing.title;

    const nextCategory =
      body.category !== undefined
        ? String(body.category || "").trim() || null
        : existing.category;
    const nextModel =
      body.model !== undefined
        ? String(body.model || "").trim() || null
        : existing.model;

    const rawBuy =
      body.purchasePrice !== undefined
        ? body.purchasePrice
        : body.purchase_price;
    const rawSell =
      body.sellingPrice !== undefined
        ? body.sellingPrice
        : body.selling_price !== undefined
        ? body.selling_price
        : body.price;

    const nextBuy =
      rawBuy !== undefined
        ? toMoneyString(rawBuy, "0.00")
        : toMoneyString(existing.purchase_price, "0.00");
    const nextSell =
      rawSell !== undefined
        ? toMoneyString(rawSell, "0.00")
        : toMoneyString(existing.selling_price || existing.price, "0.00");
    const rawThreshold =
      body.lowStockThreshold !== undefined
        ? body.lowStockThreshold
        : body.low_stock_threshold;
    const nextLowStockThreshold =
      rawThreshold !== undefined && rawThreshold !== null && rawThreshold !== ""
        ? Math.max(0, Math.floor(Number(rawThreshold) || 0))
        : Math.max(0, Number(existing.low_stock_threshold ?? 5) || 0);

    // One-time Opening Stock allowed in Edit ONLY when total_stock === 0 AND opening_stock_used === 0
    const existingMainStock = Math.max(0, Number(existing.stock) || 0);
    let existingBranchStock = 0;
    try {
      await ensureBranchTables();
      const [brSumRows]: any = await pool.query(
        "SELECT COALESCE(SUM(stock), 0) AS total_br FROM branch_inventory WHERE inventory_item_id = ?",
        [id]
      );
      existingBranchStock = Math.max(0, Number(brSumRows?.[0]?.total_br) || 0);
    } catch {}
    const existingTotalStock = existingMainStock + existingBranchStock;
    const alreadyUsedOpening = Boolean(existing.opening_stock_used);

    const wantsOpening = Boolean(body.hasOpeningStock ?? body.alreadyInStock);
    const requestedOpeningQty = wantsOpening
      ? Math.max(0, Math.floor(Number(body.openingStock ?? body.stock) || 0))
      : 0;

    let appliedOpeningQty = 0;
    let appliedBranchId: number | null = null;
    let createdBatch: { id: number; batchNo: string } | null = null;

    if (wantsOpening && requestedOpeningQty > 0) {
      if (existingTotalStock > 0 || alreadyUsedOpening) {
        res.status(400).json({
          success: false,
          message:
            "Opening stock can only be added once when stock is 0. Use Purchase POS to add more stock.",
        });
        return;
      }

      const rawBrId = body.branchId ? Number(body.branchId) : null;
      if (rawBrId && Number.isFinite(rawBrId)) {
        const [brRows]: any = await pool.query(
          "SELECT id FROM branches WHERE id = ? LIMIT 1",
          [rawBrId]
        );
        if (brRows && brRows.length > 0) {
          appliedBranchId = Number(brRows[0].id);
        }
      }
      appliedOpeningQty = requestedOpeningQty;
    }

    const nextStock =
      appliedOpeningQty > 0 && !appliedBranchId ? appliedOpeningQty : existingMainStock;
    const nextOpeningUsed = alreadyUsedOpening || appliedOpeningQty > 0 ? 1 : 0;

    const nextImage =
      body.image !== undefined
        ? body.image
          ? String(body.image).trim()
          : null
        : existing.image;
    const nextDescription =
      body.description !== undefined
        ? body.description
          ? String(body.description).trim()
          : null
        : existing.description;

    await pool.query(
      `UPDATE inventory_items
       SET title = ?, sku = ?, barcode = ?, category = ?, model = ?,
           purchase_price = ?, selling_price = ?, price = ?,
           stock = ?, low_stock_threshold = ?, opening_stock_used = ?,
           image = ?, description = ?
       WHERE id = ?`,
      [
        nextTitle,
        nextSku,
        nextBarcode,
        nextCategory,
        nextModel,
        nextBuy,
        nextSell,
        nextSell,
        nextStock,
        nextLowStockThreshold,
        nextOpeningUsed,
        nextImage,
        nextDescription,
        id,
      ]
    );

    if (appliedOpeningQty > 0) {
      if (appliedBranchId) {
        await pool.query(
          `INSERT INTO branch_inventory
            (branch_id, inventory_item_id, title, sku, category, image, purchase_price, selling_price, stock)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             stock = stock + VALUES(stock),
             title = VALUES(title),
             sku = VALUES(sku),
             category = VALUES(category),
             image = VALUES(image),
             purchase_price = VALUES(purchase_price),
             selling_price = VALUES(selling_price)`,
          [
            appliedBranchId,
            id,
            nextTitle,
            nextSku,
            nextCategory,
            nextImage,
            nextBuy,
            nextSell,
            appliedOpeningQty,
          ]
        );
      }

      createdBatch = await createInventoryBatch(pool, {
        inventoryItemId: id,
        branchId: appliedBranchId,
        sourceType: "opening",
        receivedDate: todayIsoInv(),
        baseUnitCost: Number(nextBuy) || 0,
        extraCostPerUnit: 0,
        sellingPrice: Number(nextSell) || 0,
        qty: appliedOpeningQty,
        notes: appliedBranchId
          ? "One-time opening stock added via Edit (Branch)"
          : "One-time opening stock added via Edit (Main Warehouse)",
      });
    }

    const [updated]: any = await pool.query(
      "SELECT * FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );

    res.json({
      success: true,
      message: createdBatch
        ? `Updated! One-time opening stock of ${appliedOpeningQty} unit(s) added as Batch ${createdBatch.batchNo}. Future stock must use Purchase POS.`
        : "Inventory item updated successfully.",
      data: normalizeInventoryItem(updated[0]),
      batch: createdBatch,
    });
  } catch (error: any) {
    console.error("updateInventoryItem Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update inventory item",
      error: error.message,
    });
  }
};

export const adjustInventoryStock = async (
  _req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  res.status(400).json({
    success: false,
    message:
      "Manual stock adjustment is disabled. Add stock through Purchase POS (or Opening Stock when creating a new product).",
  });
};

export const getInventoryItemBatches = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureInventoryTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid inventory item ID" });
      return;
    }

    const [itemRows]: any = await pool.query(
      "SELECT id, title, sku, barcode, category, model, purchase_price, selling_price, price, stock, low_stock_threshold, opening_stock_used FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );
    if (!itemRows || itemRows.length === 0) {
      res.status(404).json({ success: false, message: "Inventory item not found" });
      return;
    }

    await ensureBranchTables().catch(() => {});
    const [batchRows]: any = await pool.query(
      `SELECT b.*, br.name AS branch_name, br.branch_code
       FROM inventory_batches b
       LEFT JOIN branches br ON br.id = b.branch_id
       WHERE b.inventory_item_id = ?
       ORDER BY b.received_date ASC, b.id ASC`,
      [id]
    );

    // Count sold units per batch from sale_item_batches
    const batchIds = (batchRows || []).map((b: any) => Number(b.id));
    const soldMap = new Map<number, { qtySold: number; revenue: number; profit: number }>();
    if (batchIds.length > 0) {
      const [soldRows]: any = await pool.query(
        `SELECT batch_id,
                COALESCE(SUM(quantity), 0) AS qty_sold,
                COALESCE(SUM(line_revenue), 0) AS revenue,
                COALESCE(SUM(line_profit), 0) AS profit
         FROM sale_item_batches
         WHERE batch_id IN (?)
         GROUP BY batch_id`,
        [batchIds]
      );
      for (const s of soldRows || []) {
        soldMap.set(Number(s.batch_id), {
          qtySold: Number(s.qty_sold) || 0,
          revenue: round2Inv(Number(s.revenue) || 0),
          profit: round2Inv(Number(s.profit) || 0),
        });
      }
    }

    const batches = (batchRows || []).map((b: any) => {
      const bid = Number(b.id);
      const soldInfo = soldMap.get(bid);
      return {
        id: bid,
        batchNo: String(b.batch_no),
        inventoryItemId: Number(b.inventory_item_id),
        branchId: b.branch_id ? Number(b.branch_id) : null,
        branchName: b.branch_name || "Main Warehouse",
        branchCode: b.branch_code || null,
        sourceType: b.source_type || "purchase",
        purchaseId: b.purchase_id ? Number(b.purchase_id) : null,
        purchaseItemId: b.purchase_item_id ? Number(b.purchase_item_id) : null,
        purchaseInvoiceNo: b.purchase_invoice_no || null,
        receivedDate: b.received_date,
        baseUnitCost: Number(b.base_unit_cost) || 0,
        extraCostPerUnit: Number(b.extra_cost_per_unit) || 0,
        unitCost: Number(b.unit_cost) || 0,
        sellingPrice: Number(b.selling_price) || 0,
        initialQty: Number(b.initial_qty) || 0,
        remainingQty: Number(b.remaining_qty) || 0,
        qtySold: soldInfo?.qtySold || 0,
        soldRevenue: soldInfo?.revenue || 0,
        soldProfit: soldInfo?.profit || 0,
        status: b.status === "exhausted" || Number(b.remaining_qty) <= 0 ? "exhausted" : "active",
        notes: b.notes || null,
        createdAt: b.created_at,
      };
    });

    const active = batches.filter((b: any) => b.status === "active" && b.remainingQty > 0);
    const totalRemainingQty = active.reduce((s: number, b: any) => s + b.remainingQty, 0);
    const totalCostValue = round2Inv(
      active.reduce((s: number, b: any) => s + b.remainingQty * b.unitCost, 0)
    );
    const latestSellPrice =
      Number(itemRows[0].selling_price) > 0
        ? Number(itemRows[0].selling_price)
        : Number(itemRows[0].price) || 0;

    res.json({
      success: true,
      item: normalizeInventoryItem(itemRows[0]),
      batches,
      summary: {
        totalBatches: batches.length,
        activeBatches: active.length,
        exhaustedBatches: batches.length - active.length,
        totalRemainingQty,
        totalCostValue,
        latestSellingPrice: latestSellPrice,
        fifoNextBatchNo: active[0]?.batchNo || null,
        fifoNextCost: active[0]?.unitCost ?? Number(itemRows[0].purchase_price ?? 0),
      },
    });
  } catch (error: any) {
    console.error("getInventoryItemBatches Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load product batches",
      error: error.message,
    });
  }
};

export const deleteInventoryItem = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureInventoryTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid inventory item ID" });
      return;
    }

    const [existing]: any = await pool.query(
      "SELECT id, title FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );
    if (!existing || existing.length === 0) {
      res.status(404).json({ success: false, message: "Inventory item not found" });
      return;
    }

    await pool.query("DELETE FROM inventory_items WHERE id = ?", [id]);

    res.json({
      success: true,
      message: `"${existing[0].title}" removed from inventory.`,
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: "Failed to delete inventory item",
      error: error.message,
    });
  }
};
