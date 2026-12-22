import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getBalanceSummary,
  getBalanceTransactions,
  createBalanceTransaction,
  setFundBalance,
  updateBalanceTransaction,
  deleteBalanceTransaction,
} from "../controllers/balance.controller.js";

const router = Router();
router.use(verifyToken);

router.get("/summary", requirePermission("balance", "view"), getBalanceSummary);
router.get("/transactions", requirePermission("balance", "view"), getBalanceTransactions);
router.post("/transactions", requirePermission("balance", "create"), createBalanceTransaction);
router.post("/set", requirePermission("balance", "create"), setFundBalance);
router.put("/transactions/:id", requirePermission("balance", "edit"), updateBalanceTransaction);
router.delete("/transactions/:id", requirePermission("balance", "delete"), deleteBalanceTransaction);

export default router;
