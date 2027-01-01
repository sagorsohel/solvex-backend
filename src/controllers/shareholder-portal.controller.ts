import { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool } from "../db/index.js";
import { ensureShareholderTables } from "./shareholder.controller.js";
import { getFullFinancialReport } from "./financial-report.controller.js";

const JWT_SECRET =
  process.env.JWT_SECRET || "super_secret_jwt_key_solvex_2026_change_in_production";
const PORTAL_TOKEN_EXPIRES = process.env.SHAREHOLDER_JWT_EXPIRES_IN || "7d";

const round2 = (n: number) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

const normalizePhone = (s: string) => s.replace(/[^\d+]/g, "");

export interface ShareholderPortalRequest extends Request {
  shareholder?: {
    id: number;
    shareholderCode: string;
    name: string;
    phone: string;
    email: string | null;
  };
}

/**
 * POST /api/shareholder-portal/login
 * Allows a shareholder to sign in using Phone OR Email + Password.
 * Issues a strictly read-only scoped JWT (`type: "shareholder_portal"`).
 */
export const shareholderPortalLogin = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    await ensureShareholderTables();
    const rawIdentifier = String(
      req.body?.identifier ?? req.body?.email ?? req.body?.phone ?? ""
    ).trim();
    const rawPassword = String(req.body?.password ?? "");

    if (!rawIdentifier || !rawPassword) {
      res.status(400).json({
        success: false,
        message: "Phone/email and password are required.",
      });
      return;
    }

    const emailLower = rawIdentifier.toLowerCase();
    const phoneDigits = normalizePhone(rawIdentifier);

    const [rows]: any = await pool.query(
      `SELECT id, shareholder_code, name, phone, email, password_hash, portal_enabled, status,
              photo_url, share_percent, committed_amount, paid_amount, due_amount, payment_status, join_date
       FROM shareholders
       WHERE (LOWER(COALESCE(email, '')) = ? AND ? != '')
          OR (REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), ' ', ''), '-', ''), '+', '') = ? AND ? != '')
          OR (COALESCE(phone, '') = ?)
       LIMIT 1`,
      [
        emailLower,
        emailLower,
        phoneDigits.replace(/^\+/, ""),
        phoneDigits.replace(/^\+/, ""),
        rawIdentifier,
      ]
    );

    if (!rows || rows.length === 0) {
      res.status(401).json({
        success: false,
        message: "Invalid phone/email or password.",
      });
      return;
    }

    const sh = rows[0];
    if (sh.portal_enabled === 0 || sh.portal_enabled === false) {
      res.status(403).json({
        success: false,
        message: "Your shareholder portal access is currently disabled. Contact admin.",
      });
      return;
    }

    if (!sh.password_hash) {
      res.status(403).json({
        success: false,
        message: "Portal password is not set yet. Please ask admin to set your password.",
      });
      return;
    }

    const ok = await bcrypt.compare(rawPassword, String(sh.password_hash));
    if (!ok) {
      res.status(401).json({
        success: false,
        message: "Invalid phone/email or password.",
      });
      return;
    }

    const token = jwt.sign(
      {
        type: "shareholder_portal",
        shareholderId: Number(sh.id),
        shareholderCode: String(sh.shareholder_code),
        name: String(sh.name),
      },
      JWT_SECRET,
      { expiresIn: PORTAL_TOKEN_EXPIRES as jwt.SignOptions["expiresIn"] }
    );

    res.json({
      success: true,
      token,
      shareholder: {
        id: Number(sh.id),
        shareholderCode: String(sh.shareholder_code),
        name: String(sh.name),
        phone: String(sh.phone),
        email: sh.email || null,
        photoUrl: sh.photo_url || null,
        sharePercent: Number(sh.share_percent) || 0,
        committedAmount: Number(sh.committed_amount) || 0,
        paidAmount: Number(sh.paid_amount) || 0,
        dueAmount: Number(sh.due_amount) || 0,
        paymentStatus: sh.payment_status || "unpaid",
        status: sh.status || "active",
        joinDate: sh.join_date,
      },
    });
  } catch (error: any) {
    console.error("shareholderPortalLogin Error:", error);
    res.status(500).json({
      success: false,
      message: "Login failed. Please try again.",
    });
  }
};

/**
 * Strictly validates read-only shareholder portal JWT tokens.
 * Rejects admin tokens or disabled accounts.
 */
export const verifyShareholderPortalToken = async (
  req: ShareholderPortalRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({
      success: false,
      message: "Please sign in to view shareholder accounts.",
    });
    return;
  }

  try {
    await ensureShareholderTables();
    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, JWT_SECRET) as any;

    if (!decoded || decoded.type !== "shareholder_portal" || !decoded.shareholderId) {
      res.status(401).json({
        success: false,
        message: "Invalid shareholder session.",
      });
      return;
    }

    const [rows]: any = await pool.query(
      "SELECT id, shareholder_code, name, phone, email, portal_enabled FROM shareholders WHERE id = ? LIMIT 1",
      [Number(decoded.shareholderId)]
    );
    if (!rows || rows.length === 0 || rows[0].portal_enabled === 0) {
      res.status(403).json({
        success: false,
        message: "Shareholder portal access disabled or account not found.",
      });
      return;
    }

    req.shareholder = {
      id: Number(rows[0].id),
      shareholderCode: String(rows[0].shareholder_code),
      name: String(rows[0].name),
      phone: String(rows[0].phone),
      email: rows[0].email || null,
    };
    next();
  } catch {
    res.status(401).json({
      success: false,
      message: "Session expired. Please sign in again.",
    });
  }
};

/**
 * GET /api/shareholder-portal/overview
 * Strictly READ-ONLY endpoint returning:
 *  - Logged-in shareholder's profile, contribution history, dividend payouts
 *  - Full business accounts & profit/loss report (reusing exact financial-report logic!)
 */
export const getShareholderPortalOverview = async (
  req: ShareholderPortalRequest,
  res: Response
): Promise<void> => {
  try {
    await ensureShareholderTables();
    const shId = req.shareholder?.id;
    if (!shId) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    // Reuse exact getFullFinancialReport logic by capturing its JSON response safely
    const captureReport = async () => {
      let captured: any = null;
      const mockRes: any = {
        status: () => mockRes,
        json: (payload: any) => {
          captured = payload;
          return mockRes;
        },
      };
      await getFullFinancialReport(req as any, mockRes);
      return captured;
    };

    const [[shRows], [payRows], [divRows], reportResp]: any = await Promise.all([
      pool.query(
        `SELECT id, shareholder_code, name, phone, email, photo_url, address,
                nid_number, nid_front_url, nid_back_url,
                nominee_name, nominee_relation, nominee_phone, nominee_nid, nominee_address,
                nominee_photo_url, nominee_nid_front_url, nominee_nid_back_url, nominee_notes,
                share_percent, committed_amount, paid_amount, due_amount,
                payment_status, status, join_date, bank_name, bank_account_no, notes
         FROM shareholders WHERE id = ? LIMIT 1`,
        [shId]
      ),
      pool.query(
        `SELECT id, receipt_no, payment_date, amount, is_partial, payment_type, payment_method, reference_no, receipt_url, notes
         FROM shareholder_payments WHERE shareholder_id = ? ORDER BY payment_date DESC, id DESC`,
        [shId]
      ),
      pool
        .query(
          `SELECT id, payout_no, period_label, period_key, payout_date, net_profit_base,
                  share_percent, calculated_amount, paid_amount, payment_method, reference_no, notes
           FROM shareholder_dividends WHERE shareholder_id = ? ORDER BY payout_date DESC, id DESC`,
          [shId]
        )
        .catch(() => [[]]),
      captureReport(),
    ]);

    if (!shRows || shRows.length === 0) {
      res.status(404).json({ success: false, message: "Shareholder not found" });
      return;
    }

    const sh = shRows[0];
    const reportData = reportResp?.success ? reportResp.data : null;
    const sharePct = Number(sh.share_percent) || 0;
    const netProfit = Number(reportData?.profitAndLoss?.netProfit) || 0;
    const poolProfit = Number(reportData?.capitalPool?.profitOrLoss) || 0;

    res.json({
      success: true,
      data: {
        shareholder: {
          id: Number(sh.id),
          shareholderCode: String(sh.shareholder_code),
          name: String(sh.name),
          phone: String(sh.phone),
          email: sh.email || null,
          photoUrl: sh.photo_url || null,
          address: sh.address || null,
          nidNumber: sh.nid_number || null,
          nidFrontUrl: sh.nid_front_url || null,
          nidBackUrl: sh.nid_back_url || null,
          nomineeName: sh.nominee_name || null,
          nomineeRelation: sh.nominee_relation || null,
          nomineePhone: sh.nominee_phone || null,
          nomineeNid: sh.nominee_nid || null,
          nomineeAddress: sh.nominee_address || null,
          nomineePhotoUrl: sh.nominee_photo_url || null,
          nomineeNidFrontUrl: sh.nominee_nid_front_url || null,
          nomineeNidBackUrl: sh.nominee_nid_back_url || null,
          nomineeNotes: sh.nominee_notes || null,
          sharePercent: sharePct,
          committedAmount: Number(sh.committed_amount) || 0,
          paidAmount: Number(sh.paid_amount) || 0,
          dueAmount: Number(sh.due_amount) || 0,
          paymentStatus: sh.payment_status || "unpaid",
          status: sh.status || "active",
          joinDate: sh.join_date,
          bankName: sh.bank_name || null,
          bankAccountNo: sh.bank_account_no || null,
          notes: sh.notes || null,
          estimatedNetProfitShare:
            sh.status === "active" ? round2((netProfit * sharePct) / 100) : 0,
          estimatedPoolProfitShare:
            sh.status === "active" ? round2((poolProfit * sharePct) / 100) : 0,
        },
        payments: (payRows || []).map((p: any) => ({
          id: Number(p.id),
          receiptNo: String(p.receipt_no),
          paymentDate: String(p.payment_date || ""),
          amount: Number(p.amount) || 0,
          isPartial: Boolean(p.is_partial),
          paymentType: String(p.payment_type || "installment"),
          paymentMethod: String(p.payment_method || "bank"),
          referenceNo: p.reference_no || null,
          receiptUrl: p.receipt_url || null,
          notes: p.notes || null,
        })),
        dividends: (divRows || []).map((d: any) => ({
          id: Number(d.id),
          payoutNo: String(d.payout_no || ""),
          periodLabel: String(d.period_label || d.period_key || ""),
          payoutDate: String(d.payout_date || ""),
          netProfitBase: Number(d.net_profit_base) || 0,
          sharePercent: Number(d.share_percent) || 0,
          calculatedAmount: Number(d.calculated_amount) || 0,
          paidAmount: Number(d.paid_amount) || 0,
          paymentMethod: String(d.payment_method || "bank"),
          referenceNo: d.reference_no || null,
          notes: d.notes || null,
        })),
        report: reportData,
      },
    });
  } catch (error: any) {
    console.error("getShareholderPortalOverview Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to load shareholder view data.",
    });
  }
};
