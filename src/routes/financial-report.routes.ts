import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getFullFinancialReport,
  getFinancialAnalytics,
} from "../controllers/financial-report.controller.js";

const router = Router();
router.use(verifyToken);

router.get("/", requirePermission("financial_report", "view"), getFullFinancialReport);
router.get("/analytics", requirePermission("financial_report", "view"), getFinancialAnalytics);

export default router;
