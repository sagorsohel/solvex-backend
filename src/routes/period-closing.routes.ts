import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getClosedPeriods,
  closePeriod,
  unlockPeriod,
  getDividendPreview,
  getDividendPayouts,
  createDividendPayout,
  deleteDividendPayout,
} from "../controllers/period-closing.controller.js";

const router = Router();
router.use(verifyToken);

// Period Closing (Lock / Unlock)
router.get("/closed-periods", requirePermission("shareholders", "view"), getClosedPeriods);
router.post("/closed-periods", requirePermission("shareholders", "create"), closePeriod);
router.patch("/closed-periods/:id/unlock", requirePermission("shareholders", "edit"), unlockPeriod);

// Dividend Payouts
router.get("/dividends/preview", requirePermission("shareholders", "view"), getDividendPreview);
router.get("/dividends", requirePermission("shareholders", "view"), getDividendPayouts);
router.post("/dividends", requirePermission("shareholders", "create"), createDividendPayout);
router.delete("/dividends/:id", requirePermission("shareholders", "delete"), deleteDividendPayout);

export default router;
