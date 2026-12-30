import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getBanks,
  getBankById,
  createBank,
  updateBank,
  deleteBank,
  getAllLoans,
  getAllRepayments,
  createLoan,
  updateLoan,
  deleteLoan,
  recordLoanRepayment,
  updateLoanRepayment,
  deleteLoanRepayment,
} from "../controllers/bank.controller.js";

const router = Router();
router.use(verifyToken);

// Cross-bank list routes (must be before /:id)
router.get("/loans/all", requirePermission("banks", "view"), getAllLoans);
router.get("/repayments/all", requirePermission("banks", "view"), getAllRepayments);
router.post("/loans/:loanId/repayments", requirePermission("banks", "create"), recordLoanRepayment);
router.put("/loans/:loanId", requirePermission("banks", "edit"), updateLoan);
router.delete("/loans/:loanId", requirePermission("banks", "delete"), deleteLoan);
router.put("/repayments/:repaymentId", requirePermission("banks", "edit"), updateLoanRepayment);
router.delete("/repayments/:repaymentId", requirePermission("banks", "delete"), deleteLoanRepayment);

// Bank CRUD
router.get("/", requirePermission("banks", "view"), getBanks);
router.get("/:id", requirePermission("banks", "view"), getBankById);
router.post("/", requirePermission("banks", "create"), createBank);
router.put("/:id", requirePermission("banks", "edit"), updateBank);
router.delete("/:id", requirePermission("banks", "delete"), deleteBank);
router.post("/:id/loans", requirePermission("banks", "create"), createLoan);

export default router;
