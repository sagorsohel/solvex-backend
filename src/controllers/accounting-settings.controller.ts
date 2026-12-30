import { Response } from "express";
import { pool, db } from "../db/index.js";
import { activityLogs } from "../db/schema.js";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { ensureInventoryTable } from "./inventory.controller.js";
import { ensureSalesTables } from "./sale.controller.js";
import { ensurePurchaseTables } from "./purchase.controller.js";
import { ensurePurchaseReturnTables } from "./purchase-return.controller.js";
import { ensureExpensesTable } from "./expense.controller.js";
import { ensureServiceProviderTables } from "./service-provider.controller.js";
import { ensureShareholderTables } from "./shareholder.controller.js";
import { ensureBankTables } from "./bank.controller.js";
import { ensureBranchTables } from "./branch.controller.js";
import { ensureBalanceTable } from "./balance.controller.js";
import { ensurePeriodClosingTables } from "./period-closing.controller.js";

const safeCount = async (table: string): Promise<number> => {
  try {
    const [rows]: any = await pool.query(`SELECT COUNT(*) AS cnt FROM \`${table}\``);
    return Number(rows?.[0]?.cnt) || 0;
  } catch {
    return 0;
  }
};

const safeSum = async (table: string, col: string): Promise<number> => {
  try {
    const [rows]: any = await pool.query(`SELECT COALESCE(SUM(\`${col}\`), 0) AS total FROM \`${table}\``);
    return Number(rows?.[0]?.total) || 0;
  } catch {
    return 0;
  }
};

const ensureAllAccountingTables = async () => {
  await Promise.all([
    ensureInventoryTable(),
    ensureSalesTables(),
    ensurePurchaseTables(),
    ensurePurchaseReturnTables(),
    ensureExpensesTable(),
    ensureServiceProviderTables(),
    ensureShareholderTables(),
    ensureBankTables(),
    ensureBranchTables(),
    ensureBalanceTable(),
    ensurePeriodClosingTables(),
  ]);
};

export const getAccountingDataSummary = async (
  _req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureAllAccountingTables();

    const [
      sales,
      saleItems,
      customers,
      purchases,
      purchaseItems,
      purchaseReturns,
      suppliers,
      serviceProviders,
      serviceProviderLogs,
      serviceProviderPayments,
      expenses,
      banks,
      bankLoans,
      bankLoanRepayments,
      shareholders,
      shareholderPayments,
      dividendPayouts,
      closedPeriods,
      mainBalanceTransactions,
      branches,
      branchInventory,
      branchTransfers,
      inventoryItems,
      inventoryStockUnits,
      mainProducts,
      mainUsers,
      mainCategories,
      mainProjects,
      mainBlogs,
    ] = await Promise.all([
      safeCount("sales"),
      safeCount("sale_items"),
      safeCount("customers"),
      safeCount("purchases"),
      safeCount("purchase_items"),
      safeCount("purchase_returns"),
      safeCount("suppliers"),
      safeCount("service_providers"),
      safeCount("service_provider_logs"),
      safeCount("service_provider_payments"),
      safeCount("expenses"),
      safeCount("banks"),
      safeCount("bank_loans"),
      safeCount("bank_loan_repayments"),
      safeCount("shareholders"),
      safeCount("shareholder_payments"),
      safeCount("dividend_payouts"),
      safeCount("closed_periods"),
      safeCount("main_balance_transactions"),
      safeCount("branches"),
      safeCount("branch_inventory"),
      safeCount("branch_transfers"),
      safeCount("inventory_items"),
      safeSum("inventory_items", "stock"),
      safeCount("products"),
      safeCount("users"),
      safeCount("product_categories"),
      safeCount("projects"),
      safeCount("blogs"),
    ]);

    res.json({
      success: true,
      data: {
        accounting: {
          sales,
          saleItems,
          customers,
          purchases,
          purchaseItems,
          purchaseReturns,
          suppliers,
          serviceProviders,
          serviceProviderLogs,
          serviceProviderPayments,
          expenses,
          banks,
          bankLoans,
          bankLoanRepayments,
          shareholders,
          shareholderPayments,
          dividendPayouts,
          closedPeriods,
          mainBalanceTransactions,
          branches,
          branchInventory,
          branchTransfers,
          inventoryItems,
          inventoryStockUnits,
        },
        protectedMain: {
          products: mainProducts,
          users: mainUsers,
          categories: mainCategories,
          projects: mainProjects,
          blogs: mainBlogs,
        },
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: "Failed to load accounting data summary",
      error: err?.message,
    });
  }
};

type InventoryMode = "reset_stock" | "clear_all" | "keep";

// Strictly Accounting Panel tables ONLY.
// NEVER include main website / CMS tables (users, products, categories, projects, blogs, etc.).
const TRANSACTION_AND_PARTY_TABLES = [
  "sale_items",
  "sales",
  "customers",
  "purchase_return_items",
  "return_refund_collections",
  "purchase_returns",
  "purchase_items",
  "supplier_payments",
  "purchases",
  "suppliers",
  "service_provider_logs",
  "service_provider_payments",
  "service_providers",
  "branch_transfer_items",
  "branch_transfers",
  "expenses",
  "bank_loan_repayments",
  "bank_loans",
  "banks",
  "shareholder_payments",
  "shareholders",
  "dividend_payouts",
  "closed_periods",
  "main_balance_transactions",
];

const BRANCH_TABLES = ["branch_inventory", "branches"];

export const resetAccountingPanelData = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  const body = req.body || {};
  const confirmText = String(body.confirmText || "").trim();

  if (confirmText !== "RESET") {
    res.status(400).json({
      success: false,
      message: 'Please type "RESET" exactly to confirm resetting accounting panel data.',
    });
    return;
  }

  const clearTransactions = body.clearTransactions !== false;
  const clearBranches = body.clearBranches !== false;
  const rawInvMode = String(body.inventoryMode || "reset_stock");
  const inventoryMode: InventoryMode = (
    ["reset_stock", "clear_all", "keep"] as const
  ).includes(rawInvMode as InventoryMode)
    ? (rawInvMode as InventoryMode)
    : "reset_stock";

  if (!clearTransactions && !clearBranches && inventoryMode === "keep") {
    res.status(400).json({
      success: false,
      message: "Nothing selected to reset.",
    });
    return;
  }

  await ensureAllAccountingTables();

  const connection = await pool.getConnection();
  const clearedTables: Record<string, number> = {};
  let totalRowsCleared = 0;

  try {
    await connection.query("SET FOREIGN_KEY_CHECKS = 0");

    const wipeTable = async (tableName: string) => {
      try {
        const [cntRows]: any = await connection.query(
          `SELECT COUNT(*) AS cnt FROM \`${tableName}\``
        );
        const cnt = Number(cntRows?.[0]?.cnt) || 0;
        await connection.query(`TRUNCATE TABLE \`${tableName}\``);
        clearedTables[tableName] = cnt;
        totalRowsCleared += cnt;
      } catch (err: any) {
        // Fallback if table doesn't exist yet or TRUNCATE blocked
        if (err?.code === "ER_NO_SUCH_TABLE") return;
        const [delRes]: any = await connection.query(`DELETE FROM \`${tableName}\``);
        const affected = Number(delRes?.affectedRows) || 0;
        clearedTables[tableName] = affected;
        totalRowsCleared += affected;
      }
    };

    if (clearTransactions) {
      for (const tbl of TRANSACTION_AND_PARTY_TABLES) {
        await wipeTable(tbl);
      }
    }

    if (clearBranches) {
      for (const tbl of BRANCH_TABLES) {
        await wipeTable(tbl);
      }
    } else if (inventoryMode === "clear_all" || inventoryMode === "reset_stock") {
      // If branches are kept but inventory stock is reset, leave branch stock untouched unless branches cleared
    }

    if (inventoryMode === "reset_stock") {
      const [upd]: any = await connection.query("UPDATE inventory_items SET stock = 0");
      clearedTables["inventory_items_stock_reset"] = Number(upd?.affectedRows) || 0;
      await connection.query(
        "INSERT INTO inventory_meta (meta_key, meta_value) VALUES ('initial_copy_done', '1') ON DUPLICATE KEY UPDATE meta_value = '1'"
      );
    } else if (inventoryMode === "clear_all") {
      await wipeTable("inventory_items");
      await connection.query(
        "INSERT INTO inventory_meta (meta_key, meta_value) VALUES ('initial_copy_done', '1') ON DUPLICATE KEY UPDATE meta_value = '1'"
      );
    }

    await connection.query("SET FOREIGN_KEY_CHECKS = 1");

    try {
      await db.insert(activityLogs).values({
        userId: req.user?.id || null,
        userName: req.user?.name || "Super Admin",
        action: "ACCOUNTING_PANEL_RESET",
        details: `Reset accounting panel data (transactions=${clearTransactions}, branches=${clearBranches}, inventoryMode=${inventoryMode}, rowsCleared=${totalRowsCleared}). Main website data untouched.`,
      });
    } catch (_) {}

    res.json({
      success: true,
      message: "Accounting panel data has been reset successfully. Main website data was not touched.",
      data: {
        clearedTables,
        totalRowsCleared,
        clearTransactions,
        clearBranches,
        inventoryMode,
      },
    });
  } catch (err: any) {
    try {
      await connection.query("SET FOREIGN_KEY_CHECKS = 1");
    } catch (_) {}
    console.error("resetAccountingPanelData Error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to reset accounting panel data",
      error: err?.message,
    });
  } finally {
    connection.release();
  }
};
