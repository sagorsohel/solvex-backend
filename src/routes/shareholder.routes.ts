import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getShareholders,
  getAllShareholderPayments,
  getShareholderById,
  createShareholder,
  updateShareholder,
  recordShareholderPayment,
  deleteShareholderPayment,
  deleteShareholder,
} from "../controllers/shareholder.controller.js";

const router = Router();
router.use(verifyToken);

router.get("/payments/all", requirePermission("shareholders", "view"), getAllShareholderPayments);
router.get("/", requirePermission("shareholders", "view"), getShareholders);
router.get("/:id", requirePermission("shareholders", "view"), getShareholderById);
router.post("/", requirePermission("shareholders", "create"), createShareholder);
router.put("/:id", requirePermission("shareholders", "edit"), updateShareholder);
router.post("/:id/payments", requirePermission("shareholders", "create"), recordShareholderPayment);
router.delete(
  "/:id/payments/:paymentId",
  requirePermission("shareholders", "delete"),
  deleteShareholderPayment
);
router.delete("/:id", requirePermission("shareholders", "delete"), deleteShareholder);

export default router;
