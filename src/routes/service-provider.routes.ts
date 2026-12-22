import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getServiceProviders,
  getServiceProviderById,
  createServiceProvider,
  updateServiceProvider,
  deleteServiceProvider,
  addServiceLog,
  deleteServiceLog,
  recordProviderPayment,
  deleteProviderPayment,
} from "../controllers/service-provider.controller.js";

const router = Router();
router.use(verifyToken);

router.get("/", requirePermission("purchases", "view"), getServiceProviders);
router.get("/:id", requirePermission("purchases", "view"), getServiceProviderById);
router.post("/", requirePermission("purchases", "create"), createServiceProvider);
router.put("/:id", requirePermission("purchases", "edit"), updateServiceProvider);
router.delete("/:id", requirePermission("purchases", "delete"), deleteServiceProvider);

router.post("/:id/services", requirePermission("purchases", "create"), addServiceLog);
router.delete(
  "/:id/services/:serviceId",
  requirePermission("purchases", "delete"),
  deleteServiceLog
);

router.post("/:id/payments", requirePermission("purchases", "create"), recordProviderPayment);
router.delete(
  "/:id/payments/:paymentId",
  requirePermission("purchases", "delete"),
  deleteProviderPayment
);

export default router;
