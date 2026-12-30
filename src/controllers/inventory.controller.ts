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
    const LIST_COLS = `id, title, slug, sku, barcode, category, model, purchase_price, selling_price, price, stock, status, image, LEFT(description, 160) AS description, created_at, updated_at`;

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
    const [rowsResult, biResult, statsRowsResult, catResult] = await Promise.all([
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
      hasFilter
        ? pool.query(
            `SELECT id, stock, purchase_price, selling_price, price FROM inventory_items`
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
      const mainQty = Math.max(0, Number(r.stock) || 0);
      const brQty = branchMap.get(Number(r.id))?.totalBranchStock || 0;
      const totQty = mainQty + brQty;
      const buy = Number(r.purchase_price) || 0;
      const sell = Number(r.selling_price) > 0 ? Number(r.selling_price) : Number(r.price) || 0;

      mainStockUnits += mainQty;
      branchStockUnits += brQty;
      totalStockUnits += totQty;
      if (totQty > 0) {
        totalCostValue += totQty * buy;
        totalSellingValue += totQty * sell;
        inStockCount += 1;
        if (totQty <= lowStockThreshold) lowStockCount += 1;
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
        return {
          ...norm,
          branch_stock: branchStock,
          total_stock: totalStock,
          branch_breakdown: brInfo?.branches || [],
        };
      })
      .filter((item: any) => {
        if (stockFilter === "in_stock") return item.total_stock > 0;
        if (stockFilter === "low_stock")
          return item.total_stock > 0 && item.total_stock <= lowStockThreshold;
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

    const slug = `${slugify(cleanTitle)}-${Date.now().toString().slice(-4)}`;
    const image = body.image ? String(body.image).trim() : null;
    const description = body.description ? String(body.description).trim() : null;

    const [result]: any = await pool.query(
      `INSERT INTO inventory_items
        (title, slug, sku, barcode, category, model, purchase_price, selling_price, price, stock, status, image, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?)`,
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

    const [created]: any = await pool.query(
      "SELECT * FROM inventory_items WHERE id = ? LIMIT 1",
      [newItemId]
    );

    res.status(201).json({
      success: true,
      message: validatedBranchId
        ? `Inventory item added with ${openingQty} opening unit(s) placed in selected branch.`
        : openingQty > 0
        ? `Inventory item added with ${openingQty} opening unit(s) in Main Warehouse.`
        : "Inventory item added (stock: 0). Add stock via Purchase POS.",
      data: normalizeInventoryItem(created[0]),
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
    // Stock cannot be modified when editing a product (must use Purchase POS / Stock Transfer)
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
        nextImage,
        nextDescription,
        id,
      ]
    );

    const [updated]: any = await pool.query(
      "SELECT * FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );

    res.json({
      success: true,
      message: "Inventory item updated successfully.",
      data: normalizeInventoryItem(updated[0]),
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
