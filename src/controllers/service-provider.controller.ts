import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const ALLOWED_SERVICE_TYPES = [
  "delivery",
  "transport",
  "courier",
  "labour",
  "packaging",
  "customs",
  "other",
] as const;

const ALLOWED_PAYMENT_METHODS = [
  "cash",
  "bank",
  "bkash",
  "nagad",
  "rocket",
  "cheque",
  "other",
] as const;

let tablesInitialized = false;

export const ensureServiceProviderTables = async (): Promise<void> => {
  if (tablesInitialized) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS service_providers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        provider_code VARCHAR(32) UNIQUE NOT NULL,
        name VARCHAR(255) NOT NULL,
        phone VARCHAR(50) NOT NULL,
        nid_number VARCHAR(100) NULL,
        service_type VARCHAR(80) NOT NULL DEFAULT 'delivery',
        company VARCHAR(191) NULL,
        address TEXT NULL,
        notes TEXT NULL,
        status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
        total_billed DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        total_paid DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        total_due DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        created_by INT NULL,
        created_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_sp_type (service_type),
        INDEX idx_sp_status (status),
        INDEX idx_sp_phone (phone)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS service_provider_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        provider_id INT NOT NULL,
        service_date VARCHAR(20) NOT NULL,
        purchase_id INT NULL,
        reference_no VARCHAR(100) NULL,
        service_label VARCHAR(191) NOT NULL,
        amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_spl_provider (provider_id),
        INDEX idx_spl_date (service_date),
        CONSTRAINT fk_spl_provider FOREIGN KEY (provider_id) REFERENCES service_providers(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS service_provider_payments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        receipt_no VARCHAR(40) UNIQUE NOT NULL,
        provider_id INT NOT NULL,
        payment_date VARCHAR(20) NOT NULL,
        amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        payment_method ENUM('cash', 'bank', 'bkash', 'nagad', 'rocket', 'cheque', 'other') NOT NULL DEFAULT 'cash',
        reference_no VARCHAR(120) NULL,
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_spp_provider (provider_id),
        INDEX idx_spp_date (payment_date),
        CONSTRAINT fk_spp_provider FOREIGN KEY (provider_id) REFERENCES service_providers(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    tablesInitialized = true;
  } catch (err: any) {
    console.error("ensureServiceProviderTables Error:", err?.message || err);
  }
};

const todayIso = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
};

const generateProviderCode = async (executor: {
  query: (sql: string, params?: any[]) => Promise<any>;
}): Promise<string> => {
  const [rows]: any = await executor.query(
    "SELECT provider_code FROM service_providers ORDER BY id DESC LIMIT 1"
  );
  let nextSeq = 1;
  if (rows && rows.length > 0 && rows[0].provider_code) {
    const parts = String(rows[0].provider_code).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(last) && last > 0) nextSeq = last + 1;
  }
  let candidate = `SP-${String(nextSeq).padStart(4, "0")}`;
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      "SELECT id FROM service_providers WHERE provider_code = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `SP-${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const generatePaymentReceiptNo = async (executor: {
  query: (sql: string, params?: any[]) => Promise<any>;
}): Promise<string> => {
  const year = new Date().getFullYear();
  const [rows]: any = await executor.query(
    "SELECT receipt_no FROM service_provider_payments WHERE receipt_no LIKE ? ORDER BY id DESC LIMIT 1",
    [`SPP-${year}-%`]
  );
  let nextSeq = 1;
  if (rows && rows.length > 0 && rows[0].receipt_no) {
    const parts = String(rows[0].receipt_no).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(last) && last > 0) nextSeq = last + 1;
  }
  let candidate = `SPP-${year}-${String(nextSeq).padStart(4, "0")}`;
  for (let i = 0; i < 10; i++) {
    const [exists]: any = await executor.query(
      "SELECT id FROM service_provider_payments WHERE receipt_no = ? LIMIT 1",
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `SPP-${year}-${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const recalculateProviderTotals = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  providerId: number
) => {
  const [billRows]: any = await executor.query(
    "SELECT COALESCE(SUM(amount), 0) AS totalBilled FROM service_provider_logs WHERE provider_id = ?",
    [providerId]
  );
  const [payRows]: any = await executor.query(
    "SELECT COALESCE(SUM(amount), 0) AS totalPaid FROM service_provider_payments WHERE provider_id = ?",
    [providerId]
  );
  const totalBilled = round2(Number(billRows?.[0]?.totalBilled) || 0);
  const totalPaid = round2(Number(payRows?.[0]?.totalPaid) || 0);
  const totalDue = round2(Math.max(0, totalBilled - totalPaid));

  await executor.query(
    `UPDATE service_providers
     SET total_billed = ?,
         total_paid = ?,
         total_due = ?
     WHERE id = ?`,
    [totalBilled.toFixed(2), totalPaid.toFixed(2), totalDue.toFixed(2), providerId]
  );

  return { totalBilled, totalPaid, totalDue };
};

const normalizeProvider = (row: any) => ({
  id: Number(row.id),
  providerCode: row.provider_code,
  name: row.name,
  phone: row.phone,
  nidNumber: row.nid_number || null,
  serviceType: row.service_type || "delivery",
  company: row.company || null,
  address: row.address || null,
  notes: row.notes || null,
  status: row.status === "inactive" ? "inactive" : "active",
  totalBilled: Number(row.total_billed) || 0,
  totalPaid: Number(row.total_paid) || 0,
  totalDue: Number(row.total_due) || 0,
  servicesCount: Number(row.services_count) || 0,
  paymentsCount: Number(row.payments_count) || 0,
  lastServiceDate: row.last_service_date || null,
  lastPaymentDate: row.last_payment_date || null,
  createdBy: row.created_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const normalizeServiceLog = (row: any) => ({
  id: Number(row.id),
  providerId: Number(row.provider_id),
  serviceDate: row.service_date,
  purchaseId: row.purchase_id ? Number(row.purchase_id) : null,
  referenceNo: row.reference_no || null,
  serviceLabel: row.service_label,
  amount: Number(row.amount) || 0,
  notes: row.notes || null,
  recordedBy: row.recorded_by_name || null,
  createdAt: row.created_at,
});

const normalizePayment = (row: any) => ({
  id: Number(row.id),
  receiptNo: row.receipt_no,
  providerId: Number(row.provider_id),
  paymentDate: row.payment_date,
  amount: Number(row.amount) || 0,
  paymentMethod: row.payment_method || "cash",
  referenceNo: row.reference_no || null,
  notes: row.notes || null,
  recordedBy: row.recorded_by_name || null,
  createdAt: row.created_at,
});

export const getServiceProviders = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureServiceProviderTables();

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const serviceType =
      typeof req.query.serviceType === "string" ? req.query.serviceType.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const dueFilter =
      typeof req.query.dueFilter === "string" ? req.query.dueFilter.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (search) {
      whereClauses.push(
        "(p.name LIKE ? OR p.provider_code LIKE ? OR p.phone LIKE ? OR p.nid_number LIKE ? OR p.company LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    if (
      serviceType &&
      serviceType !== "all" &&
      (ALLOWED_SERVICE_TYPES as readonly string[]).includes(serviceType)
    ) {
      whereClauses.push("p.service_type = ?");
      params.push(serviceType);
    }

    if (status && status !== "all" && ["active", "inactive"].includes(status)) {
      whereClauses.push("p.status = ?");
      params.push(status);
    }

    if (dueFilter === "has_due") {
      whereClauses.push("p.total_due > 0");
    } else if (dueFilter === "settled") {
      whereClauses.push("p.total_due <= 0");
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `
      SELECT
        p.*,
        (SELECT COUNT(*) FROM service_provider_logs l WHERE l.provider_id = p.id) AS services_count,
        (SELECT COUNT(*) FROM service_provider_payments pay WHERE pay.provider_id = p.id) AS payments_count,
        (SELECT MAX(l.service_date) FROM service_provider_logs l WHERE l.provider_id = p.id) AS last_service_date,
        (SELECT MAX(pay.payment_date) FROM service_provider_payments pay WHERE pay.provider_id = p.id) AS last_payment_date
      FROM service_providers p
      ${whereSql}
      ORDER BY p.id DESC
      `,
      params
    );

    const [statsRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalProviders,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS activeCount,
        COALESCE(SUM(total_billed), 0) AS totalBilled,
        COALESCE(SUM(total_paid), 0) AS totalPaid,
        COALESCE(SUM(total_due), 0) AS totalDue,
        SUM(CASE WHEN total_due > 0 THEN 1 ELSE 0 END) AS providersWithDue
      FROM service_providers
    `);

    const [logCountRows]: any = await pool.query(
      "SELECT COUNT(*) AS totalServicesCount FROM service_provider_logs"
    );

    const s = statsRows?.[0] || {};

    res.json({
      success: true,
      data: (rows || []).map(normalizeProvider),
      stats: {
        totalProviders: Number(s.totalProviders) || 0,
        activeCount: Number(s.activeCount) || 0,
        totalBilled: Number(s.totalBilled) || 0,
        totalPaid: Number(s.totalPaid) || 0,
        totalDue: Number(s.totalDue) || 0,
        providersWithDue: Number(s.providersWithDue) || 0,
        totalServicesCount: Number(logCountRows?.[0]?.totalServicesCount) || 0,
      },
    });
  } catch (error: any) {
    console.error("getServiceProviders Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load service providers",
      error: error.message,
    });
  }
};

export const getServiceProviderById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureServiceProviderTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid provider ID" });
      return;
    }

    const [rows]: any = await pool.query(
      `
      SELECT
        p.*,
        (SELECT COUNT(*) FROM service_provider_logs l WHERE l.provider_id = p.id) AS services_count,
        (SELECT COUNT(*) FROM service_provider_payments pay WHERE pay.provider_id = p.id) AS payments_count,
        (SELECT MAX(l.service_date) FROM service_provider_logs l WHERE l.provider_id = p.id) AS last_service_date,
        (SELECT MAX(pay.payment_date) FROM service_provider_payments pay WHERE pay.provider_id = p.id) AS last_payment_date
      FROM service_providers p
      WHERE p.id = ?
      LIMIT 1
      `,
      [id]
    );
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Service provider not found" });
      return;
    }

    const [serviceRows]: any = await pool.query(
      "SELECT * FROM service_provider_logs WHERE provider_id = ? ORDER BY service_date DESC, id DESC",
      [id]
    );
    const [paymentRows]: any = await pool.query(
      "SELECT * FROM service_provider_payments WHERE provider_id = ? ORDER BY payment_date DESC, id DESC",
      [id]
    );

    res.json({
      success: true,
      data: {
        ...normalizeProvider(rows[0]),
        services: (serviceRows || []).map(normalizeServiceLog),
        payments: (paymentRows || []).map(normalizePayment),
      },
    });
  } catch (error: any) {
    console.error("getServiceProviderById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load service provider details",
      error: error.message,
    });
  }
};

export const createServiceProvider = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureServiceProviderTables();
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const phone = String(body.phone || "").trim();

    if (!name) {
      res.status(400).json({ success: false, message: "Name is required." });
      return;
    }
    if (!phone) {
      res.status(400).json({ success: false, message: "Mobile number is required." });
      return;
    }

    const rawType = String(body.serviceType || "delivery");
    const serviceType = (ALLOWED_SERVICE_TYPES as readonly string[]).includes(rawType)
      ? rawType
      : "other";
    const status = body.status === "inactive" ? "inactive" : "active";
    const code = await generateProviderCode(pool);

    const [result]: any = await pool.query(
      `INSERT INTO service_providers (
        provider_code, name, phone, nid_number, service_type, company, address, notes, status, created_by, created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        name,
        phone,
        body.nidNumber ? String(body.nidNumber).trim() : null,
        serviceType,
        body.company ? String(body.company).trim() : null,
        body.address ? String(body.address).trim() : null,
        body.notes ? String(body.notes).trim() : null,
        status,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const [created]: any = await pool.query(
      "SELECT * FROM service_providers WHERE id = ? LIMIT 1",
      [result.insertId]
    );

    res.status(201).json({
      success: true,
      message: "Service provider added successfully.",
      data: normalizeProvider(created[0]),
    });
  } catch (error: any) {
    console.error("createServiceProvider Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to add service provider",
      error: error.message,
    });
  }
};

export const updateServiceProvider = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureServiceProviderTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid provider ID" });
      return;
    }

    const [existingRows]: any = await pool.query(
      "SELECT * FROM service_providers WHERE id = ? LIMIT 1",
      [id]
    );
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Service provider not found" });
      return;
    }
    const existing = existingRows[0];
    const body = req.body || {};

    const nextName =
      body.name !== undefined ? String(body.name).trim() : existing.name;
    const nextPhone =
      body.phone !== undefined ? String(body.phone).trim() : existing.phone;
    if (!nextName || !nextPhone) {
      res.status(400).json({
        success: false,
        message: "Name and mobile number are required.",
      });
      return;
    }

    const rawType =
      body.serviceType !== undefined ? String(body.serviceType) : existing.service_type;
    const nextType = (ALLOWED_SERVICE_TYPES as readonly string[]).includes(rawType)
      ? rawType
      : "other";
    const nextStatus =
      body.status !== undefined
        ? body.status === "inactive"
          ? "inactive"
          : "active"
        : existing.status;

    const strOrNull = (val: any, fallback: any) =>
      val !== undefined ? (val ? String(val).trim() : null) : fallback;

    await pool.query(
      `UPDATE service_providers
       SET name = ?,
           phone = ?,
           nid_number = ?,
           service_type = ?,
           company = ?,
           address = ?,
           notes = ?,
           status = ?
       WHERE id = ?`,
      [
        nextName,
        nextPhone,
        strOrNull(body.nidNumber, existing.nid_number),
        nextType,
        strOrNull(body.company, existing.company),
        strOrNull(body.address, existing.address),
        strOrNull(body.notes, existing.notes),
        nextStatus,
        id,
      ]
    );

    const [updated]: any = await pool.query(
      "SELECT * FROM service_providers WHERE id = ? LIMIT 1",
      [id]
    );

    res.json({
      success: true,
      message: "Service provider updated successfully.",
      data: normalizeProvider(updated[0]),
    });
  } catch (error: any) {
    console.error("updateServiceProvider Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update service provider",
      error: error.message,
    });
  }
};

export const deleteServiceProvider = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureServiceProviderTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid provider ID" });
      return;
    }

    const [delRes]: any = await pool.query(
      "DELETE FROM service_providers WHERE id = ?",
      [id]
    );
    if (!delRes?.affectedRows) {
      res.status(404).json({ success: false, message: "Service provider not found" });
      return;
    }

    res.json({
      success: true,
      message: "Service provider and history deleted.",
    });
  } catch (error: any) {
    console.error("deleteServiceProvider Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete service provider",
      error: error.message,
    });
  }
};

export const addServiceLog = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureServiceProviderTables();
  const connection = await pool.getConnection();
  try {
    const providerId = Number(req.params.id);
    if (!Number.isFinite(providerId)) {
      res.status(400).json({ success: false, message: "Invalid provider ID" });
      return;
    }

    const body = req.body || {};
    const serviceLabel = String(body.serviceLabel || "").trim();
    const amount = round2(Math.max(0, Number(body.amount) || 0));
    const paidNow = round2(Math.max(0, Number(body.paidNow) || 0));

    if (!serviceLabel) {
      res.status(400).json({
        success: false,
        message: "Service description is required.",
      });
      return;
    }
    if (amount <= 0) {
      res.status(400).json({
        success: false,
        message: "Service bill amount must be greater than 0.",
      });
      return;
    }

    await connection.beginTransaction();

    const [provRows]: any = await connection.query(
      "SELECT id, name FROM service_providers WHERE id = ? FOR UPDATE",
      [providerId]
    );
    if (!provRows || provRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Service provider not found" });
      return;
    }

    const serviceDate =
      body.serviceDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.serviceDate))
        ? String(body.serviceDate)
        : todayIso();

    const [logRes]: any = await connection.query(
      `INSERT INTO service_provider_logs (
        provider_id, service_date, purchase_id, reference_no, service_label, amount, notes, recorded_by, recorded_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        providerId,
        serviceDate,
        body.purchaseId ? Number(body.purchaseId) : null,
        body.referenceNo ? String(body.referenceNo).trim() : null,
        serviceLabel,
        amount.toFixed(2),
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    if (paidNow > 0) {
      const receiptNo = await generatePaymentReceiptNo(connection);
      const rawMethod = String(body.paymentMethod || "cash");
      const method = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(rawMethod)
        ? rawMethod
        : "cash";

      await connection.query(
        `INSERT INTO service_provider_payments (
          receipt_no, provider_id, payment_date, amount, payment_method, reference_no, notes, recorded_by, recorded_by_name
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          receiptNo,
          providerId,
          serviceDate,
          paidNow.toFixed(2),
          method,
          body.referenceNo ? String(body.referenceNo).trim() : null,
          `Paid with service: ${serviceLabel}`,
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );
    }

    const totals = await recalculateProviderTotals(connection, providerId);
    await connection.commit();

    const [createdLog]: any = await pool.query(
      "SELECT * FROM service_provider_logs WHERE id = ? LIMIT 1",
      [logRes.insertId]
    );

    res.status(201).json({
      success: true,
      message:
        paidNow > 0
          ? `Service added (৳${amount}) and ৳${paidNow} paid recorded.`
          : `Service bill of ৳${amount} added.`,
      data: normalizeServiceLog(createdLog[0]),
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("addServiceLog Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to record service",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const deleteServiceLog = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureServiceProviderTables();
  const connection = await pool.getConnection();
  try {
    const providerId = Number(req.params.id);
    const serviceId = Number(req.params.serviceId);
    if (!Number.isFinite(providerId) || !Number.isFinite(serviceId)) {
      res.status(400).json({ success: false, message: "Invalid ID" });
      return;
    }

    await connection.beginTransaction();
    const [delRes]: any = await connection.query(
      "DELETE FROM service_provider_logs WHERE id = ? AND provider_id = ?",
      [serviceId, providerId]
    );
    if (!delRes?.affectedRows) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Service log not found" });
      return;
    }
    const totals = await recalculateProviderTotals(connection, providerId);
    await connection.commit();

    res.json({
      success: true,
      message: "Service log deleted and balance updated.",
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({
      success: false,
      message: "Failed to delete service log",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const recordProviderPayment = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureServiceProviderTables();
  const connection = await pool.getConnection();
  try {
    const providerId = Number(req.params.id);
    if (!Number.isFinite(providerId)) {
      res.status(400).json({ success: false, message: "Invalid provider ID" });
      return;
    }

    const body = req.body || {};
    const amount = round2(Number(body.amount) || 0);
    if (amount <= 0) {
      res.status(400).json({
        success: false,
        message: "Payment amount must be greater than 0.",
      });
      return;
    }

    await connection.beginTransaction();

    const [provRows]: any = await connection.query(
      "SELECT id, name FROM service_providers WHERE id = ? FOR UPDATE",
      [providerId]
    );
    if (!provRows || provRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Service provider not found" });
      return;
    }

    const receiptNo = await generatePaymentReceiptNo(connection);
    const paymentDate =
      body.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.paymentDate))
        ? String(body.paymentDate)
        : todayIso();
    const rawMethod = String(body.paymentMethod || "cash");
    const method = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(rawMethod)
      ? rawMethod
      : "cash";

    const [payRes]: any = await connection.query(
      `INSERT INTO service_provider_payments (
        receipt_no, provider_id, payment_date, amount, payment_method, reference_no, notes, recorded_by, recorded_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        receiptNo,
        providerId,
        paymentDate,
        amount.toFixed(2),
        method,
        body.referenceNo ? String(body.referenceNo).trim() : null,
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const totals = await recalculateProviderTotals(connection, providerId);
    await connection.commit();

    const [created]: any = await pool.query(
      "SELECT * FROM service_provider_payments WHERE id = ? LIMIT 1",
      [payRes.insertId]
    );

    res.status(201).json({
      success: true,
      message: `Payment of ৳${amount.toLocaleString("en-BD")} recorded.`,
      data: normalizePayment(created[0]),
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("recordProviderPayment Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to record payment",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const deleteProviderPayment = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureServiceProviderTables();
  const connection = await pool.getConnection();
  try {
    const providerId = Number(req.params.id);
    const paymentId = Number(req.params.paymentId);
    if (!Number.isFinite(providerId) || !Number.isFinite(paymentId)) {
      res.status(400).json({ success: false, message: "Invalid ID" });
      return;
    }

    await connection.beginTransaction();
    const [delRes]: any = await connection.query(
      "DELETE FROM service_provider_payments WHERE id = ? AND provider_id = ?",
      [paymentId, providerId]
    );
    if (!delRes?.affectedRows) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Payment record not found" });
      return;
    }
    const totals = await recalculateProviderTotals(connection, providerId);
    await connection.commit();

    res.json({
      success: true,
      message: "Payment deleted and balance updated.",
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({
      success: false,
      message: "Failed to delete payment",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};
