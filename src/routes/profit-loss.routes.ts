import { Router } from "express";
import { getProfitLossReport } from "../controllers/profit-loss.controller.js";
import { verifyToken, requirePermission } from "../middleware/auth.js";

const router = Router();
router.use(verifyToken);

router.get("/", requirePermission("profit_loss", "view"), getProfitLossReport);

export default router;
