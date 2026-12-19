import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";
import { ensureExpensesTable } from "./expense.controller.js";
import { ensureSalesTables } from "./sale.controller.js";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export const getProfitLossReport = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await Promise.all([ensureExpensesTable(), ensureSalesTables()]);

    const startDate =
      typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate =
      typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";
    const entryType =
      typeof req.query.entryType === "string" ? req.query.entryType.trim() : "all";
    const status =
      typeof req.query.status === "string" ? req.query.status.trim() : "all";
    const category =
      typeof req.query.category === "string" ? req.query.category.trim() : "all";
    const paymentMethod =
      typeof req.query.paymentMethod === "string"
        ? req.query.paymentMethod.trim()
        : "all";
    const outcome =
      typeof req.query.outcome === "string" ? req.query.outcome.trim() : "all";
    const search =
      typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
    const sortBy =
      typeof req.query.sortBy === "string" ? req.query.sortBy.trim() : "date_desc";

    const hasStart = Boolean(startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate));
    const hasEnd = Boolean(endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate));

    // 1. Load sales within date range
    const saleWhere: string[] = [];
    const saleParams: any[] = [];
    if (hasStart) {
      saleWhere.push("sale_date >= ?");
      saleParams.push(startDate);
    }
    if (hasEnd) {
      saleWhere.push("sale_date <= ?");
      saleParams.push(endDate);
    }
    const saleWhereSql = saleWhere.length > 0 ? `WHERE ${saleWhere.join(" AND ")}` : "";
    const [saleRows]: any = await pool.query(
      `SELECT * FROM sales ${saleWhereSql} ORDER BY sale_date DESC, id DESC`,
      saleParams
    );

    // Load items for sales
    const saleIds = (saleRows || []).map((s: any) => Number(s.id));
    const itemsBySaleId: Record<number, any[]> = {};
    if (saleIds.length > 0) {
      const [itemRows]: any = await pool.query(
        `SELECT * FROM sale_items WHERE sale_id IN (?) ORDER BY id ASC`,
        [saleIds]
      );
      for (const item of itemRows || []) {
        const sid = Number(item.sale_id);
        if (!itemsBySaleId[sid]) itemsBySaleId[sid] = [];
        itemsBySaleId[sid].push({
          id: Number(item.id),
          productTitle: item.product_title,
          productSku: item.product_sku || null,
          productCategory: item.product_category || null,
          purchasePrice: Number(item.purchase_price) || 0,
          unitPrice: Number(item.unit_price) || 0,
          quantity: Number(item.quantity) || 1,
          discountAmount: Number(item.discount_amount) || 0,
          lineTotal: Number(item.line_total) || 0,
          lineProfit: Number(item.line_profit) || 0,
        });
      }
    }

    // 2. Load expenses within date range
    const expWhere: string[] = [];
    const expParams: any[] = [];
    if (hasStart) {
      expWhere.push("expense_date >= ?");
      expParams.push(startDate);
    }
    if (hasEnd) {
      expWhere.push("expense_date <= ?");
      expParams.push(endDate);
    }
    const expWhereSql = expWhere.length > 0 ? `WHERE ${expWhere.join(" AND ")}` : "";
    const [expenseRows]: any = await pool.query(
      `SELECT * FROM expenses ${expWhereSql} ORDER BY expense_date DESC, id DESC`,
      expParams
    );

    // Collect distinct categories for filter dropdown
    const categorySet = new Set<string>();
    for (const s of saleRows || []) {
      const items = itemsBySaleId[Number(s.id)] || [];
      for (const it of items) {
        if (it.productCategory) categorySet.add(it.productCategory);
      }
    }
    for (const e of expenseRows || []) {
      if (e.category) categorySet.add(e.category);
    }

    // 3. Build unified ledger rows
    type LedgerRow = {
      id: string;
      recordId: number;
      type: "sale" | "expense";
      date: string;
      reference: string;
      title: string;
      subtitle: string;
      category: string;
      paymentMethod: string;
      status: string;
      currency: string;
      revenue: number;
      cogs: number;
      expense: number;
      discount: number;
      profitImpact: number;
      paidAmount: number;
      dueAmount: number;
      notes: string | null;
      recordedBy: string | null;
      items?: any[];
      receiptUrl?: string | null;
    };

    const allRows: LedgerRow[] = [];

    for (const s of saleRows || []) {
      const items = itemsBySaleId[Number(s.id)] || [];
      const itemCats = Array.from(
        new Set(items.map((it) => it.productCategory).filter(Boolean))
      );
      const primaryCat =
        itemCats.length === 1
          ? itemCats[0]
          : itemCats.length > 1
          ? `${itemCats[0]} +${itemCats.length - 1}`
          : "Product Sale";

      const revenue = round2(Number(s.net_total) || 0);
      const cogs = round2(Number(s.total_cost) || 0);
      const profit = round2(Number(s.total_profit) || revenue - cogs);
      const totalUnits = items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
      const itemNames = items.map((i) => i.productTitle).join(", ");

      allRows.push({
        id: `sale-${s.id}`,
        recordId: Number(s.id),
        type: "sale",
        date: s.sale_date,
        reference: s.invoice_no,
        title: s.customer_name,
        subtitle: itemNames
          ? `${items.length} item(s), ${totalUnits} unit(s) — ${itemNames}`
          : `${items.length} item(s)`,
        category: primaryCat,
        paymentMethod: s.payment_method || "cash",
        status: s.payment_status || "paid",
        currency: "BDT",
        revenue,
        cogs,
        expense: 0,
        discount: round2(
          (Number(s.line_discount_total) || 0) + (Number(s.sale_discount_amount) || 0)
        ),
        profitImpact: profit,
        paidAmount: round2(Number(s.paid_amount) || 0),
        dueAmount: round2(Number(s.due_amount) || 0),
        notes: s.notes || null,
        recordedBy: s.created_by_name || null,
        items,
      });
    }

    for (const e of expenseRows || []) {
      const amount = round2(Number(e.amount) || 0);
      const currency = e.currency || "BDT";
      const isRejected = e.status === "rejected";
      // Non-BDT or rejected expenses do not deduct from BDT net profit
      const countsInBdtPnl = !isRejected && currency === "BDT";

      allRows.push({
        id: `exp-${e.id}`,
        recordId: Number(e.id),
        type: "expense",
        date: e.expense_date,
        reference: e.reference_no || `EXP-${String(e.id).padStart(4, "0")}`,
        title: e.title,
        subtitle: e.vendor ? `Vendor: ${e.vendor}` : "Operating expense",
        category: e.category || "General",
        paymentMethod: e.payment_method || "cash",
        status: e.status || "paid",
        currency,
        revenue: 0,
        cogs: 0,
        expense: amount,
        discount: 0,
        profitImpact: countsInBdtPnl ? round2(-amount) : 0,
        paidAmount: e.status === "paid" ? amount : 0,
        dueAmount: e.status === "pending" || e.status === "approved" ? amount : 0,
        notes: e.notes || null,
        recordedBy: e.created_by_name || null,
        receiptUrl: e.receipt_url || null,
      });
    }

    // 4. Apply filters
    const filteredRows = allRows.filter((row) => {
      if (entryType !== "all" && row.type !== entryType) return false;
      if (status !== "all" && row.status !== status) return false;
      if (paymentMethod !== "all" && row.paymentMethod !== paymentMethod) return false;

      if (category !== "all") {
        if (row.type === "expense") {
          if (row.category !== category) return false;
        } else {
          const hasMatchingCat = (row.items || []).some(
            (it) => it.productCategory === category
          );
          if (!hasMatchingCat && row.category !== category) return false;
        }
      }

      if (outcome === "profit" && row.profitImpact <= 0) return false;
      if (outcome === "loss" && row.profitImpact >= 0) return false;

      if (search) {
        const haystack = [
          row.reference,
          row.title,
          row.subtitle,
          row.category,
          row.notes || "",
          row.paymentMethod,
          row.status,
          row.recordedBy || "",
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(search)) return false;
      }

      return true;
    });

    // 5. Sort
    filteredRows.sort((a, b) => {
      const amountA = a.type === "sale" ? a.revenue : a.expense;
      const amountB = b.type === "sale" ? b.revenue : b.expense;
      switch (sortBy) {
        case "date_asc":
          return a.date.localeCompare(b.date) || a.recordId - b.recordId;
        case "amount_desc":
          return amountB - amountA;
        case "amount_asc":
          return amountA - amountB;
        case "profit_desc":
          return b.profitImpact - a.profitImpact;
        case "profit_asc":
          return a.profitImpact - b.profitImpact;
        case "date_desc":
        default:
          return b.date.localeCompare(a.date) || b.recordId - a.recordId;
      }
    });

    // 6. Compute summary from filtered rows
    let totalRevenue = 0;
    let totalCollected = 0;
    let totalDue = 0;
    let totalCogs = 0;
    let totalDiscounts = 0;
    let totalExpenses = 0;
    let saleCount = 0;
    let expenseCount = 0;
    const otherCurrencyExpenses: Record<string, number> = {};

    const dailyMap = new Map<
      string,
      {
        date: string;
        salesCount: number;
        expenseCount: number;
        revenue: number;
        cogs: number;
        grossProfit: number;
        expenses: number;
        netProfit: number;
      }
    >();

    const ensureDay = (date: string) => {
      if (!dailyMap.has(date)) {
        dailyMap.set(date, {
          date,
          salesCount: 0,
          expenseCount: 0,
          revenue: 0,
          cogs: 0,
          grossProfit: 0,
          expenses: 0,
          netProfit: 0,
        });
      }
      return dailyMap.get(date)!;
    };

    for (const row of filteredRows) {
      const day = ensureDay(row.date);
      if (row.type === "sale") {
        saleCount += 1;
        totalRevenue = round2(totalRevenue + row.revenue);
        totalCollected = round2(totalCollected + row.paidAmount);
        totalDue = round2(totalDue + row.dueAmount);
        totalCogs = round2(totalCogs + row.cogs);
        totalDiscounts = round2(totalDiscounts + row.discount);

        day.salesCount += 1;
        day.revenue = round2(day.revenue + row.revenue);
        day.cogs = round2(day.cogs + row.cogs);
        day.grossProfit = round2(day.revenue - day.cogs);
      } else {
        expenseCount += 1;
        if (row.status !== "rejected") {
          if (row.currency === "BDT") {
            totalExpenses = round2(totalExpenses + row.expense);
            day.expenseCount += 1;
            day.expenses = round2(day.expenses + row.expense);
          } else {
            otherCurrencyExpenses[row.currency] = round2(
              (otherCurrencyExpenses[row.currency] || 0) + row.expense
            );
          }
        }
      }
      day.netProfit = round2(day.grossProfit - day.expenses);
    }

    const grossProfit = round2(totalRevenue - totalCogs);
    const netProfit = round2(grossProfit - totalExpenses);
    const grossMarginPct =
      totalRevenue > 0 ? round2((grossProfit / totalRevenue) * 100) : 0;
    const netMarginPct =
      totalRevenue > 0 ? round2((netProfit / totalRevenue) * 100) : 0;

    const dailyBreakdown = Array.from(dailyMap.values()).sort((a, b) =>
      b.date.localeCompare(a.date)
    );

    res.json({
      success: true,
      summary: {
        totalRevenue,
        totalCollected,
        totalDue,
        totalCogs,
        totalDiscounts,
        grossProfit,
        grossMarginPct,
        totalExpenses,
        otherCurrencyExpenses,
        netProfit,
        netMarginPct,
        isLoss: netProfit < 0,
        saleCount,
        expenseCount,
        totalEntries: filteredRows.length,
      },
      rows: filteredRows,
      dailyBreakdown,
      categories: Array.from(categorySet).sort((a, b) => a.localeCompare(b)),
    });
  } catch (error: any) {
    console.error("getProfitLossReport Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load Profit & Loss report",
      error: error.message,
    });
  }
};
