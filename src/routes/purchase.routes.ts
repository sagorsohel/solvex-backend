import { Router } from "express";
import {
  getSuppliers,
  getSupplierById,
  createSupplier,
  updateSupplier,
  deleteSupplier,
  getPurchases,
  getPurchaseById,
  createPurchase,
  receivePurchase,
  settlePurchaseDue,
  settleSupplierDue,
  createSupplierAdvance,
  updateSupplierAdvance,
  deleteSupplierAdvance,
  deletePurchase,
} from "../controllers/purchase.controller.js";
import { verifyToken, requirePermission } from "../middleware/auth.js";

export const suppliersRouter = Router();
suppliersRouter.use(verifyToken);
suppliersRouter.get("/", requirePermission("purchases", "view"), getSuppliers);
suppliersRouter.get("/:id", requirePermission("purchases", "view"), getSupplierById);
suppliersRouter.post("/", requirePermission("purchases", "create"), createSupplier);
suppliersRouter.post("/:id/settle-due", requirePermission("purchases", "edit"), settleSupplierDue);
suppliersRouter.post("/:id/advances", requirePermission("purchases", "edit"), createSupplierAdvance);
suppliersRouter.put("/advances/:advanceId", requirePermission("purchases", "edit"), updateSupplierAdvance);
suppliersRouter.delete("/advances/:advanceId", requirePermission("purchases", "delete"), deleteSupplierAdvance);
suppliersRouter.put("/:id", requirePermission("purchases", "edit"), updateSupplier);
suppliersRouter.delete("/:id", requirePermission("purchases", "delete"), deleteSupplier);

export const purchasesRouter = Router();
purchasesRouter.use(verifyToken);
purchasesRouter.get("/", requirePermission("purchases", "view"), getPurchases);
purchasesRouter.get("/:id", requirePermission("purchases", "view"), getPurchaseById);
purchasesRouter.post("/", requirePermission("purchases", "create"), createPurchase);
purchasesRouter.patch("/:id/receive", requirePermission("purchases", "edit"), receivePurchase);
purchasesRouter.patch("/:id/settle-due", requirePermission("purchases", "edit"), settlePurchaseDue);
purchasesRouter.delete("/:id", requirePermission("purchases", "delete"), deletePurchase);

export default purchasesRouter;
