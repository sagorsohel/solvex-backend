import { Router } from "express";
import {
  shareholderPortalLogin,
  verifyShareholderPortalToken,
  getShareholderPortalOverview,
} from "../controllers/shareholder-portal.controller.js";

const router = Router();

// Public shareholder login (phone OR email + password)
router.post("/login", shareholderPortalLogin);

// Strictly READ-ONLY shareholder view endpoint
router.get("/overview", verifyShareholderPortalToken, getShareholderPortalOverview);

export default router;
