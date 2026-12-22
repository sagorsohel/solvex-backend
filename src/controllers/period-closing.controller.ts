import { Response } from "express";
import { pool, db } from "../db/index.js";
import { activityLogs } from "../db/schema.js";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { ensureShareholderTables } from "./shareholder.controller.js";
import { ensureBalanceTable } from "./balance.controller.js";
import { ensureSalesTables } from "./sale.controller.js";
import { ensurePurchaseTables } from "./purchase.controller.js";
import { ensureExpensesTable } from "./expense.controller.js";
import { ensureServiceProviderTables } from "./service-provider.controller.js";
import { ensureBankTables } from "./bank.controller.js";

const round2 = (n: number) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

const todayIso = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
};

const parseJson = (val: any, fallback: any = null) => {
  if (!val) return fallback;
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }
  return fallback;
};

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const getPeriodBounds = (periodKey: string): {
  type: "month" | "year";
  startDate: string;
  endDate: string;
  label: string;
} | null => {
  const clean = periodKey.trim();
  if (/^\d{4}$/.test(clean)) {
    return {
      type: "year",
      startDate: `${clean}-01-01`,
      endDate: `${clean}-12-31`,
      label: `Year ${clean}`,
    };
  }
  const m = clean.match(/^(\d{4})-(\d{2})$/);
  if (m) {
    const year = parseInt(m[1], 10);
    const monthIdx = parseInt(m[2], 10) - 1;
    if (monthIdx < 0 || monthIdx > 11) return null;
    const lastDay = new Date(year, monthIdx + 1, 0).getDate();
    return {
      type: "month",
      startDate: `${clean}-01`,
      endDate: `${clean}-${String(lastDay).padStart(2, "0")}`,
      label: `${MONTH_NAMES[monthIdx]} ${year}`,
    };
  }
  return null;
};

let tablesInitialized = false;

export const ensurePeriodClosingTables = async (): Promise<void> => {
  if (tablesInitialized) return;
  try {
    await ensureShareholderTables();
    await ensureBalanceTable();

    await pool.query(`
      CREATE TABLE IF NOT EXISTS closed_periods (
        id INT AUTO_INCREMENT PRIMARY KEY,
        period_type ENUM('month', 'year') NOT NULL DEFAULT 'month',
        period_key VARCHAR(16) NOT NULL UNIQUE,
        start_date VARCHAR(20) NOT NULL,
        end_date VARCHAR(20) NOT NULL,
        label VARCHAR(100) NOT NULL,
        status ENUM('locked', 'unlocked') NOT NULL DEFAULT 'locked',
        sales_revenue DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        cogs DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        gross_profit DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        operating_expenses DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        service_and_extra DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        loan_interest DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        net_profit DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        snapshot JSON NULL,
        notes TEXT NULL,
        closed_by INT NULL,
        closed_by_name VARCHAR(150) NULL,
        closed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        unlocked_by_name VARCHAR(150) NULL,
        unlocked_at TIMESTAMP NULL,
        INDEX idx_cp_status (status),
        INDEX idx_cp_key (period_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS dividend_payouts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        voucher_no VARCHAR(40) NOT NULL UNIQUE,
        shareholder_id INT NOT NULL,
        shareholder_code VARCHAR(32) NULL,
        shareholder_name VARCHAR(255) NOT NULL,
        period_key VARCHAR(32) NULL,
        period_label VARCHAR(100) NULL,
        payout_date VARCHAR(20) NOT NULL,
        share_percent DECIMAL(6, 2) NOT NULL DEFAULT 0.00,
        period_net_profit DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        calculated_share DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        paid_amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        payment_method VARCHAR(30) NOT NULL DEFAULT 'bank',
        bank_name VARCHAR(150) NULL,
        reference_no VARCHAR(120) NULL,
        deducted_from_fund TINYINT(1) NOT NULL DEFAULT 1,
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_div_sh (shareholder_id),
        INDEX idx_div_period (period_key),
        INDEX idx_div_date (payout_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    tablesInitialized = true;
  } catch (err: any) {
    console.error("ensurePeriodClosingTables Error:", err?.message || err);
  }
};

/**
 * Reusable guard for other controllers: checks if a YYYY-MM-DD date falls inside
 * a locked month or locked year in closed_periods.
 */
export const checkPeriodLocked = async (
  dateStr?: string | null
): Promise<{ locked: boolean; label?: string; periodKey?: string }> => {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) {
    return { locked: false };
  }
  try {
    await ensurePeriodClosingTables();
    const clean = dateStr.trim();
    const monthKey = clean.slice(0, 7);
    const yearKey = clean.slice(0, 4);
    const [rows]: any = await pool.query(
      `SELECT period_key, label FROM closed_periods
       WHERE status = 'locked' AND (period_key = ? OR period_key = ?)
       LIMIT 1`,
      [monthKey, yearKey]
    );
    if (rows && rows.length > 0) {
      return {
        locked: true,
        periodKey: rows[0].period_key,
        label: rows[0].label,
      };
    }
  } catch (_) {}
  return { locked: false };
};

const computePeriodFinancials = async (startDate: string, endDate: string) => {
  await Promise.all([
    ensureSalesTables(),
    ensurePurchaseTables(),
    ensureExpensesTable(),
    ensureServiceProviderTables(),
    ensureBankTables(),
    ensureShareholderTables(),
  ]);

  const [salesRows]: any = await pool.query(
    `SELECT
      COALESCE(SUM(net_total), 0) AS salesRevenue,
      COALESCE(SUM(total_cost), 0) AS cogs,
      COALESCE(SUM(total_profit), 0) AS grossProfit,
      COUNT(*) AS invoiceCount
     FROM sales WHERE sale_date >= ? AND sale_date <= ?`,
    [startDate, endDate]
  );

  const [expRows]: any = await pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS operatingExpenses
     FROM expenses
     WHERE status <> 'rejected' AND (currency IS NULL OR currency = '' OR currency = 'BDT')
       AND expense_date >= ? AND expense_date <= ?`,
    [startDate, endDate]
  );

  const [spRows]: any = await pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS spBills
     FROM service_provider_logs WHERE service_date >= ? AND service_date <= ?`,
    [startDate, endDate]
  );

  const [poExtraRows]: any = await pool.query(
    `SELECT extra_costs FROM purchases
     WHERE extra_cost_total > 0 AND purchase_date >= ? AND purchase_date <= ?`,
    [startDate, endDate]
  );
  let unlinkedPoExtra = 0;
  for (const row of poExtraRows || []) {
    const list = parseJson(row.extra_costs, []);
    if (Array.isArray(list)) {
      for (const ec of list) {
        const amt = Number(ec?.amount) || 0;
        const hasSp = Boolean(ec?.serviceProviderId && Number(ec.serviceProviderId) > 0);
        if (amt > 0 && !hasSp) {
          unlinkedPoExtra = round2(unlinkedPoExtra + amt);
        }
      }
    }
  }

  const [loanRows]: any = await pool.query(
    `SELECT COALESCE(SUM(interest_paid), 0) AS loanInterest
     FROM bank_loan_repayments WHERE payment_date >= ? AND payment_date <= ?`,
    [startDate, endDate]
  );

  const salesRevenue = round2(Number(salesRows?.[0]?.salesRevenue) || 0);
  const cogs = round2(Number(salesRows?.[0]?.cogs) || 0);
  const grossProfit = round2(Number(salesRows?.[0]?.grossProfit) || 0);
  const operatingExpenses = round2(Number(expRows?.[0]?.operatingExpenses) || 0);
  const serviceProviderBills = round2(Number(spRows?.[0]?.spBills) || 0);
  const serviceAndExtra = round2(serviceProviderBills + unlinkedPoExtra);
  const loanInterest = round2(Number(loanRows?.[0]?.loanInterest) || 0);
  const netProfit = round2(grossProfit - operatingExpenses - serviceAndExtra - loanInterest);

  const [shRows]: any = await pool.query(
    `SELECT id, shareholder_code AS shareholderCode, name, phone, share_percent AS sharePercent, status
     FROM shareholders WHERE status = 'active' ORDER BY share_percent DESC, id ASC`
  );

  return {
    startDate,
    endDate,
    invoiceCount: Number(salesRows?.[0]?.invoiceCount) || 0,
    salesRevenue,
    cogs,
    grossProfit,
    operatingExpenses,
    serviceProviderBills,
    unlinkedPoExtra,
    serviceAndExtra,
    loanInterest,
    netProfit,
    shareholders: (shRows || []).map((s: any) => ({
      id: Number(s.id),
      shareholderCode: s.shareholderCode,
      name: s.name,
      phone: s.phone,
      sharePercent: round2(Number(s.sharePercent) || 0),
      calculatedShare: round2((netProfit * (Number(s.sharePercent) || 0)) / 100),
    })),
  };
};

const generateVoucherNo = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<string> => {
  const year = new Date().getFullYear();
  const prefix = `DIV-${year}-`;
  const [rows]: any = await executor.query(
    `SELECT voucher_no FROM dividend_payouts WHERE voucher_no LIKE ? ORDER BY id DESC LIMIT 1`,
    [`${prefix}%`]
  );
  let nextSeq = 1;
  if (rows?.[0]?.voucher_no) {
    const parts = String(rows[0].voucher_no).split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (!Number.isNaN(last)) nextSeq = last + 1;
  }
  return `${prefix}${String(nextSeq).padStart(4, "0")}`;
};

const mapClosedPeriod = (r: any) => ({
  id: Number(r.id),
  periodType: r.period_type,
  periodKey: r.period_key,
  startDate: r.start_date,
  endDate: r.end_date,
  label: r.label,
  status: r.status,
  salesRevenue: round2(Number(r.sales_revenue) || 0),
  cogs: round2(Number(r.cogs) || 0),
  grossProfit: round2(Number(r.gross_profit) || 0),
  operatingExpenses: round2(Number(r.operating_expenses) || 0),
  serviceAndExtra: round2(Number(r.service_and_extra) || 0),
  loanInterest: round2(Number(r.loan_interest) || 0),
  netProfit: round2(Number(r.net_profit) || 0),
  snapshot: parseJson(r.snapshot, null),
  notes: r.notes || null,
  closedBy: r.closed_by ? Number(r.closed_by) : null,
  closedByName: r.closed_by_name || null,
  closedAt: r.closed_at,
  unlockedByName: r.unlocked_by_name || null,
  unlockedAt: r.unlocked_at,
});

const mapDividend = (r: any) => ({
  id: Number(r.id),
  voucherNo: r.voucher_no,
  shareholderId: Number(r.shareholder_id),
  shareholderCode: r.shareholder_code || null,
  shareholderName: r.shareholder_name,
  periodKey: r.period_key || null,
  periodLabel: r.period_label || null,
  payoutDate: r.payout_date,
  sharePercent: round2(Number(r.share_percent) || 0),
  periodNetProfit: round2(Number(r.period_net_profit) || 0),
  calculatedShare: round2(Number(r.calculated_share) || 0),
  paidAmount: round2(Number(r.paid_amount) || 0),
  paymentMethod: r.payment_method || "bank",
  bankName: r.bank_name || null,
  referenceNo: r.reference_no || null,
  deductedFromFund: Boolean(r.deducted_from_fund),
  notes: r.notes || null,
  recordedBy: r.recorded_by ? Number(r.recorded_by) : null,
  recordedByName: r.recorded_by_name || null,
  createdAt: r.created_at,
});

// ==================== CLOSED PERIODS ====================

export const getClosedPeriods = async (
  _req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePeriodClosingTables();
    const [rows]: any = await pool.query(
      `SELECT * FROM closed_periods ORDER BY period_key DESC, id DESC`
    );
    const list = (rows || []).map(mapClosedPeriod);
    res.json({
      success: true,
      data: list,
      summary: {
        total: list.length,
        lockedCount: list.filter((p: any) => p.status === "locked").length,
        unlockedCount: list.filter((p: any) => p.status === "unlocked").length,
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch closed periods",
      error: err?.message,
    });
  }
};

export const closePeriod = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePeriodClosingTables();
    const periodKey = String(req.body?.periodKey || "").trim();
    const notes = req.body?.notes ? String(req.body.notes).trim() : null;
    const bounds = getPeriodBounds(periodKey);
    if (!bounds) {
      res.status(400).json({
        success: false,
        message: "Please select a valid Month (YYYY-MM) or Year (YYYY).",
      });
      return;
    }

    const [existing]: any = await pool.query(
      "SELECT id, status FROM closed_periods WHERE period_key = ? LIMIT 1",
      [periodKey]
    );

    const financials = await computePeriodFinancials(bounds.startDate, bounds.endDate);

    if (existing && existing.length > 0) {
      if (existing[0].status === "locked") {
        res.status(400).json({
          success: false,
          message: `${bounds.label} is already closed and locked.`,
        });
        return;
      }
      // Update & re-lock existing unlocked period with refreshed snapshot
      await pool.query(
        `UPDATE closed_periods
         SET status = 'locked', sales_revenue = ?, cogs = ?, gross_profit = ?,
             operating_expenses = ?, service_and_extra = ?, loan_interest = ?,
             net_profit = ?, snapshot = ?, notes = ?,
             closed_by = ?, closed_by_name = ?, closed_at = NOW()
         WHERE id = ?`,
        [
          financials.salesRevenue.toFixed(2),
          financials.cogs.toFixed(2),
          financials.grossProfit.toFixed(2),
          financials.operatingExpenses.toFixed(2),
          financials.serviceAndExtra.toFixed(2),
          financials.loanInterest.toFixed(2),
          financials.netProfit.toFixed(2),
          JSON.stringify(financials),
          notes,
          req.user?.id || null,
          req.user?.name || "Admin",
          existing[0].id,
        ]
      );
      const [updated]: any = await pool.query(
        "SELECT * FROM closed_periods WHERE id = ? LIMIT 1",
        [existing[0].id]
      );
      res.json({
        success: true,
        message: `${bounds.label} re-closed and locked with updated snapshot.`,
        data: mapClosedPeriod(updated[0]),
      });
      return;
    }

    const [insertRes]: any = await pool.query(
      `INSERT INTO closed_periods (
        period_type, period_key, start_date, end_date, label, status,
        sales_revenue, cogs, gross_profit, operating_expenses,
        service_and_extra, loan_interest, net_profit, snapshot, notes,
        closed_by, closed_by_name
      ) VALUES (?, ?, ?, ?, ?, 'locked', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bounds.type,
        periodKey,
        bounds.startDate,
        bounds.endDate,
        bounds.label,
        financials.salesRevenue.toFixed(2),
        financials.cogs.toFixed(2),
        financials.grossProfit.toFixed(2),
        financials.operatingExpenses.toFixed(2),
        financials.serviceAndExtra.toFixed(2),
        financials.loanInterest.toFixed(2),
        financials.netProfit.toFixed(2),
        JSON.stringify(financials),
        notes,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || null,
        userName: req.user?.name || "Admin",
        action: "PERIOD_CLOSED",
        details: `Closed & locked ${bounds.label} (Net Profit: ৳${financials.netProfit.toFixed(2)})`,
      });
    } catch (_) {}

    const [created]: any = await pool.query(
      "SELECT * FROM closed_periods WHERE id = ? LIMIT 1",
      [insertRes.insertId]
    );
    res.status(201).json({
      success: true,
      message: `${bounds.label} closed and locked successfully.`,
      data: mapClosedPeriod(created[0]),
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to close period",
      error: err?.message,
    });
  }
};

export const unlockPeriod = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePeriodClosingTables();
    if (req.user?.role !== "super_admin") {
      res.status(403).json({
        success: false,
        code: "PERMISSION_DENIED",
        module: "shareholders",
        action: "edit",
        message: "Only a Super Admin can unlock a closed accounting period.",
      });
      return;
    }

    const id = parseInt(req.params.id, 10);
    const [rows]: any = await pool.query(
      "SELECT * FROM closed_periods WHERE id = ? LIMIT 1",
      [id]
    );
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Closed period not found." });
      return;
    }

    await pool.query(
      `UPDATE closed_periods
       SET status = 'unlocked', unlocked_by_name = ?, unlocked_at = NOW()
       WHERE id = ?`,
      [req.user?.name || "Super Admin", id]
    );

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || null,
        userName: req.user?.name || "Super Admin",
        action: "PERIOD_UNLOCKED",
        details: `Unlocked closed period ${rows[0].label}`,
      });
    } catch (_) {}

    res.json({
      success: true,
      message: `${rows[0].label} unlocked. Entries can now be modified.`,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to unlock period",
      error: err?.message,
    });
  }
};

// ==================== DIVIDEND PAYOUTS ====================

export const getDividendPreview = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePeriodClosingTables();
    const rawPeriod = typeof req.query.periodKey === "string" ? req.query.periodKey.trim() : "";
    let bounds = rawPeriod ? getPeriodBounds(rawPeriod) : null;

    if (!bounds) {
      const now = new Date();
      const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
      bounds = getPeriodBounds(key)!;
    }
    const effectiveKey = rawPeriod && getPeriodBounds(rawPeriod) ? rawPeriod : bounds.startDate.slice(0, 7);

    const financials = await computePeriodFinancials(bounds.startDate, bounds.endDate);

    // Fetch already paid dividends for this periodKey
    const [paidRows]: any = await pool.query(
      `SELECT shareholder_id, COALESCE(SUM(paid_amount), 0) AS alreadyPaid, COUNT(*) AS payoutCount
       FROM dividend_payouts
       WHERE period_key = ?
       GROUP BY shareholder_id`,
      [effectiveKey]
    );
    const paidMap = new Map<number, { alreadyPaid: number; payoutCount: number }>();
    for (const pr of paidRows || []) {
      paidMap.set(Number(pr.shareholder_id), {
        alreadyPaid: round2(Number(pr.alreadyPaid) || 0),
        payoutCount: Number(pr.payoutCount) || 0,
      });
    }

    const [closedRows]: any = await pool.query(
      "SELECT status, closed_at, closed_by_name FROM closed_periods WHERE period_key = ? LIMIT 1",
      [effectiveKey]
    );

    const shareholders = financials.shareholders.map((sh: any) => {
      const prev = paidMap.get(sh.id) || { alreadyPaid: 0, payoutCount: 0 };
      const payable = financials.netProfit > 0 ? sh.calculatedShare : 0;
      return {
        ...sh,
        alreadyPaid: prev.alreadyPaid,
        payoutCount: prev.payoutCount,
        remainingPayable: round2(Math.max(0, payable - prev.alreadyPaid)),
      };
    });

    const totalEntitled = round2(
      shareholders.reduce((sum: number, s: any) => sum + (s.calculatedShare > 0 ? s.calculatedShare : 0), 0)
    );
    const totalAlreadyPaid = round2(
      shareholders.reduce((sum: number, s: any) => sum + s.alreadyPaid, 0)
    );

    res.json({
      success: true,
      data: {
        periodKey: effectiveKey,
        periodLabel: bounds.label,
        periodType: bounds.type,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
        isLocked: closedRows?.[0]?.status === "locked",
        closedInfo: closedRows?.[0] || null,
        financials: {
          salesRevenue: financials.salesRevenue,
          cogs: financials.cogs,
          grossProfit: financials.grossProfit,
          operatingExpenses: financials.operatingExpenses,
          serviceAndExtra: financials.serviceAndExtra,
          loanInterest: financials.loanInterest,
          netProfit: financials.netProfit,
        },
        totalEntitled,
        totalAlreadyPaid,
        totalRemaining: round2(Math.max(0, totalEntitled - totalAlreadyPaid)),
        shareholders,
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to calculate dividend preview",
      error: err?.message,
    });
  }
};

export const getDividendPayouts = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensurePeriodClosingTables();
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "10"), 10) || 10));
    const offset = (page - 1) * limit;

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const periodKey = typeof req.query.periodKey === "string" ? req.query.periodKey.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";

    const where: string[] = [];
    const params: any[] = [];
    if (search) {
      where.push("(voucher_no LIKE ? OR shareholder_name LIKE ? OR reference_no LIKE ? OR period_label LIKE ?)");
      const q = `%${search}%`;
      params.push(q, q, q, q);
    }
    if (periodKey && periodKey !== "all") {
      where.push("period_key = ?");
      params.push(periodKey);
    }
    if (startDate) {
      where.push("payout_date >= ?");
      params.push(startDate);
    }
    if (endDate) {
      where.push("payout_date <= ?");
      params.push(endDate);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [countRows]: any = await pool.query(
      `SELECT COUNT(*) AS total,
        COALESCE(SUM(paid_amount), 0) AS totalDistributed,
        COALESCE(SUM(CASE WHEN deducted_from_fund = 1 THEN paid_amount ELSE 0 END), 0) AS deductedFromFundTotal
       FROM dividend_payouts ${whereSql}`,
      params
    );

    const [rows]: any = await pool.query(
      `SELECT * FROM dividend_payouts ${whereSql} ORDER BY payout_date DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const total = Number(countRows?.[0]?.total) || 0;
    res.json({
      success: true,
      data: (rows || []).map(mapDividend),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      summary: {
        totalPayouts: total,
        totalDistributed: round2(Number(countRows?.[0]?.totalDistributed) || 0),
        deductedFromFundTotal: round2(Number(countRows?.[0]?.deductedFromFundTotal) || 0),
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch dividend payouts",
      error: err?.message,
    });
  }
};

export const createDividendPayout = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  const connection = await pool.getConnection();
  try {
    await ensurePeriodClosingTables();
    const body = req.body || {};

    const shareholderId = Number(body.shareholderId);
    const paidAmount = round2(Number(body.paidAmount) || 0);
    if (!shareholderId || paidAmount <= 0) {
      res.status(400).json({
        success: false,
        message: "Valid shareholder and payout amount greater than zero are required.",
      });
      return;
    }

    const payoutDate =
      typeof body.payoutDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.payoutDate.trim())
        ? body.payoutDate.trim()
        : todayIso();

    const periodKey = body.periodKey ? String(body.periodKey).trim() : null;
    const bounds = periodKey ? getPeriodBounds(periodKey) : null;
    const periodLabel = body.periodLabel
      ? String(body.periodLabel).trim()
      : bounds?.label || periodKey || "General Distribution";

    const paymentMethod = String(body.paymentMethod || "bank").trim();
    const bankName = body.bankName ? String(body.bankName).trim() : null;
    const referenceNo = body.referenceNo ? String(body.referenceNo).trim() : null;
    const notes = body.notes ? String(body.notes).trim() : null;
    const deductFromFund = body.deductFromFund !== false;

    const sharePercent = round2(Number(body.sharePercent) || 0);
    const periodNetProfit = round2(Number(body.periodNetProfit) || 0);
    const calculatedShare = round2(Number(body.calculatedShare) || 0);

    await connection.beginTransaction();

    const [shRows]: any = await connection.query(
      "SELECT id, shareholder_code, name, share_percent FROM shareholders WHERE id = ? LIMIT 1",
      [shareholderId]
    );
    if (!shRows || shRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Shareholder not found." });
      return;
    }
    const sh = shRows[0];
    const voucherNo = await generateVoucherNo(connection);

    const [insertRes]: any = await connection.query(
      `INSERT INTO dividend_payouts (
        voucher_no, shareholder_id, shareholder_code, shareholder_name,
        period_key, period_label, payout_date, share_percent,
        period_net_profit, calculated_share, paid_amount,
        payment_method, bank_name, reference_no, deducted_from_fund, notes,
        recorded_by, recorded_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        voucherNo,
        shareholderId,
        sh.shareholder_code,
        sh.name,
        periodKey,
        periodLabel,
        payoutDate,
        (sharePercent || Number(sh.share_percent) || 0).toFixed(2),
        periodNetProfit.toFixed(2),
        calculatedShare.toFixed(2),
        paidAmount.toFixed(2),
        paymentMethod,
        bankName,
        referenceNo,
        deductFromFund ? 1 : 0,
        notes,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    if (deductFromFund) {
      await connection.query(
        `INSERT INTO main_balance_transactions (
          tx_date, direction, source_type, source_id, reference_no,
          title, description, payment_method, bank_name, amount, recorded_by, recorded_by_name
        ) VALUES (?, 'debit', 'dividend_payout', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          payoutDate,
          Number(insertRes.insertId),
          voucherNo,
          `Dividend Payout — ${sh.name}`,
          `${periodLabel} (${Number(sh.share_percent) || 0}% share)${notes ? ` · ${notes}` : ""}`,
          paymentMethod,
          bankName,
          paidAmount.toFixed(2),
          req.user?.id || null,
          req.user?.name || "Admin",
        ]
      );
    }

    const [created]: any = await connection.query(
      "SELECT * FROM dividend_payouts WHERE id = ? LIMIT 1",
      [insertRes.insertId]
    );
    await connection.commit();

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || null,
        userName: req.user?.name || "Admin",
        action: "DIVIDEND_PAYOUT",
        details: `Paid dividend ৳${paidAmount.toFixed(2)} to ${sh.name} (${voucherNo}, ${periodLabel})`,
      });
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: `Dividend payout ${voucherNo} of ৳${paidAmount.toLocaleString("en-BD", {
        minimumFractionDigits: 2,
      })} recorded for ${sh.name}.`,
      data: mapDividend(created[0]),
    });
  } catch (err: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    res.status(500).json({
      success: false,
      message: "Failed to record dividend payout",
      error: err?.message,
    });
  } finally {
    connection.release();
  }
};

export const deleteDividendPayout = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  const connection = await pool.getConnection();
  try {
    await ensurePeriodClosingTables();
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) {
      res.status(400).json({ success: false, message: "Invalid payout ID." });
      return;
    }

    await connection.beginTransaction();
    const [rows]: any = await connection.query(
      "SELECT * FROM dividend_payouts WHERE id = ? LIMIT 1",
      [id]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Dividend payout not found." });
      return;
    }

    await connection.query(
      "DELETE FROM main_balance_transactions WHERE source_type = 'dividend_payout' AND source_id = ?",
      [id]
    );
    await connection.query("DELETE FROM dividend_payouts WHERE id = ?", [id]);
    await connection.commit();

    res.json({
      success: true,
      message: `Dividend payout ${rows[0].voucher_no} deleted successfully.`,
    });
  } catch (err: any) {
    try {
      await connection.rollback();
    } catch (_) {}
    res.status(500).json({
      success: false,
      message: "Failed to delete dividend payout",
      error: err?.message,
    });
  } finally {
    connection.release();
  }
};
