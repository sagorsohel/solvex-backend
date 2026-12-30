import { Router } from "express";
import { verifyToken, requireRole } from "../middleware/auth.js";
import {
  getAccountingDataSummary,
  resetAccountingPanelData,
} from "../controllers/accounting-settings.controller.js";

const router = Router();

// Strictly Super Admin ONLY for Accounting Panel settings & data reset
router.use(verifyToken);
router.use(requireRole(["super_admin"]));

router.get("/summary", getAccountingDataSummary);
router.post("/reset", resetAccountingPanelData);

export default router;
