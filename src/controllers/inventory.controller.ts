import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";
import { ensureProductsColumns } from "./product.controller.js";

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
  const [rows]: any = await executor.query(
    `SELECT sku FROM inventory_items WHERE sku LIKE ? ORDER BY id DESC LIMIT 100`,
    [`${year}%`]
  );
  const existing = new Set((rows || []).map((r: any) => String(r.sku || "")));

  for (let i = 1; i <= 999999; i++) {
    const candidate = `${year}${String(i).padStart(9, "0")}`;
    if (!existing.has(candidate)) {
      const [check]: any = await executor.query(
        "SELECT id FROM inventory_items WHERE sku = ? LIMIT 1",
        [candidate]
      );
      if (!check || check.length === 0) return candidate;
    }
  }
  return `${year}${Date.now().toString().slice(-9)}`;
};

/**
 * Ensures the completely standalone `inventory_items` table exists and performs
 * a ONE-TIME initial copy of all products from `products` with `stock = 0`.
 * After this one-time copy, `inventory_items` and `products` have zero connection.
 */
export const ensureInventoryTable = async (): Promise<void> => {
  if (inventoryInitialized) return;
  try {
    await ensureProductsColumns();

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
        category VARCHAR(150) NOT NULL DEFAULT 'Solar Solutions',
        sister_concern_id INT NULL,
        product_category_id INT NULL,
        product_sub_category_id INT NULL,
        product_tree_category_id INT NULL,
        product_brand_id INT NULL,
        product_model_id INT NULL,
        purchase_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        selling_price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        stock INT NOT NULL DEFAULT 0,
        status ENUM('published', 'draft') NOT NULL DEFAULT 'published',
        is_featured TINYINT(1) NOT NULL DEFAULT 0,
        is_upcoming TINYINT(1) NOT NULL DEFAULT 0,
        features JSON NULL,
        image VARCHAR(500) NULL,
        gallery_images JSON NULL,
        description LONGTEXT NULL,
        datasheet_pdf VARCHAR(500) NULL,
        datasheet_specs JSON NULL,
        brochures JSON NULL,
        translations JSON NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_inv_sku (sku),
        INDEX idx_inv_category (category),
        INDEX idx_inv_status (status),
        INDEX idx_inv_stock (stock)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Ensure full-editor columns exist on pre-existing inventory_items tables
    const dbName = process.env.DB_NAME || "solvex_db";
    const [existingCols]: any = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'inventory_items'`,
      [dbName]
    );
    const existingColNames = new Set(
      (existingCols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase())
    );
    const extraCols: { name: string; def: string }[] = [
      { name: "features", def: "JSON NULL" },
      { name: "is_featured", def: "TINYINT(1) NOT NULL DEFAULT 0" },
      { name: "gallery_images", def: "JSON NULL" },
      { name: "datasheet_pdf", def: "VARCHAR(500) NULL" },
      { name: "datasheet_specs", def: "JSON NULL" },
      { name: "brochures", def: "JSON NULL" },
      { name: "translations", def: "JSON NULL" },
    ];
    for (const col of extraCols) {
      if (!existingColNames.has(col.name)) {
        try {
          await pool.query(
            `ALTER TABLE inventory_items ADD COLUMN \`${col.name}\` ${col.def}`
          );
          console.log(`[DB Migration] Added column inventory_items.${col.name}`);
        } catch (colErr: any) {
          console.warn(`Could not add inventory_items.${col.name}:`, colErr?.message);
        }
      }
    }

    // Check if the one-time initial copy from `products` has already happened
    const [metaRows]: any = await pool.query(
      "SELECT meta_value FROM inventory_meta WHERE meta_key = 'initial_copy_done' LIMIT 1"
    );

    if (!metaRows || metaRows.length === 0) {
      // Copy all existing products once, preserving IDs so existing sales/PO line references align,
      // and ALWAYS setting stock = 0 (completely independent copy).
      const [copyResult]: any = await pool.query(`
        INSERT IGNORE INTO inventory_items
          (id, title, slug, sku, category, sister_concern_id, product_category_id, product_sub_category_id, product_tree_category_id, product_brand_id, product_model_id, purchase_price, selling_price, price, stock, status, is_featured, is_upcoming, features, image, gallery_images, description, datasheet_pdf, datasheet_specs, brochures, translations)
        SELECT
          id,
          title,
          slug,
          sku,
          COALESCE(NULLIF(category, ''), 'Solar Solutions'),
          sister_concern_id,
          product_category_id,
          product_sub_category_id,
          product_tree_category_id,
          product_brand_id,
          product_model_id,
          COALESCE(purchase_price, 0.00),
          COALESCE(NULLIF(selling_price, 0), price, 0.00),
          COALESCE(NULLIF(selling_price, 0), price, 0.00),
          0,
          CASE WHEN status = 'draft' THEN 'draft' ELSE 'published' END,
          COALESCE(is_featured, 0),
          0,
          features,
          image,
          gallery_images,
          description,
          datasheet_pdf,
          datasheet_specs,
          brochures,
          translations
        FROM products
        ORDER BY id ASC
      `);

      await pool.query(
        "INSERT INTO inventory_meta (meta_key, meta_value) VALUES ('initial_copy_done', 'true') ON DUPLICATE KEY UPDATE meta_value = 'true'"
      );

      console.log(
        `✅ Inventory initialized: copied ${copyResult?.affectedRows ?? 0} product(s) into separate inventory_items table with stock = 0`
      );
    }

    inventoryInitialized = true;
  } catch (err: any) {
    console.error("ensureInventoryTable Error:", err?.message || err);
  }
};

const safeJsonParse = (val: any, defaultVal: any = []) => {
  if (!val) return defaultVal;
  if (typeof val !== "string") return val;
  try {
    return JSON.parse(val);
  } catch {
    return defaultVal;
  }
};

const normalizeInventoryItem = (row: any) => {
  const purchasePrice = Number(row.purchase_price) || 0;
  const sellingPrice =
    Number(row.selling_price) > 0 ? Number(row.selling_price) : Number(row.price) || 0;
  const stock = Number(row.stock) || 0;

  return {
    id: Number(row.id),
    title: row.title,
    slug: row.slug || null,
    sku: row.sku || null,
    category: row.category || "Solar Solutions",
    sister_concern_id: row.sister_concern_id ? Number(row.sister_concern_id) : null,
    sister_concern_name: row.sister_concern_name || null,
    product_category_id: row.product_category_id ? Number(row.product_category_id) : null,
    product_category_name: row.product_category_name || null,
    product_sub_category_id: row.product_sub_category_id
      ? Number(row.product_sub_category_id)
      : null,
    product_sub_category_name: row.product_sub_category_name || null,
    product_tree_category_id: row.product_tree_category_id
      ? Number(row.product_tree_category_id)
      : null,
    product_tree_category_name: row.product_tree_category_name || null,
    product_brand_id: row.product_brand_id ? Number(row.product_brand_id) : null,
    product_brand_name: row.product_brand_name || null,
    product_model_id: row.product_model_id ? Number(row.product_model_id) : null,
    product_model_name: row.product_model_name || null,
    purchase_price: purchasePrice,
    selling_price: sellingPrice,
    price: sellingPrice,
    stock,
    status: row.status === "draft" ? "draft" : "published",
    is_featured: Boolean(row.is_featured),
    is_upcoming: Boolean(row.is_upcoming),
    features: safeJsonParse(row.features, []),
    image: row.image || null,
    gallery_images: safeJsonParse(row.gallery_images, []),
    description: row.description || null,
    datasheet_pdf: row.datasheet_pdf || null,
    datasheet_specs: safeJsonParse(row.datasheet_specs, []),
    brochures: safeJsonParse(row.brochures, []),
    translations: safeJsonParse(row.translations, {}),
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
    const sku = await generateUniqueInventorySku();
    res.json({ success: true, sku });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: "Failed to generate SKU",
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
    const subCategoryId = req.query.subCategoryId
      ? Number(req.query.subCategoryId)
      : null;
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const stockFilter =
      typeof req.query.stockFilter === "string" ? req.query.stockFilter.trim() : "";
    const priceFilter =
      typeof req.query.priceFilter === "string" ? req.query.priceFilter.trim() : "";
    const sortBy = typeof req.query.sortBy === "string" ? req.query.sortBy.trim() : "newest";
    const thresholdRaw = Number(req.query.lowStockThreshold);
    const lowStockThreshold =
      Number.isFinite(thresholdRaw) && thresholdRaw >= 1 && thresholdRaw <= 1000
        ? Math.floor(thresholdRaw)
        : 5;

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push("(i.title LIKE ? OR i.sku LIKE ? OR i.category LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like, like);
    }

    if (category && category !== "all") {
      whereClauses.push("i.category = ?");
      params.push(category);
    }

    if (subCategoryId && Number.isFinite(subCategoryId)) {
      whereClauses.push("i.product_sub_category_id = ?");
      params.push(subCategoryId);
    }

    if (status && status !== "all" && ["published", "draft"].includes(status)) {
      whereClauses.push("i.status = ?");
      params.push(status);
    }

    if (stockFilter === "in_stock") {
      whereClauses.push("i.stock > 0");
    } else if (stockFilter === "low_stock") {
      whereClauses.push("i.stock > 0 AND i.stock <= ?");
      params.push(lowStockThreshold);
    } else if (stockFilter === "out_of_stock") {
      whereClauses.push("i.stock <= 0");
    }

    if (priceFilter === "missing_buy") {
      whereClauses.push("i.purchase_price <= 0");
    } else if (priceFilter === "missing_sell") {
      whereClauses.push("COALESCE(NULLIF(i.selling_price, 0), i.price) <= 0");
    } else if (priceFilter === "has_margin") {
      whereClauses.push("COALESCE(NULLIF(i.selling_price, 0), i.price) > i.purchase_price");
    } else if (priceFilter === "negative_margin") {
      whereClauses.push(
        "COALESCE(NULLIF(i.selling_price, 0), i.price) < i.purchase_price"
      );
    }

    const orderMap: Record<string, string> = {
      newest: "i.id DESC",
      oldest: "i.id ASC",
      name_asc: "i.title ASC, i.id DESC",
      stock_asc: "i.stock ASC, i.title ASC",
      stock_desc: "i.stock DESC, i.title ASC",
      price_desc: "COALESCE(NULLIF(i.selling_price, 0), i.price) DESC, i.id DESC",
      price_asc: "COALESCE(NULLIF(i.selling_price, 0), i.price) ASC, i.id DESC",
      cost_desc: "i.purchase_price DESC, i.id DESC",
      profit_desc:
        "(COALESCE(NULLIF(i.selling_price, 0), i.price) - i.purchase_price) DESC, i.id DESC",
    };
    const orderBySql = orderMap[sortBy] || orderMap.newest;

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `
      SELECT
        i.*,
        sc.name AS sister_concern_name,
        pc.name AS product_category_name,
        psc.name AS product_sub_category_name,
        ptc.name AS product_tree_category_name,
        pb.name AS product_brand_name,
        pm.name AS product_model_name
      FROM inventory_items i
      LEFT JOIN sister_concerns sc ON sc.id = i.sister_concern_id
      LEFT JOIN product_categories pc ON pc.id = i.product_category_id
      LEFT JOIN product_sub_categories psc ON psc.id = i.product_sub_category_id
      LEFT JOIN product_tree_categories ptc ON ptc.id = i.product_tree_category_id
      LEFT JOIN product_brands pb ON pb.id = i.product_brand_id
      LEFT JOIN product_models pm ON pm.id = i.product_model_id
      ${whereSql}
      ORDER BY ${orderBySql}
      `,
      params
    );

    const [statsRows]: any = await pool.query(
      `
      SELECT
        COUNT(*) AS totalItems,
        COALESCE(SUM(stock), 0) AS totalStockUnits,
        COALESCE(SUM(CASE WHEN stock > 0 THEN stock * purchase_price ELSE 0 END), 0) AS totalCostValue,
        COALESCE(SUM(CASE WHEN stock > 0 THEN stock * COALESCE(NULLIF(selling_price, 0), price) ELSE 0 END), 0) AS totalSellingValue,
        SUM(CASE WHEN stock > 0 THEN 1 ELSE 0 END) AS inStockCount,
        SUM(CASE WHEN stock <= 0 THEN 1 ELSE 0 END) AS outOfStockCount,
        SUM(CASE WHEN stock > 0 AND stock <= ? THEN 1 ELSE 0 END) AS lowStockCount,
        SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS draftCount
      FROM inventory_items
      `,
      [lowStockThreshold]
    );

    const [catRows]: any = await pool.query(
      "SELECT DISTINCT category FROM inventory_items WHERE category IS NOT NULL AND category != '' ORDER BY category ASC"
    );

    const s = statsRows?.[0] || {};
    const totalCostValue = Number(s.totalCostValue) || 0;
    const totalSellingValue = Number(s.totalSellingValue) || 0;

    res.json({
      success: true,
      data: (rows || []).map(normalizeInventoryItem),
      stats: {
        totalItems: Number(s.totalItems) || 0,
        totalStockUnits: Number(s.totalStockUnits) || 0,
        totalCostValue,
        totalSellingValue,
        estimatedProfit: Math.round((totalSellingValue - totalCostValue) * 100) / 100,
        inStockCount: Number(s.inStockCount) || 0,
        outOfStockCount: Number(s.outOfStockCount) || 0,
        lowStockCount: Number(s.lowStockCount) || 0,
        draftCount: Number(s.draftCount) || 0,
        lowStockThreshold,
      },
      categories: (catRows || []).map((c: any) => c.category),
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
    const cleanTitle = String(body.title || "").trim();
    if (!cleanTitle) {
      res.status(400).json({ success: false, message: "Product title is required." });
      return;
    }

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

    const sisterConcernId = body.sisterConcernId ?? body.sister_concern_id;
    const productCategoryId = body.productCategoryId ?? body.product_category_id;
    const productSubCategoryId =
      body.productSubCategoryId ?? body.product_sub_category_id;
    const productTreeCategoryId =
      body.productTreeCategoryId ?? body.product_tree_category_id;
    const productBrandId = body.productBrandId ?? body.product_brand_id;
    const productModelId = body.productModelId ?? body.product_model_id;
    const rawBuy = body.purchasePrice ?? body.purchase_price;
    const rawSell = body.sellingPrice ?? body.selling_price ?? body.price;
    const isFeatured = Boolean(body.isFeatured ?? body.is_featured);
    const isUpcoming = Boolean(body.isUpcoming ?? body.is_upcoming);

    const buyStr = toMoneyString(rawBuy, "0.00");
    const sellStr = toMoneyString(rawSell, "0.00");
    const initialStock = isUpcoming
      ? 0
      : Math.max(0, Math.floor(Number(body.stock) || 0));
    const slug = body.slug
      ? String(body.slug).trim()
      : `${slugify(cleanTitle)}-${Date.now().toString().slice(-4)}`;
    const resolvedStatus = body.status === "draft" ? "draft" : "published";

    const [result]: any = await pool.query(
      `INSERT INTO inventory_items
        (title, slug, sku, category, sister_concern_id, product_category_id, product_sub_category_id, product_tree_category_id, product_brand_id, product_model_id, purchase_price, selling_price, price, stock, status, is_featured, is_upcoming, features, image, gallery_images, description, datasheet_pdf, datasheet_specs, brochures, translations)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cleanTitle,
        slug,
        finalSku,
        String(body.category || "Solar Solutions").trim() || "Solar Solutions",
        sisterConcernId ? Number(sisterConcernId) : null,
        productCategoryId ? Number(productCategoryId) : null,
        productSubCategoryId ? Number(productSubCategoryId) : null,
        productTreeCategoryId ? Number(productTreeCategoryId) : null,
        productBrandId ? Number(productBrandId) : null,
        productModelId ? Number(productModelId) : null,
        buyStr,
        sellStr,
        sellStr,
        initialStock,
        resolvedStatus,
        isFeatured ? 1 : 0,
        isUpcoming ? 1 : 0,
        JSON.stringify(Array.isArray(body.features) ? body.features : []),
        body.image ? String(body.image).trim() : null,
        JSON.stringify(
          Array.isArray(body.gallery_images ?? body.galleryImages)
            ? body.gallery_images ?? body.galleryImages
            : []
        ),
        body.description ? String(body.description) : null,
        body.datasheet_pdf ?? body.datasheetPdf
          ? String(body.datasheet_pdf ?? body.datasheetPdf).trim()
          : null,
        JSON.stringify(
          Array.isArray(body.datasheet_specs ?? body.datasheetSpecs)
            ? body.datasheet_specs ?? body.datasheetSpecs
            : []
        ),
        JSON.stringify(Array.isArray(body.brochures) ? body.brochures : []),
        JSON.stringify(
          body.translations && typeof body.translations === "object"
            ? body.translations
            : {}
        ),
      ]
    );

    const [created]: any = await pool.query(
      "SELECT * FROM inventory_items WHERE id = ? LIMIT 1",
      [result.insertId]
    );

    res.status(201).json({
      success: true,
      message: "Inventory item created successfully.",
      data: normalizeInventoryItem(created[0]),
    });
  } catch (error: any) {
    console.error("createInventoryItem Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to create inventory item",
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

    const nextTitle =
      body.title !== undefined ? String(body.title).trim() : existing.title;
    if (!nextTitle) {
      res.status(400).json({ success: false, message: "Product title is required." });
      return;
    }

    let nextSku =
      body.sku !== undefined ? String(body.sku).trim() || null : existing.sku;
    if (nextSku && nextSku !== existing.sku) {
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

    const pickVal = (camel: string, snake: string) =>
      body[camel] !== undefined
        ? body[camel]
        : body[snake] !== undefined
        ? body[snake]
        : undefined;

    const sisterConcernId = pickVal("sisterConcernId", "sister_concern_id");
    const productCategoryId = pickVal("productCategoryId", "product_category_id");
    const productSubCategoryId = pickVal(
      "productSubCategoryId",
      "product_sub_category_id"
    );
    const productTreeCategoryId = pickVal(
      "productTreeCategoryId",
      "product_tree_category_id"
    );
    const productBrandId = pickVal("productBrandId", "product_brand_id");
    const productModelId = pickVal("productModelId", "product_model_id");
    const rawBuy = pickVal("purchasePrice", "purchase_price");
    const rawSell =
      body.sellingPrice !== undefined
        ? body.sellingPrice
        : body.selling_price !== undefined
        ? body.selling_price
        : body.price;
    const rawFeatured = pickVal("isFeatured", "is_featured");
    const rawUpcoming = pickVal("isUpcoming", "is_upcoming");
    const rawGallery = pickVal("galleryImages", "gallery_images");
    const rawDatasheetPdf = pickVal("datasheetPdf", "datasheet_pdf");
    const rawDatasheetSpecs = pickVal("datasheetSpecs", "datasheet_specs");

    const nextBuy =
      rawBuy !== undefined
        ? toMoneyString(rawBuy, "0.00")
        : toMoneyString(existing.purchase_price, "0.00");
    const nextSell =
      rawSell !== undefined
        ? toMoneyString(rawSell, "0.00")
        : toMoneyString(existing.selling_price || existing.price, "0.00");
    const nextUpcoming =
      rawUpcoming !== undefined ? Boolean(rawUpcoming) : Boolean(existing.is_upcoming);
    const nextStock = nextUpcoming
      ? 0
      : body.stock !== undefined
      ? Math.max(0, Math.floor(Number(body.stock) || 0))
      : Number(existing.stock) || 0;
    const nextStatus =
      body.status !== undefined
        ? body.status === "draft"
          ? "draft"
          : "published"
        : existing.status;

    await pool.query(
      `UPDATE inventory_items
       SET title = ?,
           slug = ?,
           sku = ?,
           category = ?,
           sister_concern_id = ?,
           product_category_id = ?,
           product_sub_category_id = ?,
           product_tree_category_id = ?,
           product_brand_id = ?,
           product_model_id = ?,
           purchase_price = ?,
           selling_price = ?,
           price = ?,
           stock = ?,
           status = ?,
           is_featured = ?,
           is_upcoming = ?,
           features = ?,
           image = ?,
           gallery_images = ?,
           description = ?,
           datasheet_pdf = ?,
           datasheet_specs = ?,
           brochures = ?,
           translations = ?
       WHERE id = ?`,
      [
        nextTitle,
        body.slug !== undefined ? String(body.slug).trim() || existing.slug : existing.slug,
        nextSku,
        body.category !== undefined
          ? String(body.category || "Solar Solutions").trim() || "Solar Solutions"
          : existing.category,
        sisterConcernId !== undefined
          ? sisterConcernId
            ? Number(sisterConcernId)
            : null
          : existing.sister_concern_id,
        productCategoryId !== undefined
          ? productCategoryId
            ? Number(productCategoryId)
            : null
          : existing.product_category_id,
        productSubCategoryId !== undefined
          ? productSubCategoryId
            ? Number(productSubCategoryId)
            : null
          : existing.product_sub_category_id,
        productTreeCategoryId !== undefined
          ? productTreeCategoryId
            ? Number(productTreeCategoryId)
            : null
          : existing.product_tree_category_id,
        productBrandId !== undefined
          ? productBrandId
            ? Number(productBrandId)
            : null
          : existing.product_brand_id,
        productModelId !== undefined
          ? productModelId
            ? Number(productModelId)
            : null
          : existing.product_model_id,
        nextBuy,
        nextSell,
        nextSell,
        nextStock,
        nextStatus,
        rawFeatured !== undefined ? (rawFeatured ? 1 : 0) : existing.is_featured ? 1 : 0,
        nextUpcoming ? 1 : 0,
        body.features !== undefined
          ? JSON.stringify(Array.isArray(body.features) ? body.features : [])
          : typeof existing.features === "string"
          ? existing.features
          : JSON.stringify(existing.features || []),
        body.image !== undefined
          ? body.image
            ? String(body.image).trim()
            : null
          : existing.image,
        rawGallery !== undefined
          ? JSON.stringify(Array.isArray(rawGallery) ? rawGallery : [])
          : typeof existing.gallery_images === "string"
          ? existing.gallery_images
          : JSON.stringify(existing.gallery_images || []),
        body.description !== undefined
          ? body.description
            ? String(body.description)
            : null
          : existing.description,
        rawDatasheetPdf !== undefined
          ? rawDatasheetPdf
            ? String(rawDatasheetPdf).trim()
            : null
          : existing.datasheet_pdf,
        rawDatasheetSpecs !== undefined
          ? JSON.stringify(Array.isArray(rawDatasheetSpecs) ? rawDatasheetSpecs : [])
          : typeof existing.datasheet_specs === "string"
          ? existing.datasheet_specs
          : JSON.stringify(existing.datasheet_specs || []),
        body.brochures !== undefined
          ? JSON.stringify(Array.isArray(body.brochures) ? body.brochures : [])
          : typeof existing.brochures === "string"
          ? existing.brochures
          : JSON.stringify(existing.brochures || []),
        body.translations !== undefined
          ? JSON.stringify(
              body.translations && typeof body.translations === "object"
                ? body.translations
                : {}
            )
          : typeof existing.translations === "string"
          ? existing.translations
          : JSON.stringify(existing.translations || {}),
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

    const { mode, quantity } = req.body || {};
    const qty = Math.max(0, Math.floor(Number(quantity) || 0));
    if (!["add", "subtract", "set"].includes(mode)) {
      res.status(400).json({
        success: false,
        message: "Stock adjustment mode must be 'add', 'subtract', or 'set'.",
      });
      return;
    }

    const [rows]: any = await pool.query(
      "SELECT id, title, stock FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Inventory item not found" });
      return;
    }

    const currentStock = Number(rows[0].stock) || 0;
    let nextStock = currentStock;
    if (mode === "add") nextStock = currentStock + qty;
    else if (mode === "subtract") nextStock = Math.max(0, currentStock - qty);
    else nextStock = qty;

    await pool.query("UPDATE inventory_items SET stock = ? WHERE id = ?", [
      nextStock,
      id,
    ]);

    const [updated]: any = await pool.query(
      "SELECT * FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );

    res.json({
      success: true,
      message: `Stock updated from ${currentStock} to ${nextStock}.`,
      data: normalizeInventoryItem(updated[0]),
    });
  } catch (error: any) {
    console.error("adjustInventoryStock Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to adjust stock",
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

    const [rows]: any = await pool.query(
      "SELECT id, title FROM inventory_items WHERE id = ? LIMIT 1",
      [id]
    );
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Inventory item not found" });
      return;
    }

    await pool.query("DELETE FROM inventory_items WHERE id = ?", [id]);
    res.json({
      success: true,
      message: `"${rows[0].title}" removed from Accounting Inventory.`,
    });
  } catch (error: any) {
    console.error("deleteInventoryItem Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete inventory item",
      error: error.message,
    });
  }
};
