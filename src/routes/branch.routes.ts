import { Router } from "express";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import {
  getBranches,
  getBranchById,
  createBranch,
  updateBranch,
  setMainBranch,
  deleteBranch,
  getBranchTransfers,
  createBranchTransfer,
  reverseBranchTransfer,
} from "../controllers/branch.controller.js";

export const branchesRouter = Router();
branchesRouter.use(verifyToken);

branchesRouter.get("/", requirePermission("inventory", "view"), getBranches);
branchesRouter.get("/:id", requirePermission("inventory", "view"), getBranchById);
branchesRouter.post("/", requirePermission("inventory", "create"), createBranch);
branchesRouter.put("/:id", requirePermission("inventory", "edit"), updateBranch);
branchesRouter.patch("/:id/set-main", requirePermission("inventory", "edit"), setMainBranch);
branchesRouter.delete("/:id", requirePermission("inventory", "delete"), deleteBranch);

export const branchTransfersRouter = Router();
branchTransfersRouter.use(verifyToken);

branchTransfersRouter.get("/", requirePermission("inventory", "view"), getBranchTransfers);
branchTransfersRouter.post("/", requirePermission("inventory", "create"), createBranchTransfer);
branchTransfersRouter.post(
  "/:id/reverse",
  requirePermission("inventory", "edit"),
  reverseBranchTransfer
);
