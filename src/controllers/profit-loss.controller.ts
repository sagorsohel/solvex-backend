import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.js";
import { pool } from "../db/index.js";
import { ensureSalesTables } from "./sale.controller.js";
import { ensureInventoryTable } from "./inventory.controller.js";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export const getProfitLossReport = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureSalesTables();
    await ensureInventoryTable();

    const startDate =
      typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
    const endDate =
      typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";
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

    // Load sales within date range (strictly product buy vs sell — no expenses)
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

    // Load items + exact FIFO batch consumption breakdown for sales
    const saleIds = (saleRows || []).map((s: any) => Number(s.id));
    const itemsBySaleId: Record<number, any[]> = {};
    if (saleIds.length > 0) {
      const [itemRows]: any = await pool.query(
        `SELECT * FROM sale_items WHERE sale_id IN (?) ORDER BY id ASC`,
        [saleIds]
      );
      const batchesByItemId: Record<number, any[]> = {};
      try {
        const [batchRows]: any = await pool.query(
          `SELECT * FROM sale_item_batches WHERE sale_id IN (?) ORDER BY id ASC`,
          [saleIds]
        );
        for (const b of batchRows || []) {
          const siid = Number(b.sale_item_id);
          if (!batchesByItemId[siid]) batchesByItemId[siid] = [];
          batchesByItemId[siid].push({
            id: Number(b.id),
            batchNo: String(b.batch_no),
            sourceType: String(b.batch_source_type || "purchase"),
            purchaseInvoiceNo: b.purchase_invoice_no || null,
            receivedDate: b.batch_received_date || null,
            quantity: Number(b.quantity) || 0,
            baseUnitCost: Number(b.base_unit_cost) || 0,
            extraCostPerUnit: Number(b.extra_cost_per_unit) || 0,
            unitCost: Number(b.unit_cost) || 0,
            unitSellingPrice: Number(b.unit_selling_price) || 0,
            lineCost: Number(b.line_cost) || 0,
            lineRevenue: Number(b.line_revenue) || 0,
            lineProfit: Number(b.line_profit) || 0,
          });
        }
      } catch {}

      for (const item of itemRows || []) {
        const sid = Number(item.sale_id);
        const iid = Number(item.id);
        if (!itemsBySaleId[sid]) itemsBySaleId[sid] = [];
        itemsBySaleId[sid].push({
          id: iid,
          productTitle: item.product_title,
          productSku: item.product_sku || null,
          productCategory: item.product_category || null,
          purchasePrice: Number(item.purchase_price) || 0,
          unitPrice: Number(item.unit_price) || 0,
          quantity: Number(item.quantity) || 1,
          discountAmount: Number(item.discount_amount) || 0,
          lineTotal: Number(item.line_total) || 0,
          lineProfit: Number(item.line_profit) || 0,
          batches: batchesByItemId[iid] || [],
        });
      }
    }

    // Collect distinct product categories for filter dropdown
    const categorySet = new Set<string>();
    for (const s of saleRows || []) {
      const items = itemsBySaleId[Number(s.id)] || [];
      for (const it of items) {
        if (it.productCategory) categorySet.add(it.productCategory);
      }
    }

    type SaleLedgerRow = {
      id: string;
      recordId: number;
      date: string;
      reference: string;
      title: string;
      subtitle: string;
      category: string;
      paymentMethod: string;
      status: string;
      currency: string;
      units: number;
      revenue: number;
      cogs: number;
      discount: number;
      profitImpact: number;
      marginPct: number;
      paidAmount: number;
      dueAmount: number;
      notes: string | null;
      recordedBy: string | null;
      varianceReasons: string[];
      extraCostInCogs: number;
      hasMultiBatch: boolean;
      items: any[];
    };

    const allRows: SaleLedgerRow[] = [];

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
      const profit = round2(revenue - cogs);
      const marginPct = revenue > 0 ? round2((profit / revenue) * 100) : 0;
      const totalUnits = items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
      const totalDiscount = round2(
        (Number(s.line_discount_total) || 0) + (Number(s.sale_discount_amount) || 0)
      );
      const itemNames = items.map((i) => i.productTitle).join(", ");

      // Explain WHY profit was higher or lower (A-to-Z FIFO variance insights)
      const varianceReasons: string[] = [];
      let extraCostInCogs = 0;
      let hasMultiBatch = false;
      for (const it of items) {
        const bList: any[] = it.batches || [];
        if (bList.length > 1) {
          hasMultiBatch = true;
          const costs = bList.map((b) => Number(b.unitCost) || 0);
          const minC = Math.min(...costs);
          const maxC = Math.max(...costs);
          if (maxC > minC) {
            varianceReasons.push(
              `${it.productTitle}: ${bList.length} FIFO batches (৳${minC.toFixed(0)}→৳${maxC.toFixed(0)}/pc cost)`
            );
          } else {
            varianceReasons.push(`${it.productTitle}: split across ${bList.length} batches`);
          }
        }
        for (const b of bList) {
          extraCostInCogs = round2(
            extraCostInCogs + (Number(b.extraCostPerUnit) || 0) * (Number(b.quantity) || 0)
          );
        }
      }
      if (extraCostInCogs > 0) {
        varianceReasons.push(`Landed PO extra cost in COGS: ৳${extraCostInCogs.toFixed(2)}`);
      }
      if (totalDiscount > 0) {
        varianceReasons.push(`Discount lowered profit by ৳${totalDiscount.toFixed(2)}`);
      }
      if (profit < 0) {
        varianceReasons.push("Sold below FIFO batch cost (loss)");
      }

      allRows.push({
        id: `sale-${s.id}`,
        recordId: Number(s.id),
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
        units: totalUnits,
        revenue,
        cogs,
        discount: totalDiscount,
        profitImpact: profit,
        marginPct,
        paidAmount: round2(Number(s.paid_amount) || 0),
        dueAmount: round2(Number(s.due_amount) || 0),
        notes: s.notes || null,
        recordedBy: s.created_by_name || null,
        varianceReasons,
        extraCostInCogs,
        hasMultiBatch,
        items,
      });
    }

    // Apply filters
    const filteredRows = allRows.filter((row) => {
      if (status !== "all" && row.status !== status) return false;
      if (paymentMethod !== "all" && row.paymentMethod !== paymentMethod) return false;

      if (category !== "all") {
        const hasMatchingCat = row.items.some((it) => it.productCategory === category);
        if (!hasMatchingCat && row.category !== category) return false;
      }

      if (outcome === "profit" && row.profitImpact <= 0) return false;
      if (outcome === "loss" && row.profitImpact >= 0) return false;
      if (outcome === "breakeven" && row.profitImpact !== 0) return false;

      if (search) {
        const itemSkus = row.items.map((it) => it.productSku || "").join(" ");
        const haystack = [
          row.reference,
          row.title,
          row.subtitle,
          itemSkus,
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

    // Sort
    filteredRows.sort((a, b) => {
      switch (sortBy) {
        case "date_asc":
          return a.date.localeCompare(b.date) || a.recordId - b.recordId;
        case "amount_desc":
          return b.revenue - a.revenue;
        case "amount_asc":
          return a.revenue - b.revenue;
        case "profit_desc":
          return b.profitImpact - a.profitImpact;
        case "profit_asc":
          return a.profitImpact - b.profitImpact;
        case "date_desc":
        default:
          return b.date.localeCompare(a.date) || b.recordId - a.recordId;
      }
    });

    // Compute summary strictly from product sales & purchase cost
    let totalRevenue = 0;
    let totalCollected = 0;
    let totalDue = 0;
    let totalCogs = 0;
    let totalDiscounts = 0;
    let totalUnitsSold = 0;
    let profitSaleCount = 0;
    let lossSaleCount = 0;

    const dailyMap = new Map<
      string,
      {
        date: string;
        salesCount: number;
        unitsSold: number;
        revenue: number;
        cogs: number;
        discount: number;
        grossProfit: number;
        netProfit: number;
      }
    >();

    for (const row of filteredRows) {
      if (!dailyMap.has(row.date)) {
        dailyMap.set(row.date, {
          date: row.date,
          salesCount: 0,
          unitsSold: 0,
          revenue: 0,
          cogs: 0,
          discount: 0,
          grossProfit: 0,
          netProfit: 0,
        });
      }
      const day = dailyMap.get(row.date)!;

      totalRevenue = round2(totalRevenue + row.revenue);
      totalCollected = round2(totalCollected + row.paidAmount);
      totalDue = round2(totalDue + row.dueAmount);
      totalCogs = round2(totalCogs + row.cogs);
      totalDiscounts = round2(totalDiscounts + row.discount);
      totalUnitsSold += row.units;

      if (row.profitImpact > 0) profitSaleCount += 1;
      else if (row.profitImpact < 0) lossSaleCount += 1;

      day.salesCount += 1;
      day.unitsSold += row.units;
      day.revenue = round2(day.revenue + row.revenue);
      day.cogs = round2(day.cogs + row.cogs);
      day.discount = round2(day.discount + row.discount);
      day.grossProfit = round2(day.revenue - day.cogs);
      day.netProfit = day.grossProfit;
    }

    const netProfit = round2(totalRevenue - totalCogs);
    const marginPct = totalRevenue > 0 ? round2((netProfit / totalRevenue) * 100) : 0;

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
        totalUnitsSold,
        grossProfit: netProfit,
        grossMarginPct: marginPct,
        netProfit,
        netMarginPct: marginPct,
        isLoss: netProfit < 0,
        saleCount: filteredRows.length,
        profitSaleCount,
        lossSaleCount,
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
