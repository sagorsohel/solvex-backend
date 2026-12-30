import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const ALLOWED_LOAN_TYPES = [
  "term_loan",
  "cc_loan",
  "overdraft",
  "working_capital",
  "lc_loan",
  "other",
] as const;

const ALLOWED_PAYMENT_METHODS = [
  "bank",
  "cash",
  "cheque",
  "bkash",
  "nagad",
  "other",
] as const;

const todayIso = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
};

let tablesInitialized = false;

export const ensureBankTables = async (): Promise<void> => {
  if (tablesInitialized) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS banks (
        id INT AUTO_INCREMENT PRIMARY KEY,
        bank_code VARCHAR(32) UNIQUE NOT NULL,
        bank_name VARCHAR(191) NOT NULL,
        branch_name VARCHAR(191) NULL,
        account_name VARCHAR(191) NULL,
        account_number VARCHAR(100) NULL,
        routing_number VARCHAR(60) NULL,
        swift_code VARCHAR(60) NULL,
        contact_person VARCHAR(150) NULL,
        phone VARCHAR(50) NULL,
        email VARCHAR(191) NULL,
        address TEXT NULL,
        opening_balance DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        current_balance DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_bnk_status (status),
        INDEX idx_bnk_name (bank_name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS bank_loans (
        id INT AUTO_INCREMENT PRIMARY KEY,
        loan_no VARCHAR(40) UNIQUE NOT NULL,
        bank_id INT NOT NULL,
        loan_type ENUM('term_loan', 'cc_loan', 'overdraft', 'working_capital', 'lc_loan', 'other') NOT NULL DEFAULT 'term_loan',
        principal_amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        interest_rate DECIMAL(6, 2) NOT NULL DEFAULT 0.00,
        interest_period ENUM('monthly', 'yearly') NOT NULL DEFAULT 'yearly',
        interest_method ENUM('reducing', 'flat') NOT NULL DEFAULT 'reducing',
        late_fee_rate DECIMAL(6, 2) NOT NULL DEFAULT 0.00,
        interest_amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        estimated_emi DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        total_payable DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        principal_paid DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        interest_paid DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        remaining_principal DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        paid_amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        due_amount DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        start_date VARCHAR(20) NOT NULL,
        due_date VARCHAR(20) NULL,
        installments_count INT NULL,
        status ENUM('active', 'partial', 'settled') NOT NULL DEFAULT 'active',
        reference_no VARCHAR(120) NULL,
        notes TEXT NULL,
        created_by INT NULL,
        created_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_bl_bank (bank_id),
        INDEX idx_bl_status (status),
        INDEX idx_bl_start_date (start_date),
        CONSTRAINT fk_bl_bank FOREIGN KEY (bank_id) REFERENCES banks(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS bank_loan_repayments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        receipt_no VARCHAR(40) UNIQUE NOT NULL,
        loan_id INT NOT NULL,
        bank_id INT NOT NULL,
        payment_date VARCHAR(20) NOT NULL,
        principal_paid DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        interest_paid DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        total_paid DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
        payment_method ENUM('bank', 'cash', 'cheque', 'bkash', 'nagad', 'other') NOT NULL DEFAULT 'bank',
        reference_no VARCHAR(120) NULL,
        notes TEXT NULL,
        recorded_by INT NULL,
        recorded_by_name VARCHAR(150) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_blr_loan (loan_id),
        INDEX idx_blr_bank (bank_id),
        INDEX idx_blr_date (payment_date),
        CONSTRAINT fk_blr_loan FOREIGN KEY (loan_id) REFERENCES bank_loans(id) ON DELETE CASCADE,
        CONSTRAINT fk_blr_bank FOREIGN KEY (bank_id) REFERENCES banks(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Safe additive migrations for pre-existing bank_loans tables (BD Bank reducing balance rules)
    const dbName = process.env.DB_NAME || "solvex_db";
    const [blCols]: any = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'bank_loans'`,
      [dbName]
    );
    const blColSet = new Set((blCols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));
    const addBlCol = async (col: string, def: string) => {
      if (blColSet.has(col.toLowerCase())) return;
      try {
        await pool.query(`ALTER TABLE bank_loans ADD COLUMN \`${col}\` ${def}`);
        console.log(`[DB Migration] Added column bank_loans.${col}`);
      } catch (e: any) {
        console.warn(`Could not add bank_loans.${col}:`, e?.message);
      }
    };
    await addBlCol("interest_period", "ENUM('monthly', 'yearly') NOT NULL DEFAULT 'yearly' AFTER interest_rate");
    await addBlCol("interest_method", "ENUM('reducing', 'flat') NOT NULL DEFAULT 'reducing' AFTER interest_period");
    await addBlCol("late_fee_rate", "DECIMAL(6, 2) NOT NULL DEFAULT 0.00 AFTER interest_method");
    await addBlCol("estimated_emi", "DECIMAL(14, 2) NOT NULL DEFAULT 0.00 AFTER interest_amount");
    await addBlCol("principal_paid", "DECIMAL(14, 2) NOT NULL DEFAULT 0.00 AFTER total_payable");
    await addBlCol("interest_paid", "DECIMAL(14, 2) NOT NULL DEFAULT 0.00 AFTER principal_paid");
    await addBlCol("remaining_principal", "DECIMAL(14, 2) NOT NULL DEFAULT 0.00 AFTER interest_paid");

    // Safe backfill for legacy loans where remaining_principal was never set
    await pool.query(`
      UPDATE bank_loans
      SET remaining_principal = GREATEST(0, principal_amount - principal_paid)
      WHERE remaining_principal = 0 AND status <> 'settled' AND principal_amount > principal_paid
    `);

    tablesInitialized = true;
  } catch (err: any) {
    console.error("ensureBankTables Error:", err?.message || err);
  }
};

const generateSeqCode = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  table: string,
  col: string,
  prefix: string
): Promise<string> => {
  const [rows]: any = await executor.query(
    `SELECT \`${col}\` AS code FROM \`${table}\` WHERE \`${col}\` LIKE ? ORDER BY id DESC LIMIT 1`,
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
      `SELECT id FROM \`${table}\` WHERE \`${col}\` = ? LIMIT 1`,
      [candidate]
    );
    if (!exists || exists.length === 0) break;
    nextSeq += 1;
    candidate = `${prefix}${String(nextSeq).padStart(4, "0")}`;
  }
  return candidate;
};

const computeLoanScheduleTotals = (
  principal: number,
  ratePct: number,
  interestPeriod: "monthly" | "yearly",
  interestMethod: "reducing" | "flat",
  months: number
) => {
  const n = Math.max(1, Math.floor(months || 12));
  const rMonth =
    interestPeriod === "monthly" ? ratePct / 100 : ratePct / 100 / 12;

  if (rMonth <= 0 || principal <= 0) {
    return {
      estimatedEmi: round2(principal / n),
      totalInterest: 0,
      totalPayable: round2(principal),
    };
  }

  if (interestMethod === "flat") {
    const totalInterest = round2(principal * rMonth * n);
    const totalPayable = round2(principal + totalInterest);
    return {
      estimatedEmi: round2(totalPayable / n),
      totalInterest,
      totalPayable,
    };
  }

  // Standard Bangladesh Bank reducing-balance EMI formula
  const factor = Math.pow(1 + rMonth, n);
  const emi = (principal * rMonth * factor) / (factor - 1);
  let bal = principal;
  let totalInt = 0;
  for (let i = 1; i <= n; i++) {
    const mInt = bal * rMonth;
    totalInt += mInt;
    const mPrin = i === n ? bal : emi - mInt;
    bal = Math.max(0, bal - mPrin);
  }
  const totalInterest = round2(totalInt);
  return {
    estimatedEmi: round2(emi),
    totalInterest,
    totalPayable: round2(principal + totalInterest),
  };
};

const computeMonthsElapsed = (fromDateStr?: string | null): number => {
  if (!fromDateStr) return 0;
  const from = new Date(fromDateStr.includes("T") ? fromDateStr : `${fromDateStr}T00:00:00`);
  if (Number.isNaN(from.getTime())) return 0;
  const now = new Date();
  const months =
    (now.getFullYear() - from.getFullYear()) * 12 +
    (now.getMonth() - from.getMonth());
  const dayAdj = now.getDate() > from.getDate() ? 1 : 0;
  return Math.max(0, months + (months === 0 && dayAdj === 0 ? 0 : 0));
};

const recalculateLoanTotals = async (
  executor: { query: (sql: string, params?: any[]) => Promise<any> },
  loanId: number
) => {
  const [loanRows]: any = await executor.query(
    "SELECT principal_amount, interest_amount, total_payable, interest_method FROM bank_loans WHERE id = ? LIMIT 1",
    [loanId]
  );
  const principalAmount = round2(Number(loanRows?.[0]?.principal_amount) || 0);
  const totalPayable = round2(Number(loanRows?.[0]?.total_payable) || 0);
  const method = loanRows?.[0]?.interest_method === "flat" ? "flat" : "reducing";

  const [sumRows]: any = await executor.query(
    `SELECT
      COALESCE(SUM(total_paid), 0) AS paid,
      COALESCE(SUM(principal_paid), 0) AS pPaid,
      COALESCE(SUM(interest_paid), 0) AS iPaid
     FROM bank_loan_repayments WHERE loan_id = ?`,
    [loanId]
  );
  const paid = round2(Number(sumRows?.[0]?.paid) || 0);
  const pPaid = round2(Number(sumRows?.[0]?.pPaid) || 0);
  const iPaid = round2(Number(sumRows?.[0]?.iPaid) || 0);
  const remainingPrincipal = round2(Math.max(0, principalAmount - pPaid));

  // On reducing balance loans, once remaining principal reaches 0 the loan is settled!
  const due =
    method === "reducing"
      ? remainingPrincipal <= 0.005
        ? 0
        : round2(Math.max(0, totalPayable - paid, remainingPrincipal))
      : round2(Math.max(0, totalPayable - paid));

  let status: "active" | "partial" | "settled" = "active";
  if (remainingPrincipal <= 0.005 && method === "reducing") status = "settled";
  else if (due <= 0) status = "settled";
  else if (paid > 0) status = "partial";

  await executor.query(
    `UPDATE bank_loans
     SET principal_paid = ?, interest_paid = ?, remaining_principal = ?,
         paid_amount = ?, due_amount = ?, status = ?
     WHERE id = ?`,
    [
      pPaid.toFixed(2),
      iPaid.toFixed(2),
      remainingPrincipal.toFixed(2),
      paid.toFixed(2),
      due.toFixed(2),
      status,
      loanId,
    ]
  );
  return { paid, due, principalPaid: pPaid, interestPaid: iPaid, remainingPrincipal, status };
};

const normalizeBank = (row: any) => ({
  id: Number(row.id),
  bankCode: row.bank_code,
  bankName: row.bank_name,
  branchName: row.branch_name || null,
  accountName: row.account_name || null,
  accountNumber: row.account_number || null,
  routingNumber: row.routing_number || null,
  swiftCode: row.swift_code || null,
  contactPerson: row.contact_person || null,
  phone: row.phone || null,
  email: row.email || null,
  address: row.address || null,
  openingBalance: Number(row.opening_balance) || 0,
  currentBalance: Number(row.current_balance) || 0,
  status: row.status === "inactive" ? "inactive" : "active",
  notes: row.notes || null,
  loansCount: Number(row.loans_count) || 0,
  activeLoansCount: Number(row.active_loans_count) || 0,
  totalLoanAmount: Number(row.total_loan_amount) || 0,
  totalLoanPaid: Number(row.total_loan_paid) || 0,
  totalLoanDue: Number(row.total_loan_due) || 0,
  createdBy: row.created_by_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const normalizeLoan = (row: any) => {
  const principalAmount = Number(row.principal_amount) || 0;
  const interestRate = Number(row.interest_rate) || 0;
  const interestPeriod: "monthly" | "yearly" =
    row.interest_period === "monthly" ? "monthly" : "yearly";
  const interestMethod: "reducing" | "flat" =
    row.interest_method === "flat" ? "flat" : "reducing";
  const lateFeeRate = Number(row.late_fee_rate) || 0;
  const principalPaid = Number(row.principal_paid) || 0;
  const interestPaid = Number(row.interest_paid) || 0;
  const remainingPrincipal =
    row.status === "settled"
      ? 0
      : row.remaining_principal !== undefined && row.remaining_principal !== null
      ? Math.max(0, Number(row.remaining_principal))
      : Math.max(0, round2(principalAmount - principalPaid));

  const monthlyRate =
    interestPeriod === "monthly" ? interestRate / 100 : interestRate / 100 / 12;

  // Interest for the next single month on the actual remaining principal (BD Bank reducing balance rule!)
  const nextPeriodInterest =
    row.status === "settled" || remainingPrincipal <= 0
      ? 0
      : interestMethod === "reducing"
      ? round2(remainingPrincipal * monthlyRate)
      : round2(principalAmount * monthlyRate);

  // Overdue calculation if today > dueDate and loan is still open
  let isOverdue = false;
  let overdueMonths = 0;
  let overduePenalty = 0;
  if (row.status !== "settled" && row.due_date && remainingPrincipal > 0) {
    const dueD = new Date(`${row.due_date}T00:00:00`);
    const now = new Date();
    if (!Number.isNaN(dueD.getTime()) && now.getTime() > dueD.getTime()) {
      isOverdue = true;
      const daysOver = Math.floor((now.getTime() - dueD.getTime()) / (1000 * 60 * 60 * 24));
      overdueMonths = Math.max(1, Math.ceil(daysOver / 30));
      if (lateFeeRate > 0) {
        overduePenalty = round2(remainingPrincipal * (lateFeeRate / 100) * overdueMonths);
      }
    }
  }

  const monthsSinceStart = computeMonthsElapsed(row.start_date);
  const dueAmount = Number(row.due_amount) || 0;
  // Live balance grows automatically when overdue penalty applies!
  const effectiveDueAmount =
    row.status === "settled" ? 0 : round2(Math.max(dueAmount, remainingPrincipal) + overduePenalty);

  return {
    id: Number(row.id),
    loanNo: row.loan_no,
    bankId: Number(row.bank_id),
    bankName: row.bank_name || undefined,
    bankCode: row.bank_code || undefined,
    loanType: row.loan_type || "term_loan",
    principalAmount,
    interestRate,
    interestPeriod,
    interestMethod,
    lateFeeRate,
    interestAmount: Number(row.interest_amount) || 0,
    estimatedEmi: Number(row.estimated_emi) || 0,
    totalPayable: Number(row.total_payable) || 0,
    principalPaid,
    interestPaid,
    remainingPrincipal,
    nextPeriodInterest,
    isOverdue,
    overdueMonths,
    overduePenalty,
    monthsSinceStart,
    effectiveDueAmount,
    paidAmount: Number(row.paid_amount) || 0,
    dueAmount,
    startDate: row.start_date,
    dueDate: row.due_date || null,
    installmentsCount: row.installments_count ? Number(row.installments_count) : null,
    status: row.status || "active",
    referenceNo: row.reference_no || null,
    notes: row.notes || null,
    repaymentsCount: Number(row.repayments_count) || 0,
    createdBy: row.created_by_name || null,
    createdAt: row.created_at,
  };
};

const normalizeRepayment = (row: any) => ({
  id: Number(row.id),
  receiptNo: row.receipt_no,
  loanId: Number(row.loan_id),
  loanNo: row.loan_no || undefined,
  bankId: Number(row.bank_id),
  bankName: row.bank_name || undefined,
  bankCode: row.bank_code || undefined,
  paymentDate: row.payment_date,
  principalPaid: Number(row.principal_paid) || 0,
  interestPaid: Number(row.interest_paid) || 0,
  totalPaid: Number(row.total_paid) || 0,
  paymentMethod: row.payment_method || "bank",
  referenceNo: row.reference_no || null,
  notes: row.notes || null,
  recordedBy: row.recorded_by_name || null,
  createdAt: row.created_at,
});

// ==========================================
// BANKS CRUD
// ==========================================

export const getBanks = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBankTables();
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];
    if (search) {
      whereClauses.push(
        "(b.bank_name LIKE ? OR b.bank_code LIKE ? OR b.branch_name LIKE ? OR b.account_number LIKE ? OR b.phone LIKE ?)"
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
        (SELECT COUNT(*) FROM bank_loans bl WHERE bl.bank_id = b.id) AS loans_count,
        (SELECT COUNT(*) FROM bank_loans bl WHERE bl.bank_id = b.id AND bl.status != 'settled') AS active_loans_count,
        (SELECT COALESCE(SUM(bl.total_payable), 0) FROM bank_loans bl WHERE bl.bank_id = b.id) AS total_loan_amount,
        (SELECT COALESCE(SUM(bl.paid_amount), 0) FROM bank_loans bl WHERE bl.bank_id = b.id) AS total_loan_paid,
        (SELECT COALESCE(SUM(bl.due_amount), 0) FROM bank_loans bl WHERE bl.bank_id = b.id) AS total_loan_due
      FROM banks b
      ${whereSql}
      ORDER BY b.id DESC
      `,
      params
    );

    const [bankStats]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalBanks,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS activeBanks
      FROM banks
    `);
    const [loanStats]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalLoans,
        SUM(CASE WHEN status != 'settled' THEN 1 ELSE 0 END) AS activeLoans,
        SUM(CASE WHEN status = 'settled' THEN 1 ELSE 0 END) AS settledLoans,
        COALESCE(SUM(principal_amount), 0) AS totalPrincipal,
        COALESCE(SUM(total_payable), 0) AS totalPayable,
        COALESCE(SUM(paid_amount), 0) AS totalPaid,
        COALESCE(SUM(due_amount), 0) AS totalDue
      FROM bank_loans
    `);
    const [repCount]: any = await pool.query(
      "SELECT COUNT(*) AS cnt FROM bank_loan_repayments"
    );

    const bs = bankStats?.[0] || {};
    const ls = loanStats?.[0] || {};

    res.json({
      success: true,
      data: (rows || []).map(normalizeBank),
      stats: {
        totalBanks: Number(bs.totalBanks) || 0,
        activeBanks: Number(bs.activeBanks) || 0,
        totalLoans: Number(ls.totalLoans) || 0,
        activeLoans: Number(ls.activeLoans) || 0,
        settledLoans: Number(ls.settledLoans) || 0,
        totalPrincipal: Number(ls.totalPrincipal) || 0,
        totalPayable: Number(ls.totalPayable) || 0,
        totalPaid: Number(ls.totalPaid) || 0,
        totalDue: Number(ls.totalDue) || 0,
        totalRepaymentsCount: Number(repCount?.[0]?.cnt) || 0,
      },
    });
  } catch (error: any) {
    console.error("getBanks Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load banks",
      error: error.message,
    });
  }
};

export const getBankById = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBankTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid bank ID" });
      return;
    }

    const [rows]: any = await pool.query(
      `
      SELECT
        b.*,
        (SELECT COUNT(*) FROM bank_loans bl WHERE bl.bank_id = b.id) AS loans_count,
        (SELECT COUNT(*) FROM bank_loans bl WHERE bl.bank_id = b.id AND bl.status != 'settled') AS active_loans_count,
        (SELECT COALESCE(SUM(bl.total_payable), 0) FROM bank_loans bl WHERE bl.bank_id = b.id) AS total_loan_amount,
        (SELECT COALESCE(SUM(bl.paid_amount), 0) FROM bank_loans bl WHERE bl.bank_id = b.id) AS total_loan_paid,
        (SELECT COALESCE(SUM(bl.due_amount), 0) FROM bank_loans bl WHERE bl.bank_id = b.id) AS total_loan_due
      FROM banks b
      WHERE b.id = ?
      LIMIT 1
      `,
      [id]
    );
    if (!rows || rows.length === 0) {
      res.status(404).json({ success: false, message: "Bank not found" });
      return;
    }

    const [loanRows]: any = await pool.query(
      `SELECT bl.*,
        (SELECT COUNT(*) FROM bank_loan_repayments r WHERE r.loan_id = bl.id) AS repayments_count
       FROM bank_loans bl
       WHERE bl.bank_id = ?
       ORDER BY bl.start_date DESC, bl.id DESC`,
      [id]
    );

    const [repRows]: any = await pool.query(
      `SELECT r.*, bl.loan_no
       FROM bank_loan_repayments r
       INNER JOIN bank_loans bl ON bl.id = r.loan_id
       WHERE r.bank_id = ?
       ORDER BY r.payment_date DESC, r.id DESC`,
      [id]
    );

    res.json({
      success: true,
      data: {
        ...normalizeBank(rows[0]),
        loans: (loanRows || []).map(normalizeLoan),
        repayments: (repRows || []).map(normalizeRepayment),
      },
    });
  } catch (error: any) {
    console.error("getBankById Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load bank details",
      error: error.message,
    });
  }
};

export const createBank = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBankTables();
    const body = req.body || {};
    const bankName = String(body.bankName || "").trim();
    if (!bankName) {
      res.status(400).json({ success: false, message: "Bank name is required." });
      return;
    }

    const code = await generateSeqCode(pool, "banks", "bank_code", "BNK-");
    const opening = round2(Math.max(0, Number(body.openingBalance) || 0));
    const status = body.status === "inactive" ? "inactive" : "active";

    const [result]: any = await pool.query(
      `INSERT INTO banks (
        bank_code, bank_name, branch_name, account_name, account_number,
        routing_number, swift_code, contact_person, phone, email, address,
        opening_balance, current_balance, status, notes, created_by, created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        bankName,
        body.branchName ? String(body.branchName).trim() : null,
        body.accountName ? String(body.accountName).trim() : null,
        body.accountNumber ? String(body.accountNumber).trim() : null,
        body.routingNumber ? String(body.routingNumber).trim() : null,
        body.swiftCode ? String(body.swiftCode).trim() : null,
        body.contactPerson ? String(body.contactPerson).trim() : null,
        body.phone ? String(body.phone).trim() : null,
        body.email ? String(body.email).trim() : null,
        body.address ? String(body.address).trim() : null,
        opening.toFixed(2),
        opening.toFixed(2),
        status,
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const [created]: any = await pool.query("SELECT * FROM banks WHERE id = ? LIMIT 1", [
      result.insertId,
    ]);

    res.status(201).json({
      success: true,
      message: `Bank "${bankName}" added successfully.`,
      data: normalizeBank(created[0]),
    });
  } catch (error: any) {
    console.error("createBank Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to add bank",
      error: error.message,
    });
  }
};

export const updateBank = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBankTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid bank ID" });
      return;
    }

    const [existingRows]: any = await pool.query("SELECT * FROM banks WHERE id = ? LIMIT 1", [
      id,
    ]);
    if (!existingRows || existingRows.length === 0) {
      res.status(404).json({ success: false, message: "Bank not found" });
      return;
    }
    const existing = existingRows[0];
    const body = req.body || {};
    const nextName =
      body.bankName !== undefined ? String(body.bankName).trim() : existing.bank_name;
    if (!nextName) {
      res.status(400).json({ success: false, message: "Bank name is required." });
      return;
    }

    const strOrNull = (val: any, fallback: any) =>
      val !== undefined ? (val ? String(val).trim() : null) : fallback;

    await pool.query(
      `UPDATE banks
       SET bank_name = ?, branch_name = ?, account_name = ?, account_number = ?,
           routing_number = ?, swift_code = ?, contact_person = ?, phone = ?,
           email = ?, address = ?, status = ?, notes = ?
       WHERE id = ?`,
      [
        nextName,
        strOrNull(body.branchName, existing.branch_name),
        strOrNull(body.accountName, existing.account_name),
        strOrNull(body.accountNumber, existing.account_number),
        strOrNull(body.routingNumber, existing.routing_number),
        strOrNull(body.swiftCode, existing.swift_code),
        strOrNull(body.contactPerson, existing.contact_person),
        strOrNull(body.phone, existing.phone),
        strOrNull(body.email, existing.email),
        strOrNull(body.address, existing.address),
        body.status !== undefined
          ? body.status === "inactive"
            ? "inactive"
            : "active"
          : existing.status,
        strOrNull(body.notes, existing.notes),
        id,
      ]
    );

    const [updated]: any = await pool.query("SELECT * FROM banks WHERE id = ? LIMIT 1", [id]);
    res.json({
      success: true,
      message: "Bank updated successfully.",
      data: normalizeBank(updated[0]),
    });
  } catch (error: any) {
    console.error("updateBank Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update bank",
      error: error.message,
    });
  }
};

export const deleteBank = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBankTables();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ success: false, message: "Invalid bank ID" });
      return;
    }

    const [dueRows]: any = await pool.query(
      "SELECT COALESCE(SUM(due_amount), 0) AS due FROM bank_loans WHERE bank_id = ?",
      [id]
    );
    const due = Number(dueRows?.[0]?.due) || 0;
    if (due > 0) {
      res.status(400).json({
        success: false,
        message: `Cannot delete bank with unpaid loan balance of ৳${due.toLocaleString("en-BD")}. Settle loans first.`,
      });
      return;
    }

    const [delRes]: any = await pool.query("DELETE FROM banks WHERE id = ?", [id]);
    if (!delRes?.affectedRows) {
      res.status(404).json({ success: false, message: "Bank not found" });
      return;
    }
    res.json({ success: true, message: "Bank deleted successfully." });
  } catch (error: any) {
    console.error("deleteBank Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete bank",
      error: error.message,
    });
  }
};

// ==========================================
// LOANS & REPAYMENTS
// ==========================================

export const getAllLoans = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBankTables();
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const bankId = req.query.bankId ? Number(req.query.bankId) : null;
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const loanType = typeof req.query.loanType === "string" ? req.query.loanType.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];
    if (search) {
      whereClauses.push(
        "(bl.loan_no LIKE ? OR bl.reference_no LIKE ? OR b.bank_name LIKE ? OR b.bank_code LIKE ? OR bl.notes LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }
    if (bankId && Number.isFinite(bankId)) {
      whereClauses.push("bl.bank_id = ?");
      params.push(bankId);
    }
    if (status && status !== "all" && ["active", "partial", "settled"].includes(status)) {
      whereClauses.push("bl.status = ?");
      params.push(status);
    }
    if (loanType && loanType !== "all" && (ALLOWED_LOAN_TYPES as readonly string[]).includes(loanType)) {
      whereClauses.push("bl.loan_type = ?");
      params.push(loanType);
    }
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `
      SELECT
        bl.*,
        b.bank_name,
        b.bank_code,
        (SELECT COUNT(*) FROM bank_loan_repayments r WHERE r.loan_id = bl.id) AS repayments_count
      FROM bank_loans bl
      INNER JOIN banks b ON b.id = bl.bank_id
      ${whereSql}
      ORDER BY bl.start_date DESC, bl.id DESC
      `,
      params
    );

    res.json({
      success: true,
      data: (rows || []).map(normalizeLoan),
    });
  } catch (error: any) {
    console.error("getAllLoans Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load loans",
      error: error.message,
    });
  }
};

export const getAllRepayments = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBankTables();
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const bankId = req.query.bankId ? Number(req.query.bankId) : null;
    const paymentMethod =
      typeof req.query.paymentMethod === "string" ? req.query.paymentMethod.trim() : "";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";

    const whereClauses: string[] = [];
    const params: any[] = [];
    if (search) {
      whereClauses.push(
        "(r.receipt_no LIKE ? OR r.reference_no LIKE ? OR bl.loan_no LIKE ? OR b.bank_name LIKE ? OR r.notes LIKE ?)"
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }
    if (bankId && Number.isFinite(bankId)) {
      whereClauses.push("r.bank_id = ?");
      params.push(bankId);
    }
    if (
      paymentMethod &&
      paymentMethod !== "all" &&
      (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
    ) {
      whereClauses.push("r.payment_method = ?");
      params.push(paymentMethod);
    }
    if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      whereClauses.push("r.payment_date >= ?");
      params.push(startDate);
    }
    if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      whereClauses.push("r.payment_date <= ?");
      params.push(endDate);
    }
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `
      SELECT
        r.*,
        bl.loan_no,
        b.bank_name,
        b.bank_code
      FROM bank_loan_repayments r
      INNER JOIN bank_loans bl ON bl.id = r.loan_id
      INNER JOIN banks b ON b.id = r.bank_id
      ${whereSql}
      ORDER BY r.payment_date DESC, r.id DESC
      `,
      params
    );

    const totalRepaid = (rows || []).reduce(
      (sum: number, r: any) => sum + (Number(r.total_paid) || 0),
      0
    );

    res.json({
      success: true,
      data: (rows || []).map(normalizeRepayment),
      totalRepaid: round2(totalRepaid),
    });
  } catch (error: any) {
    console.error("getAllRepayments Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load repayment history",
      error: error.message,
    });
  }
};

export const createLoan = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureBankTables();
  const connection = await pool.getConnection();
  try {
    const bankId = Number(req.params.id);
    if (!Number.isFinite(bankId)) {
      res.status(400).json({ success: false, message: "Invalid bank ID" });
      return;
    }

    const body = req.body || {};
    const principalAmount = round2(Math.max(0, Number(body.principalAmount) || 0));
    if (principalAmount <= 0) {
      res.status(400).json({
        success: false,
        message: "Loan principal amount must be greater than 0.",
      });
      return;
    }

    const interestRate = round2(Math.max(0, Number(body.interestRate) || 0));
    const interestPeriod: "monthly" | "yearly" =
      body.interestPeriod === "monthly" ? "monthly" : "yearly";
    const interestMethod: "reducing" | "flat" =
      body.interestMethod === "flat" ? "flat" : "reducing";
    const lateFeeRate = round2(Math.max(0, Number(body.lateFeeRate) || 0));
    const installmentsCount = body.installmentsCount
      ? Math.max(1, Math.floor(Number(body.installmentsCount)))
      : 12;

    const autoCalc = computeLoanScheduleTotals(
      principalAmount,
      interestRate,
      interestPeriod,
      interestMethod,
      installmentsCount
    );

    // Fully overridable: if user types a custom Interest Amount or EMI, honor it!
    const interestAmount =
      body.interestAmount !== undefined && body.interestAmount !== "" && body.interestAmount !== null
        ? round2(Math.max(0, Number(body.interestAmount) || 0))
        : autoCalc.totalInterest;
    const totalPayable = round2(principalAmount + interestAmount);
    const estimatedEmi =
      body.estimatedEmi !== undefined && body.estimatedEmi !== "" && body.estimatedEmi !== null
        ? round2(Math.max(0, Number(body.estimatedEmi) || 0))
        : body.interestAmount !== undefined && body.interestAmount !== ""
        ? round2(totalPayable / installmentsCount)
        : autoCalc.estimatedEmi;

    const rawType = String(body.loanType || "term_loan");
    const loanType = (ALLOWED_LOAN_TYPES as readonly string[]).includes(rawType)
      ? rawType
      : "term_loan";

    const startDate =
      body.startDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.startDate))
        ? String(body.startDate)
        : todayIso();

    let dueDate: string | null =
      body.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.dueDate))
        ? String(body.dueDate)
        : null;
    if (!dueDate && installmentsCount > 0) {
      const sd = new Date(`${startDate}T00:00:00`);
      if (!Number.isNaN(sd.getTime())) {
        sd.setMonth(sd.getMonth() + installmentsCount);
        dueDate = `${sd.getFullYear()}-${String(sd.getMonth() + 1).padStart(2, "0")}-${String(
          sd.getDate()
        ).padStart(2, "0")}`;
      }
    }

    await connection.beginTransaction();

    const [bankRows]: any = await connection.query(
      "SELECT id, bank_name FROM banks WHERE id = ? FOR UPDATE",
      [bankId]
    );
    if (!bankRows || bankRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Bank not found." });
      return;
    }

    const year = new Date().getFullYear();
    const loanNo = await generateSeqCode(connection, "bank_loans", "loan_no", `LN-${year}-`);

    const [result]: any = await connection.query(
      `INSERT INTO bank_loans (
        loan_no, bank_id, loan_type, principal_amount, interest_rate,
        interest_period, interest_method, late_fee_rate,
        interest_amount, estimated_emi, total_payable,
        principal_paid, interest_paid, remaining_principal,
        paid_amount, due_amount, start_date, due_date,
        installments_count, status, reference_no, notes, created_by, created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      [
        loanNo,
        bankId,
        loanType,
        principalAmount.toFixed(2),
        interestRate.toFixed(2),
        interestPeriod,
        interestMethod,
        lateFeeRate.toFixed(2),
        interestAmount.toFixed(2),
        estimatedEmi.toFixed(2),
        totalPayable.toFixed(2),
        principalAmount.toFixed(2),
        totalPayable.toFixed(2),
        startDate,
        dueDate,
        installmentsCount,
        body.referenceNo ? String(body.referenceNo).trim() : null,
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    await connection.commit();

    const [created]: any = await pool.query(
      `SELECT bl.*, b.bank_name, b.bank_code FROM bank_loans bl INNER JOIN banks b ON b.id = bl.bank_id WHERE bl.id = ? LIMIT 1`,
      [result.insertId]
    );

    res.status(201).json({
      success: true,
      message: `Loan #${loanNo} of ৳${principalAmount.toLocaleString("en-BD")} recorded from ${bankRows[0].bank_name}.`,
      data: normalizeLoan(created[0]),
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("createLoan Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to record bank loan",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const updateLoan = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureBankTables();
  const connection = await pool.getConnection();
  try {
    const loanId = Number(req.params.loanId);
    if (!Number.isFinite(loanId)) {
      res.status(400).json({ success: false, message: "Invalid loan ID" });
      return;
    }

    const body = req.body || {};
    const principalAmount = round2(Math.max(0, Number(body.principalAmount) || 0));
    if (principalAmount <= 0) {
      res.status(400).json({
        success: false,
        message: "Loan principal amount must be greater than 0.",
      });
      return;
    }

    await connection.beginTransaction();

    const [existingRows]: any = await connection.query(
      "SELECT * FROM bank_loans WHERE id = ? FOR UPDATE",
      [loanId]
    );
    if (!existingRows || existingRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Loan not found." });
      return;
    }
    const existing = existingRows[0];

    const interestRate = round2(Math.max(0, Number(body.interestRate) || 0));
    const interestPeriod: "monthly" | "yearly" =
      body.interestPeriod === "monthly" ? "monthly" : "yearly";
    const interestMethod: "reducing" | "flat" =
      body.interestMethod === "flat" ? "flat" : "reducing";
    const lateFeeRate = round2(Math.max(0, Number(body.lateFeeRate) || 0));
    const installmentsCount = body.installmentsCount
      ? Math.max(1, Math.floor(Number(body.installmentsCount)))
      : Number(existing.installments_count) || 12;

    const autoCalc = computeLoanScheduleTotals(
      principalAmount,
      interestRate,
      interestPeriod,
      interestMethod,
      installmentsCount
    );

    const interestAmount =
      body.interestAmount !== undefined && body.interestAmount !== "" && body.interestAmount !== null
        ? round2(Math.max(0, Number(body.interestAmount) || 0))
        : autoCalc.totalInterest;
    const totalPayable = round2(principalAmount + interestAmount);
    const estimatedEmi =
      body.estimatedEmi !== undefined && body.estimatedEmi !== "" && body.estimatedEmi !== null
        ? round2(Math.max(0, Number(body.estimatedEmi) || 0))
        : body.interestAmount !== undefined && body.interestAmount !== ""
        ? round2(totalPayable / installmentsCount)
        : autoCalc.estimatedEmi;

    const rawType = String(body.loanType || existing.loan_type || "term_loan");
    const loanType = (ALLOWED_LOAN_TYPES as readonly string[]).includes(rawType)
      ? rawType
      : "term_loan";

    const startDate =
      body.startDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.startDate))
        ? String(body.startDate)
        : String(existing.start_date).slice(0, 10);

    const dueDate: string | null =
      body.dueDate === "" || body.dueDate === null
        ? null
        : body.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.dueDate))
        ? String(body.dueDate)
        : existing.due_date
        ? String(existing.due_date).slice(0, 10)
        : null;

    await connection.query(
      `UPDATE bank_loans
       SET loan_type = ?, principal_amount = ?, interest_rate = ?,
           interest_period = ?, interest_method = ?, late_fee_rate = ?,
           interest_amount = ?, estimated_emi = ?, total_payable = ?,
           start_date = ?, due_date = ?, installments_count = ?,
           reference_no = ?, notes = ?
       WHERE id = ?`,
      [
        loanType,
        principalAmount.toFixed(2),
        interestRate.toFixed(2),
        interestPeriod,
        interestMethod,
        lateFeeRate.toFixed(2),
        interestAmount.toFixed(2),
        estimatedEmi.toFixed(2),
        totalPayable.toFixed(2),
        startDate,
        dueDate,
        installmentsCount,
        body.referenceNo !== undefined ? (String(body.referenceNo || "").trim() || null) : existing.reference_no,
        body.notes !== undefined ? (String(body.notes || "").trim() || null) : existing.notes,
        loanId,
      ]
    );

    const totals = await recalculateLoanTotals(connection, loanId);
    await connection.commit();

    const [updated]: any = await pool.query(
      `SELECT bl.*, b.bank_name, b.bank_code,
              (SELECT COUNT(*) FROM bank_loan_repayments r WHERE r.loan_id = bl.id) AS repayments_count
       FROM bank_loans bl INNER JOIN banks b ON b.id = bl.bank_id
       WHERE bl.id = ? LIMIT 1`,
      [loanId]
    );

    res.json({
      success: true,
      message: `Loan #${existing.loan_no} updated and balance recalculated.`,
      data: normalizeLoan(updated[0]),
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("updateLoan Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update bank loan",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const deleteLoan = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureBankTables();
    const loanId = Number(req.params.loanId);
    if (!Number.isFinite(loanId)) {
      res.status(400).json({ success: false, message: "Invalid loan ID" });
      return;
    }

    const [delRes]: any = await pool.query("DELETE FROM bank_loans WHERE id = ?", [loanId]);
    if (!delRes?.affectedRows) {
      res.status(404).json({ success: false, message: "Loan not found" });
      return;
    }
    res.json({ success: true, message: "Loan and linked repayments deleted." });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: "Failed to delete loan",
      error: error.message,
    });
  }
};

export const recordLoanRepayment = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureBankTables();
  const connection = await pool.getConnection();
  try {
    const loanId = Number(req.params.loanId);
    if (!Number.isFinite(loanId)) {
      res.status(400).json({ success: false, message: "Invalid loan ID" });
      return;
    }

    const body = req.body || {};
    const principalPaid = round2(Math.max(0, Number(body.principalPaid) || 0));
    const interestPaid = round2(Math.max(0, Number(body.interestPaid) || 0));
    const totalPaid =
      principalPaid + interestPaid > 0
        ? round2(principalPaid + interestPaid)
        : round2(Math.max(0, Number(body.amount) || 0));

    if (totalPaid <= 0) {
      res.status(400).json({
        success: false,
        message: "Repayment amount must be greater than 0.",
      });
      return;
    }

    const finalPrincipal =
      principalPaid + interestPaid > 0 ? principalPaid : totalPaid;

    await connection.beginTransaction();

    const [loanRows]: any = await connection.query(
      "SELECT * FROM bank_loans WHERE id = ? FOR UPDATE",
      [loanId]
    );
    if (!loanRows || loanRows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Loan not found." });
      return;
    }
    const loan = loanRows[0];

    const year = new Date().getFullYear();
    const receiptNo = await generateSeqCode(
      connection,
      "bank_loan_repayments",
      "receipt_no",
      `BLR-${year}-`
    );
    const paymentDate =
      body.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.paymentDate))
        ? String(body.paymentDate)
        : todayIso();
    const rawMethod = String(body.paymentMethod || "bank");
    const method = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(rawMethod)
      ? rawMethod
      : "bank";

    const [result]: any = await connection.query(
      `INSERT INTO bank_loan_repayments (
        receipt_no, loan_id, bank_id, payment_date,
        principal_paid, interest_paid, total_paid,
        payment_method, reference_no, notes, recorded_by, recorded_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        receiptNo,
        loanId,
        Number(loan.bank_id),
        paymentDate,
        finalPrincipal.toFixed(2),
        interestPaid.toFixed(2),
        totalPaid.toFixed(2),
        method,
        body.referenceNo ? String(body.referenceNo).trim() : null,
        body.notes ? String(body.notes).trim() : null,
        req.user?.id || null,
        req.user?.name || "Admin",
      ]
    );

    const totals = await recalculateLoanTotals(connection, loanId);
    await connection.commit();

    const [created]: any = await pool.query(
      `SELECT r.*, bl.loan_no, b.bank_name, b.bank_code
       FROM bank_loan_repayments r
       INNER JOIN bank_loans bl ON bl.id = r.loan_id
       INNER JOIN banks b ON b.id = r.bank_id
       WHERE r.id = ? LIMIT 1`,
      [result.insertId]
    );

    res.status(201).json({
      success: true,
      message:
        totals.status === "settled"
          ? `Loan #${loan.loan_no} fully settled! (৳${totalPaid.toLocaleString("en-BD")} paid)`
          : `Repayment of ৳${totalPaid.toLocaleString("en-BD")} recorded.`,
      data: normalizeRepayment(created[0]),
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("recordLoanRepayment Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to record repayment",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const updateLoanRepayment = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureBankTables();
  const connection = await pool.getConnection();
  try {
    const repaymentId = Number(req.params.repaymentId);
    if (!Number.isFinite(repaymentId)) {
      res.status(400).json({ success: false, message: "Invalid repayment ID" });
      return;
    }

    const body = req.body || {};
    const principalPaid = round2(Math.max(0, Number(body.principalPaid) || 0));
    const interestPaid = round2(Math.max(0, Number(body.interestPaid) || 0));
    const totalPaid =
      principalPaid + interestPaid > 0
        ? round2(principalPaid + interestPaid)
        : round2(Math.max(0, Number(body.amount) || 0));

    if (totalPaid <= 0) {
      res.status(400).json({
        success: false,
        message: "Repayment amount must be greater than 0.",
      });
      return;
    }

    const finalPrincipal =
      principalPaid + interestPaid > 0 ? principalPaid : totalPaid;

    await connection.beginTransaction();

    const [rows]: any = await connection.query(
      "SELECT * FROM bank_loan_repayments WHERE id = ? FOR UPDATE",
      [repaymentId]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Repayment record not found." });
      return;
    }
    const existing = rows[0];
    const loanId = Number(existing.loan_id);

    const paymentDate =
      body.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.paymentDate))
        ? String(body.paymentDate)
        : String(existing.payment_date).slice(0, 10);
    const rawMethod = String(body.paymentMethod || existing.payment_method || "bank");
    const method = (ALLOWED_PAYMENT_METHODS as readonly string[]).includes(rawMethod)
      ? rawMethod
      : "bank";

    await connection.query(
      `UPDATE bank_loan_repayments
       SET payment_date = ?, principal_paid = ?, interest_paid = ?, total_paid = ?,
           payment_method = ?, reference_no = ?, notes = ?
       WHERE id = ?`,
      [
        paymentDate,
        finalPrincipal.toFixed(2),
        interestPaid.toFixed(2),
        totalPaid.toFixed(2),
        method,
        body.referenceNo !== undefined ? (String(body.referenceNo || "").trim() || null) : existing.reference_no,
        body.notes !== undefined ? (String(body.notes || "").trim() || null) : existing.notes,
        repaymentId,
      ]
    );

    const totals = await recalculateLoanTotals(connection, loanId);
    await connection.commit();

    const [updated]: any = await pool.query(
      `SELECT r.*, bl.loan_no, b.bank_name, b.bank_code
       FROM bank_loan_repayments r
       INNER JOIN bank_loans bl ON bl.id = r.loan_id
       INNER JOIN banks b ON b.id = r.bank_id
       WHERE r.id = ? LIMIT 1`,
      [repaymentId]
    );

    res.json({
      success: true,
      message: `Repayment #${existing.receipt_no} updated and loan balance recalculated.`,
      data: normalizeRepayment(updated[0]),
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    console.error("updateLoanRepayment Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update repayment",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const deleteLoanRepayment = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  await ensureBankTables();
  const connection = await pool.getConnection();
  try {
    const repaymentId = Number(req.params.repaymentId);
    if (!Number.isFinite(repaymentId)) {
      res.status(400).json({ success: false, message: "Invalid repayment ID" });
      return;
    }

    await connection.beginTransaction();
    const [rows]: any = await connection.query(
      "SELECT loan_id FROM bank_loan_repayments WHERE id = ? LIMIT 1",
      [repaymentId]
    );
    if (!rows || rows.length === 0) {
      await connection.rollback();
      res.status(404).json({ success: false, message: "Repayment record not found" });
      return;
    }
    const loanId = Number(rows[0].loan_id);

    await connection.query("DELETE FROM bank_loan_repayments WHERE id = ?", [repaymentId]);
    const totals = await recalculateLoanTotals(connection, loanId);
    await connection.commit();

    res.json({
      success: true,
      message: "Repayment deleted and loan balance recalculated.",
      totals,
    });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({
      success: false,
      message: "Failed to delete repayment",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};
