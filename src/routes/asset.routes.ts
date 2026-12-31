import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getAssets,
  createAsset,
  updateAsset,
  deleteAsset,
} from "../controllers/asset.controller.js";

const router = Router();
router.use(verifyToken);

router.get("/", requirePermission("balance", "view"), getAssets);
router.post("/", requirePermission("balance", "create"), createAsset);
router.put("/:id", requirePermission("balance", "edit"), updateAsset);
router.delete("/:id", requirePermission("balance", "delete"), deleteAsset);

export default router;
