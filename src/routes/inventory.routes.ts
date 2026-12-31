import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getInventoryItems,
  getInventoryItemById,
  getInventoryItemBatches,
  getNextInventorySku,
  createInventoryItem,
  updateInventoryItem,
  adjustInventoryStock,
  deleteInventoryItem,
} from "../controllers/inventory.controller.js";

const router = Router();

router.use(verifyToken);

// GET routes accessible to any authenticated accounting user (needed by Inventory, Sales POS & Purchase POS)
router.get("/", getInventoryItems);
router.get("/next-sku", getNextInventorySku);
router.get("/:id/batches", getInventoryItemBatches);
router.get("/:id", getInventoryItemById);

// Mutation routes require inventory permission (super_admin always bypasses)
router.post("/", requirePermission("inventory", "create"), createInventoryItem);
router.put("/:id", requirePermission("inventory", "edit"), updateInventoryItem);
router.patch("/:id/stock", requirePermission("inventory", "edit"), adjustInventoryStock);
router.delete("/:id", requirePermission("inventory", "delete"), deleteInventoryItem);

export default router;
