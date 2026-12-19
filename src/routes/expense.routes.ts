import { Router } from "express";
import {
  getExpenses,
  getExpenseById,
  createExpense,
  updateExpense,
  updateExpenseStatus,
  deleteExpense,
} from "../controllers/expense.controller.js";
import { verifyToken, requirePermission } from "../middleware/auth.js";

const router = Router();

router.use(verifyToken);

router.get("/", requirePermission("expenses", "view"), getExpenses);
router.get("/:id", requirePermission("expenses", "view"), getExpenseById);
router.post("/", requirePermission("expenses", "create"), createExpense);
router.put("/:id", requirePermission("expenses", "edit"), updateExpense);
router.patch("/:id/status", requirePermission("expenses", "edit"), updateExpenseStatus);
router.delete("/:id", requirePermission("expenses", "delete"), deleteExpense);

export default router;
