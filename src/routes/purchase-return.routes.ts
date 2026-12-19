import { Router } from "express";
import {
  lookupPurchaseForReturn,
  getPurchaseReturns,
  createPurchaseReturn,
  collectReturnRefund,
} from "../controllers/purchase-return.controller.js";
import { verifyToken, requirePermission } from "../middleware/auth.js";

const router = Router();
router.use(verifyToken);

router.get("/lookup", requirePermission("purchases", "view"), lookupPurchaseForReturn);
router.get("/", requirePermission("purchases", "view"), getPurchaseReturns);
router.post("/", requirePermission("purchases", "create"), createPurchaseReturn);
router.post("/:id/collect-refund", requirePermission("purchases", "edit"), collectReturnRefund);

export default router;
