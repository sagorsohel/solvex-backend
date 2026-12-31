import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";
import { ensureSalesTables } from "./sale.controller.js";
import { ensurePurchaseTables } from "./purchase.controller.js";
import { ensurePurchaseReturnTables } from "./purchase-return.controller.js";
import { ensureExpensesTable } from "./expense.controller.js";
import { ensureServiceProviderTables } from "./service-provider.controller.js";
import { ensureShareholderTables } from "./shareholder.controller.js";
import { ensureBankTables } from "./bank.controller.js";
import { ensureBranchTables } from "./branch.controller.js";
import { ensureInventoryTable } from "./inventory.controller.js";
import { ensureBalanceTable } from "./balance.controller.js";
import { ensureAssetsTable } from "./asset.controller.js";

const round2 = (n: number) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

const parseJsonArray = (val: any): any[] => {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

const isIsoDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

const buildDateWhere = (col: string, startDate: string, endDate: string) => {
  const where: string[] = [];
  const params: any[] = [];
  if (startDate) {
    where.push(`${col} >= ?`);
    params.push(startDate);
  }
  if (endDate) {
    where.push(`${col} <= ?`);
    params.push(endDate);
  }
  return {
    sql: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "",
    andSql: where.length > 0 ? `AND ${where.join(" AND ")}` : "",
    params,
  };
};

export const getFullFinancialReport = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    // Safely ensure every accounting table exists (idempotent, never drops/modifies data)
    await Promise.all([
      ensureSalesTables(),
      ensurePurchaseTables(),
      ensurePurchaseReturnTables(),
      ensureExpensesTable(),
      ensureServiceProviderTables(),
      ensureShareholderTables(),
      ensureBankTables(),
      ensureBranchTables(),
      ensureInventoryTable(),
      ensureBalanceTable(),
      ensureAssetsTable(),
    ]);

    const rawStart = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const rawEnd = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";
    const startDate = isIsoDate(rawStart) ? rawStart : "";
    const endDate = isIsoDate(rawEnd) ? rawEnd : "";

    // =====================================================
    // 1. SALES & COGS (Period) + CUSTOMER RECEIVABLES (Live)
    // =====================================================
    const saleDw = buildDateWhere("sale_date", startDate, endDate);
    const [salesPeriodRows]: any = await pool.query(
      `SELECT
        COUNT(*) AS invoiceCount,
        COALESCE(SUM(gross_total), 0) AS grossSales,
        COALESCE(SUM(line_discount_total + sale_discount_amount), 0) AS totalDiscount,
        COALESCE(SUM(net_total), 0) AS netSales,
        COALESCE(SUM(paid_amount), 0) AS paidCollected,
        COALESCE(SUM(due_amount), 0) AS periodDue,
        COALESCE(SUM(total_cost), 0) AS totalCost,
        COALESCE(SUM(total_profit), 0) AS grossProfit
      FROM sales ${saleDw.sql}`,
      saleDw.params
    );

    const [salesUnitsRows]: any = await pool.query(
      `SELECT COALESCE(SUM(si.quantity), 0) AS unitsSold
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       ${buildDateWhere("s.sale_date", startDate, endDate).sql}`,
      saleDw.params
    );

    const [customerLiveRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalCustomers,
        COALESCE(SUM(due_amount), 0) AS totalCustomerDue,
        SUM(CASE WHEN due_amount > 0 THEN 1 ELSE 0 END) AS openInvoices
      FROM sales
      WHERE due_amount > 0
    `);
    const [customerCountRows]: any = await pool.query(`SELECT COUNT(*) AS cnt FROM customers`);
    const [customersWithDue]: any = await pool.query(`
      SELECT
        COALESCE(c.id, 0) AS customerId,
        COALESCE(c.customer_code, s.customer_code, '') AS customerCode,
        COALESCE(c.name, s.customer_name) AS name,
        COALESCE(c.phone, s.customer_phone, '') AS phone,
        COUNT(*) AS openInvoices,
        COALESCE(SUM(s.net_total), 0) AS totalBilled,
        COALESCE(SUM(s.paid_amount), 0) AS totalPaid,
        COALESCE(SUM(s.due_amount), 0) AS dueAmount
      FROM sales s
      LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.due_amount > 0
      GROUP BY COALESCE(c.id, 0), COALESCE(c.customer_code, s.customer_code, ''), COALESCE(c.name, s.customer_name), COALESCE(c.phone, s.customer_phone, '')
      ORDER BY dueAmount DESC
      LIMIT 50
    `);

    const sp = salesPeriodRows?.[0] || {};
    const salesRevenue = round2(Number(sp.netSales) || 0);
    const totalCostOfGoods = round2(Number(sp.totalCost) || 0);
    const grossProductProfit = round2(Number(sp.grossProfit) || 0);

    // =====================================================
    // 2. PURCHASES (Period) + SUPPLIER PAYABLES (Live)
    // =====================================================
    const poDw = buildDateWhere("purchase_date", startDate, endDate);
    const [purchasePeriodRows]: any = await pool.query(
      `SELECT
        COUNT(*) AS poCount,
        COALESCE(SUM(items_gross_total), 0) AS itemsGross,
        COALESCE(SUM(line_discount_total + purchase_discount_amount), 0) AS totalDiscount,
        COALESCE(SUM(net_total), 0) AS productPurchaseTotal,
        COALESCE(SUM(paid_amount), 0) AS paidAmount,
        COALESCE(SUM(due_amount), 0) AS periodDue,
        COALESCE(SUM(extra_cost_total), 0) AS totalPoExtraCosts
      FROM purchases ${poDw.sql}`,
      poDw.params
    );

    // Inspect unlinked PO extra costs (not assigned to a Service Provider) to avoid double counting
    const [poExtraJsonRows]: any = await pool.query(
      `SELECT extra_costs FROM purchases ${poDw.sql ? `${poDw.sql} AND` : "WHERE"} extra_cost_total > 0`,
      poDw.params
    );
    let unlinkedPoExtraCosts = 0;
    const unlinkedExtraBreakdownMap = new Map<string, number>();
    for (const row of poExtraJsonRows || []) {
      const list = parseJsonArray(row.extra_costs);
      for (const ec of list) {
        const amt = Number(ec?.amount) || 0;
        const hasSp = Boolean(ec?.serviceProviderId && Number(ec.serviceProviderId) > 0);
        if (amt > 0 && !hasSp) {
          unlinkedPoExtraCosts = round2(unlinkedPoExtraCosts + amt);
          const label = String(ec?.key || "Other Extra Cost").trim() || "Other Extra Cost";
          unlinkedExtraBreakdownMap.set(
            label,
            round2((unlinkedExtraBreakdownMap.get(label) || 0) + amt)
          );
        }
      }
    }

    const [supplierCountRows]: any = await pool.query(`SELECT COUNT(*) AS cnt FROM suppliers`);
    const [supplierLiveRows]: any = await pool.query(`
      SELECT
        COALESCE(SUM(due_amount), 0) AS totalSupplierDue,
        SUM(CASE WHEN due_amount > 0 THEN 1 ELSE 0 END) AS openOrders
      FROM purchases
      WHERE due_amount > 0
    `);
    const [suppliersWithDue]: any = await pool.query(`
      SELECT
        COALESCE(sup.id, 0) AS supplierId,
        COALESCE(sup.supplier_code, p.supplier_code, '') AS supplierCode,
        COALESCE(sup.name, p.supplier_name) AS name,
        COALESCE(sup.phone, p.supplier_phone, '') AS phone,
        COUNT(*) AS openOrders,
        COALESCE(SUM(p.net_total), 0) AS totalBilled,
        COALESCE(SUM(p.paid_amount), 0) AS totalPaid,
        COALESCE(SUM(p.due_amount), 0) AS dueAmount
      FROM purchases p
      LEFT JOIN suppliers sup ON sup.id = p.supplier_id
      WHERE p.due_amount > 0
      GROUP BY COALESCE(sup.id, 0), COALESCE(sup.supplier_code, p.supplier_code, ''), COALESCE(sup.name, p.supplier_name), COALESCE(sup.phone, p.supplier_phone, '')
      ORDER BY dueAmount DESC
      LIMIT 50
    `);

    // Purchase Returns (Period + Live refund receivable)
    const prDw = buildDateWhere("return_date", startDate, endDate);
    const [prPeriodRows]: any = await pool.query(
      `SELECT
        COUNT(*) AS returnCount,
        COALESCE(SUM(total_return_amount), 0) AS totalReturnAmount,
        COALESCE(SUM(due_reduced), 0) AS totalDueReduced,
        COALESCE(SUM(refund_amount), 0) AS totalRefundExpected,
        COALESCE(SUM(refund_collected), 0) AS totalRefundCollected
      FROM purchase_returns ${prDw.sql}`,
      prDw.params
    );
    const [prRefundDueRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS openReturns,
        COALESCE(SUM(refund_due), 0) AS totalRefundDue
      FROM purchase_returns
      WHERE refund_due > 0
    `);
    const [refundReceivablesList]: any = await pool.query(`
      SELECT
        id, return_no AS returnNo, invoice_no AS invoiceNo,
        supplier_name AS supplierName, supplier_phone AS supplierPhone,
        return_date AS returnDate, refund_amount AS refundAmount,
        refund_collected AS refundCollected, refund_due AS refundDue
      FROM purchase_returns
      WHERE refund_due > 0
      ORDER BY refund_due DESC
      LIMIT 30
    `);

    // =====================================================
    // 3. OPERATING EXPENSES (Period BDT + Live Unpaid)
    // =====================================================
    const expDw = buildDateWhere("expense_date", startDate, endDate);
    const [expTotalsRows]: any = await pool.query(
      `SELECT
        COUNT(*) AS expenseCount,
        COALESCE(SUM(CASE WHEN status <> 'rejected' AND (currency IS NULL OR currency = '' OR currency = 'BDT') THEN amount ELSE 0 END), 0) AS totalExpensesBdt,
        COALESCE(SUM(CASE WHEN status = 'paid' AND (currency IS NULL OR currency = '' OR currency = 'BDT') THEN amount ELSE 0 END), 0) AS paidExpensesBdt,
        COALESCE(SUM(CASE WHEN status IN ('pending', 'approved') AND (currency IS NULL OR currency = '' OR currency = 'BDT') THEN amount ELSE 0 END), 0) AS unpaidExpensesBdt
      FROM expenses ${expDw.sql}`,
      expDw.params
    );
    const [expByCategory]: any = await pool.query(
      `SELECT
        category,
        COUNT(*) AS count,
        COALESCE(SUM(amount), 0) AS total,
        COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0) AS paid,
        COALESCE(SUM(CASE WHEN status IN ('pending', 'approved') THEN amount ELSE 0 END), 0) AS unpaid
      FROM expenses
      WHERE status <> 'rejected' AND (currency IS NULL OR currency = '' OR currency = 'BDT') ${expDw.andSql}
      GROUP BY category
      ORDER BY total DESC`,
      expDw.params
    );
    const [expLiveUnpaidRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS count,
        COALESCE(SUM(amount), 0) AS totalUnpaid
      FROM expenses
      WHERE status IN ('pending', 'approved') AND (currency IS NULL OR currency = '' OR currency = 'BDT')
    `);
    const [expOtherCurrency]: any = await pool.query(
      `SELECT currency, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
       FROM expenses
       WHERE status <> 'rejected' AND currency IS NOT NULL AND currency <> '' AND currency <> 'BDT' ${expDw.andSql}
       GROUP BY currency`,
      expDw.params
    );

    // =====================================================
    // 4. SERVICE PROVIDERS (Period Bills/Payments + Live Due)
    // =====================================================
    const splDw = buildDateWhere("service_date", startDate, endDate);
    const [spBillsPeriod]: any = await pool.query(
      `SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS totalBilled
       FROM service_provider_logs ${splDw.sql}`,
      splDw.params
    );
    const [spBillsByLabel]: any = await pool.query(
      `SELECT service_label AS label, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
       FROM service_provider_logs ${splDw.sql}
       GROUP BY service_label
       ORDER BY total DESC`,
      splDw.params
    );
    const sppDw = buildDateWhere("payment_date", startDate, endDate);
    const [spPaidPeriod]: any = await pool.query(
      `SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS totalPaid
       FROM service_provider_payments ${sppDw.sql}`,
      sppDw.params
    );
    const [spLiveRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalProviders,
        COALESCE(SUM(total_billed), 0) AS totalBilled,
        COALESCE(SUM(total_paid), 0) AS totalPaid,
        COALESCE(SUM(total_due), 0) AS totalDue,
        SUM(CASE WHEN total_due > 0 THEN 1 ELSE 0 END) AS dueProvidersCount
      FROM service_providers
    `);
    const [spDueList]: any = await pool.query(`
      SELECT
        id, provider_code AS providerCode, name, phone, service_type AS serviceType,
        total_billed AS totalBilled, total_paid AS totalPaid, total_due AS totalDue
      FROM service_providers
      WHERE total_due > 0
      ORDER BY total_due DESC
      LIMIT 50
    `);

    const serviceProviderBills = round2(Number(spBillsPeriod?.[0]?.totalBilled) || 0);
    const totalServiceAndExtraCost = round2(serviceProviderBills + unlinkedPoExtraCosts);

    // =====================================================
    // 5. BANKS & LOANS (Live Balances + Period Interest/Repayments)
    // =====================================================
    const [bankSummaryRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalBanks,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS activeBanks,
        COALESCE(SUM(CASE WHEN status = 'active' THEN current_balance ELSE 0 END), 0) AS totalBankBalance
      FROM banks
    `);
    const [bankList]: any = await pool.query(`
      SELECT id, bank_code AS bankCode, bank_name AS bankName, branch_name AS branchName,
             account_number AS accountNumber, current_balance AS currentBalance, status
      FROM banks
      ORDER BY current_balance DESC, id ASC
    `);
    const [loanLiveRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalLoans,
        SUM(CASE WHEN status IN ('active', 'partial') THEN 1 ELSE 0 END) AS activeLoansCount,
        COALESCE(SUM(principal_amount), 0) AS totalPrincipalTaken,
        COALESCE(SUM(interest_amount), 0) AS totalInterestCharged,
        COALESCE(SUM(total_payable), 0) AS totalPayable,
        COALESCE(SUM(paid_amount), 0) AS totalRepaid,
        COALESCE(SUM(due_amount), 0) AS totalLoanDue
      FROM bank_loans
    `);
    const blrDw = buildDateWhere("payment_date", startDate, endDate);
    const [loanRepPeriodRows]: any = await pool.query(
      `SELECT
        COUNT(*) AS repaymentCount,
        COALESCE(SUM(principal_paid), 0) AS principalPaid,
        COALESCE(SUM(interest_paid), 0) AS interestPaid,
        COALESCE(SUM(total_paid), 0) AS totalPaid
      FROM bank_loan_repayments ${blrDw.sql}`,
      blrDw.params
    );
    const [activeLoansList]: any = await pool.query(`
      SELECT
        bl.id, bl.loan_no AS loanNo, bl.loan_type AS loanType,
        b.bank_name AS bankName, bl.principal_amount AS principalAmount,
        bl.interest_amount AS interestAmount, bl.total_payable AS totalPayable,
        bl.paid_amount AS paidAmount, bl.due_amount AS dueAmount,
        bl.start_date AS startDate, bl.due_date AS dueDate, bl.status
      FROM bank_loans bl
      INNER JOIN banks b ON b.id = bl.bank_id
      WHERE bl.due_amount > 0
      ORDER BY bl.due_amount DESC
      LIMIT 50
    `);

    const loanInterestPaid = round2(Number(loanRepPeriodRows?.[0]?.interestPaid) || 0);

    // =====================================================
    // 6. MAIN FUND BALANCE (Live + Period Flows)
    // =====================================================
    const [fundLiveRows]: any = await pool.query(`
      SELECT
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END), 0) AS totalAdded,
        COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END), 0) AS totalWithdrawn,
        COALESCE(SUM(CASE WHEN direction = 'credit' AND source_type = 'shareholder_investment' THEN amount ELSE 0 END), 0) AS shareholderCredited,
        COALESCE(SUM(CASE WHEN direction = 'credit' AND source_type <> 'shareholder_investment' THEN amount ELSE 0 END), 0) AS manualAdded,
        COUNT(*) AS transactionsCount
      FROM main_balance_transactions
    `);
    const mbDw = buildDateWhere("tx_date", startDate, endDate);
    const [fundPeriodRows]: any = await pool.query(
      `SELECT
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END), 0) AS periodAdded,
        COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END), 0) AS periodWithdrawn
      FROM main_balance_transactions ${mbDw.sql}`,
      mbDw.params
    );
    const currentFundBalance = round2(
      (Number(fundLiveRows?.[0]?.totalAdded) || 0) -
        (Number(fundLiveRows?.[0]?.totalWithdrawn) || 0)
    );

    // =====================================================
    // 7. SHAREHOLDERS (Live Capital + Period Profit Split)
    // =====================================================
    const [shRows]: any = await pool.query(`
      SELECT
        id, shareholder_code AS shareholderCode, name, phone,
        share_percent AS sharePercent,
        committed_amount AS committedAmount,
        paid_amount AS paidAmount,
        due_amount AS dueAmount,
        payment_status AS paymentStatus,
        status
      FROM shareholders
      ORDER BY share_percent DESC, id ASC
    `);
    const [shPeriodPayRows]: any = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS periodPaid, COUNT(*) AS count
       FROM shareholder_payments ${buildDateWhere("payment_date", startDate, endDate).sql}`,
      saleDw.params
    );

    // =====================================================
    // 8. INVENTORY STOCK VALUATION (Main + All Branches — Live)
    // =====================================================
    const [invRows]: any = await pool.query(`
      SELECT
        COUNT(*) AS totalProducts,
        COALESCE(SUM(stock), 0) AS totalUnits,
        SUM(CASE WHEN stock > 0 THEN 1 ELSE 0 END) AS inStockItems,
        SUM(CASE WHEN stock > 0 AND stock <= COALESCE(low_stock_threshold, 5) THEN 1 ELSE 0 END) AS lowStockItems,
        SUM(CASE WHEN stock <= 0 THEN 1 ELSE 0 END) AS outOfStockItems,
        COALESCE(SUM(GREATEST(stock, 0) * purchase_price), 0) AS costValue,
        COALESCE(SUM(GREATEST(stock, 0) * selling_price), 0) AS sellingValue
      FROM inventory_items
    `);
    // Use exact FIFO remaining batch cost valuation when available
    let fifoBatchCostTotal = 0;
    let fifoBatchUnits = 0;
    try {
      const [batchValRows]: any = await pool.query(`
        SELECT COALESCE(SUM(remaining_qty * unit_cost), 0) AS batchCostValue,
               COALESCE(SUM(remaining_qty), 0) AS batchUnits
        FROM inventory_batches
        WHERE status = 'active' AND remaining_qty > 0 AND branch_id IS NULL
      `);
      fifoBatchCostTotal = round2(Number(batchValRows?.[0]?.batchCostValue) || 0);
      fifoBatchUnits = Number(batchValRows?.[0]?.batchUnits) || 0;
    } catch {}
    const [branchCountRows]: any = await pool.query(`SELECT COUNT(*) AS cnt FROM branches`);
    const [branchStockRows]: any = await pool.query(`
      SELECT
        b.id AS branchId,
        b.branch_code AS branchCode,
        b.name AS branchName,
        b.status,
        COUNT(bi.id) AS totalItems,
        COALESCE(SUM(GREATEST(bi.stock, 0)), 0) AS totalUnits,
        COALESCE(SUM(GREATEST(bi.stock, 0) * bi.purchase_price), 0) AS costValue,
        COALESCE(SUM(GREATEST(bi.stock, 0) * bi.selling_price), 0) AS sellingValue
      FROM branches b
      LEFT JOIN branch_inventory bi ON bi.branch_id = b.id
      GROUP BY b.id, b.branch_code, b.name, b.status
      ORDER BY costValue DESC, b.id ASC
    `);

    const mainInv = invRows?.[0] || {};
    const mainCostValue =
      fifoBatchUnits > 0
        ? fifoBatchCostTotal
        : round2(Number(mainInv.costValue) || 0);
    const mainSellValue = round2(Number(mainInv.sellingValue) || 0);
    const mainUnits = Number(mainInv.totalUnits) || 0;

    let branchTotalUnits = 0;
    let branchCostValue = 0;
    let branchSellValue = 0;
    const branchesBreakdown = (branchStockRows || []).map((b: any) => {
      const units = Number(b.totalUnits) || 0;
      const cv = round2(Number(b.costValue) || 0);
      const sv = round2(Number(b.sellingValue) || 0);
      branchTotalUnits += units;
      branchCostValue = round2(branchCostValue + cv);
      branchSellValue = round2(branchSellValue + sv);
      return {
        branchId: Number(b.branchId),
        branchCode: b.branchCode,
        branchName: b.branchName,
        status: b.status,
        totalItems: Number(b.totalItems) || 0,
        totalUnits: units,
        costValue: cv,
        sellingValue: sv,
        expectedProfit: round2(sv - cv),
      };
    });

    const combinedStockUnits = mainUnits + branchTotalUnits;
    const combinedStockCost = round2(mainCostValue + branchCostValue);
    const combinedStockSell = round2(mainSellValue + branchSellValue);
    const combinedExpectedProfit = round2(combinedStockSell - combinedStockCost);

    // =====================================================
    // 9. COMPLETE PROFIT & LOSS + NET WORTH CALCULATIONS
    // =====================================================
    // Prevent double-counting any PO extra cost already absorbed into sold FIFO COGS
    let allocatedExtraInSoldCogs = 0;
    try {
      const sibDw = buildDateWhere("s.sale_date", startDate, endDate);
      const [allocRows]: any = await pool.query(
        `SELECT COALESCE(SUM(sib.extra_cost_per_unit * sib.quantity), 0) AS allocated
         FROM sale_item_batches sib
         INNER JOIN sales s ON s.id = sib.sale_id
         ${sibDw.sql}`,
        sibDw.params
      );
      allocatedExtraInSoldCogs = round2(Number(allocRows?.[0]?.allocated) || 0);
    } catch {}

    const totalOperatingExpenses = round2(Number(expTotalsRows?.[0]?.totalExpensesBdt) || 0);
    const effectiveServiceAndExtraCost = round2(
      Math.max(0, totalServiceAndExtraCost - allocatedExtraInSoldCogs)
    );
    const totalDeductions = round2(
      totalOperatingExpenses + effectiveServiceAndExtraCost + loanInterestPaid
    );
    const netProfit = round2(grossProductProfit - totalDeductions);
    const grossMarginPct = salesRevenue > 0 ? round2((grossProductProfit / salesRevenue) * 100) : 0;
    const netMarginPct = salesRevenue > 0 ? round2((netProfit / salesRevenue) * 100) : 0;

    // Live Assets, Supplier/Customer Advances, and Customer Opening Due
    let customerOpeningDue = 0;
    try {
      const [odRows]: any = await pool.query(`
        SELECT COALESCE(SUM(GREATEST(opening_due - opening_due_paid, 0)), 0) AS totalOpeningDue
        FROM customers
      `);
      customerOpeningDue = round2(Number(odRows?.[0]?.totalOpeningDue) || 0);
    } catch {}

    let supplierAdvanceBalance = 0;
    let supplierAdvanceDeposited = 0;
    let supplierAdvanceUsed = 0;
    try {
      const [saRows]: any = await pool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN entry_type = 'deposit' THEN amount ELSE 0 END), 0) AS deposited,
          COALESCE(SUM(CASE WHEN entry_type = 'applied' THEN amount ELSE 0 END), 0) AS used
        FROM supplier_advances
      `);
      supplierAdvanceDeposited = round2(Number(saRows?.[0]?.deposited) || 0);
      supplierAdvanceUsed = round2(Number(saRows?.[0]?.used) || 0);
      supplierAdvanceBalance = round2(Math.max(0, supplierAdvanceDeposited - supplierAdvanceUsed));
    } catch {}

    let customerAdvanceBalance = 0;
    let customerAdvanceDeposited = 0;
    let customerAdvanceUsed = 0;
    try {
      const [caRows]: any = await pool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN entry_type = 'deposit' THEN amount ELSE 0 END), 0) AS deposited,
          COALESCE(SUM(CASE WHEN entry_type = 'applied' THEN amount ELSE 0 END), 0) AS used
        FROM customer_advances
      `);
      customerAdvanceDeposited = round2(Number(caRows?.[0]?.deposited) || 0);
      customerAdvanceUsed = round2(Number(caRows?.[0]?.used) || 0);
      customerAdvanceBalance = round2(Math.max(0, customerAdvanceDeposited - customerAdvanceUsed));
    } catch {}

    let businessAssetsCount = 0;
    let businessAssetsPurchaseValue = 0;
    let businessAssetsCurrentValue = 0;
    try {
      const [astRows]: any = await pool.query(`
        SELECT
          COUNT(*) AS totalCount,
          COALESCE(SUM(CASE WHEN status = 'active' THEN purchase_value ELSE 0 END), 0) AS activePurchaseValue,
          COALESCE(SUM(CASE WHEN status = 'active' THEN current_value ELSE 0 END), 0) AS activeCurrentValue
        FROM business_assets
      `);
      businessAssetsCount = Number(astRows?.[0]?.totalCount) || 0;
      businessAssetsPurchaseValue = round2(Number(astRows?.[0]?.activePurchaseValue) || 0);
      businessAssetsCurrentValue = round2(Number(astRows?.[0]?.activeCurrentValue) || 0);
    } catch {}

    // Live Assets & Liabilities
    const totalBankBalance = round2(Number(bankSummaryRows?.[0]?.totalBankBalance) || 0);
    const totalCustomerSalesDue = round2(Number(customerLiveRows?.[0]?.totalCustomerDue) || 0);
    const totalCustomerDue = round2(totalCustomerSalesDue + customerOpeningDue);
    const totalReturnRefundDue = round2(Number(prRefundDueRows?.[0]?.totalRefundDue) || 0);
    const totalReceivables = round2(totalCustomerDue + totalReturnRefundDue);

    const totalSupplierDue = round2(Number(supplierLiveRows?.[0]?.totalSupplierDue) || 0);
    const totalServiceProviderDue = round2(Number(spLiveRows?.[0]?.totalDue) || 0);
    const totalUnpaidExpenses = round2(Number(expLiveUnpaidRows?.[0]?.totalUnpaid) || 0);
    const totalLoanDue = round2(Number(loanLiveRows?.[0]?.totalLoanDue) || 0);
    const totalLiabilities = round2(
      totalSupplierDue +
        totalServiceProviderDue +
        totalUnpaidExpenses +
        totalLoanDue +
        customerAdvanceBalance
    );

    const totalAssets = round2(
      currentFundBalance +
        totalBankBalance +
        combinedStockCost +
        totalReceivables +
        supplierAdvanceBalance +
        businessAssetsPurchaseValue
    );
    const netBusinessValue = round2(totalAssets - totalLiabilities);

    // User's Requested Total Balance vs Expenses => Profit / Loss Calculation:
    // Total Balance = Fund + Bank Loan Taken + Supplier Advance + Customer Due + Assets + Inventory Stock
    // Profit / Loss = Total Balance - (Operating Expenses + Service/Extra Costs + Loan Interest Paid)
    const fundAddedTotal = round2(Number(fundLiveRows?.[0]?.totalAdded) || 0);
    const totalPrincipalTaken = round2(Number(loanLiveRows?.[0]?.totalPrincipalTaken) || 0);
    const totalPoolBalance = round2(
      currentFundBalance +
        totalPrincipalTaken +
        supplierAdvanceBalance +
        totalCustomerDue +
        businessAssetsPurchaseValue +
        combinedStockCost
    );
    const totalAllExpenses = round2(totalDeductions);
    const poolProfitOrLoss = round2(totalPoolBalance - totalAllExpenses);

    // Shareholders totals & profit share split (if Net Profit > 0)
    let shTotalPercent = 0;
    let shTotalCommitted = 0;
    let shTotalPaid = 0;
    let shTotalDue = 0;
    const shareholdersList = (shRows || []).map((sh: any) => {
      const pct = round2(Number(sh.sharePercent) || 0);
      const committed = round2(Number(sh.committedAmount) || 0);
      const paid = round2(Number(sh.paidAmount) || 0);
      const due = round2(Number(sh.dueAmount) || 0);
      if (sh.status === "active") {
        shTotalPercent = round2(shTotalPercent + pct);
      }
      shTotalCommitted = round2(shTotalCommitted + committed);
      shTotalPaid = round2(shTotalPaid + paid);
      shTotalDue = round2(shTotalDue + due);
      const profitShare = sh.status === "active" ? round2((netProfit * pct) / 100) : 0;
      return {
        id: Number(sh.id),
        shareholderCode: sh.shareholderCode,
        name: sh.name,
        phone: sh.phone,
        sharePercent: pct,
        committedAmount: committed,
        paidAmount: paid,
        dueAmount: due,
        paymentStatus: sh.paymentStatus,
        status: sh.status,
        profitShare,
      };
    });

    const totalShareholderProfitShare = round2(
      shareholdersList.reduce((acc: number, s: any) => acc + (s.status === "active" ? s.profitShare : 0), 0)
    );

    res.json({
      success: true,
      data: {
        period: {
          startDate: startDate || null,
          endDate: endDate || null,
          generatedAt: new Date().toISOString(),
        },
        profitAndLoss: {
          salesRevenue,
          grossSales: round2(Number(sp.grossSales) || 0),
          salesDiscount: round2(Number(sp.totalDiscount) || 0),
          salesCollected: round2(Number(sp.paidCollected) || 0),
          salesPeriodDue: round2(Number(sp.periodDue) || 0),
          invoiceCount: Number(sp.invoiceCount) || 0,
          unitsSold: Number(salesUnitsRows?.[0]?.unitsSold) || 0,
          costOfGoodsSold: totalCostOfGoods,
          grossProductProfit,
          grossMarginPct,
          operatingExpenses: totalOperatingExpenses,
          paidExpenses: round2(Number(expTotalsRows?.[0]?.paidExpensesBdt) || 0),
          unpaidExpensesPeriod: round2(Number(expTotalsRows?.[0]?.unpaidExpensesBdt) || 0),
          expenseCount: Number(expTotalsRows?.[0]?.expenseCount) || 0,
          serviceProviderBills,
          unlinkedPoExtraCosts,
          totalServiceAndExtraCost,
          serviceProviderPaidPeriod: round2(Number(spPaidPeriod?.[0]?.totalPaid) || 0),
          loanInterestPaid,
          loanPrincipalPaid: round2(Number(loanRepPeriodRows?.[0]?.principalPaid) || 0),
          loanTotalRepaidPeriod: round2(Number(loanRepPeriodRows?.[0]?.totalPaid) || 0),
          totalDeductions,
          netProfit,
          netMarginPct,
          otherCurrencyExpenses: (expOtherCurrency || []).map((c: any) => ({
            currency: c.currency,
            count: Number(c.count) || 0,
            total: round2(Number(c.total) || 0),
          })),
        },
        fund: {
          currentBalance: currentFundBalance,
          totalAdded: round2(Number(fundLiveRows?.[0]?.totalAdded) || 0),
          totalWithdrawn: round2(Number(fundLiveRows?.[0]?.totalWithdrawn) || 0),
          shareholderCredited: round2(Number(fundLiveRows?.[0]?.shareholderCredited) || 0),
          manualAdded: round2(Number(fundLiveRows?.[0]?.manualAdded) || 0),
          transactionsCount: Number(fundLiveRows?.[0]?.transactionsCount) || 0,
          periodAdded: round2(Number(fundPeriodRows?.[0]?.periodAdded) || 0),
          periodWithdrawn: round2(Number(fundPeriodRows?.[0]?.periodWithdrawn) || 0),
        },
        stock: {
          main: {
            totalProducts: Number(mainInv.totalProducts) || 0,
            totalUnits: mainUnits,
            inStockItems: Number(mainInv.inStockItems) || 0,
            lowStockItems: Number(mainInv.lowStockItems) || 0,
            outOfStockItems: Number(mainInv.outOfStockItems) || 0,
            costValue: mainCostValue,
            sellingValue: mainSellValue,
            expectedProfit: round2(mainSellValue - mainCostValue),
          },
          branches: {
            totalBranches: Number(branchCountRows?.[0]?.cnt) || 0,
            totalUnits: branchTotalUnits,
            costValue: branchCostValue,
            sellingValue: branchSellValue,
            expectedProfit: round2(branchSellValue - branchCostValue),
            list: branchesBreakdown,
          },
          combined: {
            totalUnits: combinedStockUnits,
            costValue: combinedStockCost,
            sellingValue: combinedStockSell,
            expectedProfit: combinedExpectedProfit,
          },
        },
        purchases: {
          poCount: Number(purchasePeriodRows?.[0]?.poCount) || 0,
          itemsGross: round2(Number(purchasePeriodRows?.[0]?.itemsGross) || 0),
          totalDiscount: round2(Number(purchasePeriodRows?.[0]?.totalDiscount) || 0),
          productPurchaseTotal: round2(Number(purchasePeriodRows?.[0]?.productPurchaseTotal) || 0),
          paidAmount: round2(Number(purchasePeriodRows?.[0]?.paidAmount) || 0),
          periodDue: round2(Number(purchasePeriodRows?.[0]?.periodDue) || 0),
          totalPoExtraCosts: round2(Number(purchasePeriodRows?.[0]?.totalPoExtraCosts) || 0),
          returnCount: Number(prPeriodRows?.[0]?.returnCount) || 0,
          totalReturnAmount: round2(Number(prPeriodRows?.[0]?.totalReturnAmount) || 0),
          totalDueReduced: round2(Number(prPeriodRows?.[0]?.totalDueReduced) || 0),
          totalRefundExpected: round2(Number(prPeriodRows?.[0]?.totalRefundExpected) || 0),
          totalRefundCollected: round2(Number(prPeriodRows?.[0]?.totalRefundCollected) || 0),
        },
        receivables: {
          totalReceivables,
          customerDue: totalCustomerDue,
          customerSalesDue: totalCustomerSalesDue,
          customerOpeningDue,
          customerOpenInvoices: Number(customerLiveRows?.[0]?.openInvoices) || 0,
          totalCustomers: Number(customerCountRows?.[0]?.cnt) || 0,
          returnRefundDue: totalReturnRefundDue,
          returnOpenCount: Number(prRefundDueRows?.[0]?.openReturns) || 0,
          shareholderCapitalDue: shTotalDue,
          supplierAdvanceBalance,
          supplierAdvanceDeposited,
          supplierAdvanceUsed,
          customersList: (customersWithDue || []).map((c: any) => ({
            customerId: Number(c.customerId),
            customerCode: c.customerCode,
            name: c.name,
            phone: c.phone,
            openInvoices: Number(c.openInvoices) || 0,
            totalBilled: round2(Number(c.totalBilled) || 0),
            totalPaid: round2(Number(c.totalPaid) || 0),
            dueAmount: round2(Number(c.dueAmount) || 0),
          })),
          refundsList: (refundReceivablesList || []).map((r: any) => ({
            id: Number(r.id),
            returnNo: r.returnNo,
            invoiceNo: r.invoiceNo,
            supplierName: r.supplierName,
            supplierPhone: r.supplierPhone,
            returnDate: r.returnDate,
            refundAmount: round2(Number(r.refundAmount) || 0),
            refundCollected: round2(Number(r.refundCollected) || 0),
            refundDue: round2(Number(r.refundDue) || 0),
          })),
        },
        payables: {
          totalLiabilities,
          supplierDue: totalSupplierDue,
          supplierOpenOrders: Number(supplierLiveRows?.[0]?.openOrders) || 0,
          totalSuppliers: Number(supplierCountRows?.[0]?.cnt) || 0,
          serviceProviderDue: totalServiceProviderDue,
          serviceProvidersCount: Number(spLiveRows?.[0]?.totalProviders) || 0,
          serviceProvidersDueCount: Number(spLiveRows?.[0]?.dueProvidersCount) || 0,
          unpaidExpenses: totalUnpaidExpenses,
          unpaidExpensesCount: Number(expLiveUnpaidRows?.[0]?.count) || 0,
          bankLoanDue: totalLoanDue,
          customerAdvanceBalance,
          customerAdvanceDeposited,
          customerAdvanceUsed,
          suppliersList: (suppliersWithDue || []).map((s: any) => ({
            supplierId: Number(s.supplierId),
            supplierCode: s.supplierCode,
            name: s.name,
            phone: s.phone,
            openOrders: Number(s.openOrders) || 0,
            totalBilled: round2(Number(s.totalBilled) || 0),
            totalPaid: round2(Number(s.totalPaid) || 0),
            dueAmount: round2(Number(s.dueAmount) || 0),
          })),
          serviceProvidersList: (spDueList || []).map((p: any) => ({
            id: Number(p.id),
            providerCode: p.providerCode,
            name: p.name,
            phone: p.phone,
            serviceType: p.serviceType,
            totalBilled: round2(Number(p.totalBilled) || 0),
            totalPaid: round2(Number(p.totalPaid) || 0),
            totalDue: round2(Number(p.totalDue) || 0),
          })),
        },
        banksAndLoans: {
          totalBanks: Number(bankSummaryRows?.[0]?.totalBanks) || 0,
          activeBanks: Number(bankSummaryRows?.[0]?.activeBanks) || 0,
          totalBankBalance,
          totalLoans: Number(loanLiveRows?.[0]?.totalLoans) || 0,
          activeLoansCount: Number(loanLiveRows?.[0]?.activeLoansCount) || 0,
          totalPrincipalTaken: round2(Number(loanLiveRows?.[0]?.totalPrincipalTaken) || 0),
          totalInterestCharged: round2(Number(loanLiveRows?.[0]?.totalInterestCharged) || 0),
          totalLoanPayable: round2(Number(loanLiveRows?.[0]?.totalPayable) || 0),
          totalLoanRepaid: round2(Number(loanLiveRows?.[0]?.totalRepaid) || 0),
          totalLoanDue,
          banksList: (bankList || []).map((b: any) => ({
            id: Number(b.id),
            bankCode: b.bankCode,
            bankName: b.bankName,
            branchName: b.branchName,
            accountNumber: b.accountNumber,
            currentBalance: round2(Number(b.currentBalance) || 0),
            status: b.status,
          })),
          activeLoansList: (activeLoansList || []).map((l: any) => ({
            id: Number(l.id),
            loanNo: l.loanNo,
            loanType: l.loanType,
            bankName: l.bankName,
            principalAmount: round2(Number(l.principalAmount) || 0),
            interestAmount: round2(Number(l.interestAmount) || 0),
            totalPayable: round2(Number(l.totalPayable) || 0),
            paidAmount: round2(Number(l.paidAmount) || 0),
            dueAmount: round2(Number(l.dueAmount) || 0),
            startDate: l.startDate,
            dueDate: l.dueDate,
            status: l.status,
          })),
        },
        shareholders: {
          totalShareholders: shareholdersList.length,
          activeSharePercent: shTotalPercent,
          totalCommitted: shTotalCommitted,
          totalPaid: shTotalPaid,
          totalDue: shTotalDue,
          periodPaid: round2(Number(shPeriodPayRows?.[0]?.periodPaid) || 0),
          totalProfitShare: totalShareholderProfitShare,
          list: shareholdersList,
        },
        position: {
          totalAssets,
          totalLiabilities,
          netBusinessValue,
          fundBalance: currentFundBalance,
          bankBalance: totalBankBalance,
          inventoryCostValue: combinedStockCost,
          inventorySellingValue: combinedStockSell,
          receivables: totalReceivables,
          fixedAssetsValue: businessAssetsPurchaseValue,
          fixedAssetsCurrentValue: businessAssetsCurrentValue,
          fixedAssetsCount: businessAssetsCount,
          supplierAdvanceBalance,
          customerAdvanceBalance,
        },
        capitalPool: {
          fundAdded: fundAddedTotal,
          fundCurrentBalance: currentFundBalance,
          bankLoansTaken: totalPrincipalTaken,
          supplierAdvance: supplierAdvanceBalance,
          customerDue: totalCustomerDue,
          customerSalesDue: totalCustomerSalesDue,
          customerOpeningDue,
          assetsValue: businessAssetsPurchaseValue,
          stockValue: combinedStockCost,
          totalBalance: totalPoolBalance,
          operatingExpenses: totalOperatingExpenses,
          serviceAndExtraCost: effectiveServiceAndExtraCost,
          loanInterestPaid,
          totalExpenses: totalAllExpenses,
          profitOrLoss: poolProfitOrLoss,
          customerAdvanceBalance,
        },
        breakdowns: {
          expensesByCategory: (expByCategory || []).map((e: any) => ({
            category: e.category || "General",
            count: Number(e.count) || 0,
            total: round2(Number(e.total) || 0),
            paid: round2(Number(e.paid) || 0),
            unpaid: round2(Number(e.unpaid) || 0),
          })),
          serviceProviderByLabel: (spBillsByLabel || []).map((l: any) => ({
            label: l.label || "Service",
            count: Number(l.count) || 0,
            total: round2(Number(l.total) || 0),
          })),
          unlinkedExtraByLabel: Array.from(unlinkedExtraBreakdownMap.entries())
            .map(([label, total]) => ({ label, total }))
            .sort((a, b) => b.total - a.total),
        },
      },
    });
  } catch (err: any) {
    console.error("getFullFinancialReport Error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to generate full financial report",
      error: err?.message,
    });
  }
};

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const bucketOfDays = (days: number): "d0_30" | "d31_60" | "d61_90" | "d90_plus" => {
  if (days <= 30) return "d0_30";
  if (days <= 60) return "d31_60";
  if (days <= 90) return "d61_90";
  return "d90_plus";
};

const daysBetweenToday = (dateStr?: string | null): number => {
  if (!dateStr) return 0;
  const d = new Date(dateStr.includes("T") ? dateStr : `${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return 0;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.floor((today.getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
  return Math.max(0, diff);
};

/**
 * GET /api/financial-report/analytics?year=2026
 * Returns:
 * - 12-month Sales vs Expenses vs Net Profit trend
 * - Top 10 Selling Products (units, revenue, profit)
 * - Customer & Supplier Due Aging (0-30, 31-60, 61-90, 90+ days)
 */
export const getFinancialAnalytics = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await Promise.all([
      ensureSalesTables(),
      ensurePurchaseTables(),
      ensureExpensesTable(),
      ensureServiceProviderTables(),
      ensureBankTables(),
    ]);

    const rawYear = String(req.query.year || "").trim();
    const year = /^\d{4}$/.test(rawYear) ? rawYear : String(new Date().getFullYear());
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    // Initialize 12 months
    const monthMap = new Map<
      string,
      {
        monthKey: string;
        label: string;
        salesRevenue: number;
        cogs: number;
        grossProfit: number;
        operatingExpenses: number;
        serviceAndExtra: number;
        loanInterest: number;
        netProfit: number;
      }
    >();
    for (let i = 0; i < 12; i++) {
      const mm = String(i + 1).padStart(2, "0");
      const key = `${year}-${mm}`;
      monthMap.set(key, {
        monthKey: key,
        label: SHORT_MONTHS[i],
        salesRevenue: 0,
        cogs: 0,
        grossProfit: 0,
        operatingExpenses: 0,
        serviceAndExtra: 0,
        loanInterest: 0,
        netProfit: 0,
      });
    }

    // 1. Monthly Sales
    const [mSales]: any = await pool.query(
      `SELECT LEFT(sale_date, 7) AS mk,
        COALESCE(SUM(net_total), 0) AS rev,
        COALESCE(SUM(total_cost), 0) AS cogs,
        COALESCE(SUM(total_profit), 0) AS gp
       FROM sales
       WHERE sale_date >= ? AND sale_date <= ?
       GROUP BY LEFT(sale_date, 7)`,
      [yearStart, yearEnd]
    );
    for (const r of mSales || []) {
      const slot = monthMap.get(r.mk);
      if (slot) {
        slot.salesRevenue = round2(Number(r.rev) || 0);
        slot.cogs = round2(Number(r.cogs) || 0);
        slot.grossProfit = round2(Number(r.gp) || 0);
      }
    }

    // 2. Monthly Operating Expenses (BDT, non-rejected)
    const [mExp]: any = await pool.query(
      `SELECT LEFT(expense_date, 7) AS mk, COALESCE(SUM(amount), 0) AS amt
       FROM expenses
       WHERE status <> 'rejected' AND (currency IS NULL OR currency = '' OR currency = 'BDT')
         AND expense_date >= ? AND expense_date <= ?
       GROUP BY LEFT(expense_date, 7)`,
      [yearStart, yearEnd]
    );
    for (const r of mExp || []) {
      const slot = monthMap.get(r.mk);
      if (slot) slot.operatingExpenses = round2(Number(r.amt) || 0);
    }

    // 3. Monthly Service Provider Bills
    const [mSp]: any = await pool.query(
      `SELECT LEFT(service_date, 7) AS mk, COALESCE(SUM(amount), 0) AS amt
       FROM service_provider_logs
       WHERE service_date >= ? AND service_date <= ?
       GROUP BY LEFT(service_date, 7)`,
      [yearStart, yearEnd]
    );
    for (const r of mSp || []) {
      const slot = monthMap.get(r.mk);
      if (slot) slot.serviceAndExtra = round2(slot.serviceAndExtra + (Number(r.amt) || 0));
    }

    // 4. Monthly Unlinked PO Extra Costs (no double count)
    const [mPoExtra]: any = await pool.query(
      `SELECT LEFT(purchase_date, 7) AS mk, extra_costs
       FROM purchases
       WHERE extra_cost_total > 0 AND purchase_date >= ? AND purchase_date <= ?`,
      [yearStart, yearEnd]
    );
    for (const row of mPoExtra || []) {
      const slot = monthMap.get(row.mk);
      if (!slot) continue;
      for (const ec of parseJsonArray(row.extra_costs)) {
        const amt = Number(ec?.amount) || 0;
        const hasSp = Boolean(ec?.serviceProviderId && Number(ec.serviceProviderId) > 0);
        if (amt > 0 && !hasSp) {
          slot.serviceAndExtra = round2(slot.serviceAndExtra + amt);
        }
      }
    }

    // 5. Monthly Loan Interest Paid
    const [mInt]: any = await pool.query(
      `SELECT LEFT(payment_date, 7) AS mk, COALESCE(SUM(interest_paid), 0) AS amt
       FROM bank_loan_repayments
       WHERE payment_date >= ? AND payment_date <= ?
       GROUP BY LEFT(payment_date, 7)`,
      [yearStart, yearEnd]
    );
    for (const r of mInt || []) {
      const slot = monthMap.get(r.mk);
      if (slot) slot.loanInterest = round2(Number(r.amt) || 0);
    }

    const monthlyTrend = Array.from(monthMap.values()).map((m) => ({
      ...m,
      totalCosts: round2(m.operatingExpenses + m.serviceAndExtra + m.loanInterest),
      netProfit: round2(m.grossProfit - m.operatingExpenses - m.serviceAndExtra - m.loanInterest),
    }));

    // Available years dropdown
    const [yearRows]: any = await pool.query(`
      SELECT DISTINCT LEFT(d, 4) AS yr FROM (
        SELECT sale_date AS d FROM sales
        UNION ALL SELECT purchase_date AS d FROM purchases
        UNION ALL SELECT expense_date AS d FROM expenses
      ) t WHERE d IS NOT NULL AND d <> '' ORDER BY yr DESC
    `);
    const yearsSet = new Set<string>([String(new Date().getFullYear()), year]);
    for (const yr of yearRows || []) {
      if (/^\d{4}$/.test(String(yr.yr || ""))) yearsSet.add(String(yr.yr));
    }

    // Top 10 Selling Products (for selected year)
    const [topProdRows]: any = await pool.query(
      `SELECT
        COALESCE(si.product_id, 0) AS productId,
        si.product_title AS productTitle,
        MAX(si.product_sku) AS productSku,
        COALESCE(SUM(si.quantity), 0) AS unitsSold,
        COALESCE(SUM(si.line_total), 0) AS revenue,
        COALESCE(SUM(si.purchase_price * si.quantity), 0) AS cost,
        COALESCE(SUM(si.line_profit), 0) AS profit
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       WHERE s.sale_date >= ? AND s.sale_date <= ?
       GROUP BY COALESCE(si.product_id, 0), si.product_title
       ORDER BY revenue DESC
       LIMIT 10`,
      [yearStart, yearEnd]
    );

    const topProducts = (topProdRows || []).map((p: any) => ({
      productId: Number(p.productId),
      productTitle: p.productTitle,
      productSku: p.productSku || null,
      unitsSold: Number(p.unitsSold) || 0,
      revenue: round2(Number(p.revenue) || 0),
      cost: round2(Number(p.cost) || 0),
      profit: round2(Number(p.profit) || 0),
    }));

    // Due Aging — Customers (Live)
    const [dueSales]: any = await pool.query(
      `SELECT id, invoice_no AS refNo, customer_name AS name, customer_phone AS phone,
              sale_date AS txDate, due_amount AS dueAmount
       FROM sales
       WHERE due_amount > 0
       ORDER BY sale_date ASC`
    );
    const makeEmptyBuckets = () => ({
      d0_30: { label: "0–30 Days", count: 0, amount: 0 },
      d31_60: { label: "31–60 Days", count: 0, amount: 0 },
      d61_90: { label: "61–90 Days", count: 0, amount: 0 },
      d90_plus: { label: "90+ Days", count: 0, amount: 0 },
    });

    const custBuckets = makeEmptyBuckets();
    const custItems: any[] = [];
    for (const s of dueSales || []) {
      const days = daysBetweenToday(s.txDate);
      const b = bucketOfDays(days);
      const amt = round2(Number(s.dueAmount) || 0);
      custBuckets[b].count += 1;
      custBuckets[b].amount = round2(custBuckets[b].amount + amt);
      custItems.push({
        id: Number(s.id),
        refNo: s.refNo,
        name: s.name,
        phone: s.phone || "",
        txDate: s.txDate,
        daysOverdue: days,
        bucket: b,
        bucketLabel: custBuckets[b].label,
        dueAmount: amt,
      });
    }

    // Due Aging — Suppliers (Live)
    const [duePurchases]: any = await pool.query(
      `SELECT id, invoice_no AS refNo, supplier_name AS name, supplier_phone AS phone,
              purchase_date AS txDate, due_amount AS dueAmount
       FROM purchases
       WHERE due_amount > 0
       ORDER BY purchase_date ASC`
    );
    const supBuckets = makeEmptyBuckets();
    const supItems: any[] = [];
    for (const p of duePurchases || []) {
      const days = daysBetweenToday(p.txDate);
      const b = bucketOfDays(days);
      const amt = round2(Number(p.dueAmount) || 0);
      supBuckets[b].count += 1;
      supBuckets[b].amount = round2(supBuckets[b].amount + amt);
      supItems.push({
        id: Number(p.id),
        refNo: p.refNo,
        name: p.name,
        phone: p.phone || "",
        txDate: p.txDate,
        daysOverdue: days,
        bucket: b,
        bucketLabel: supBuckets[b].label,
        dueAmount: amt,
      });
    }

    res.json({
      success: true,
      data: {
        year,
        availableYears: Array.from(yearsSet).sort().reverse(),
        monthlyTrend,
        topProducts,
        dueAging: {
          customers: {
            buckets: custBuckets,
            totalDue: round2(custItems.reduce((s, i) => s + i.dueAmount, 0)),
            items: custItems,
          },
          suppliers: {
            buckets: supBuckets,
            totalDue: round2(supItems.reduce((s, i) => s + i.dueAmount, 0)),
            items: supItems,
          },
        },
      },
    });
  } catch (err: any) {
    console.error("getFinancialAnalytics Error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to load financial analytics",
      error: err?.message,
    });
  }
};
