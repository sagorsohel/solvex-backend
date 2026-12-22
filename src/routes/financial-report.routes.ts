import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import { getFullFinancialReport } from "../controllers/financial-report.controller.js";

const router = Router();
router.use(verifyToken);

router.get("/", requirePermission("financial_report", "view"), getFullFinancialReport);

export default router;
