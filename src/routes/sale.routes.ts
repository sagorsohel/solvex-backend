import { Router } from "express";
import {
  getCustomers,
  getCustomerById,
  settleCustomerDue,
  createCustomerAdvance,
  updateCustomerAdvance,
  deleteCustomerAdvance,
  createCustomer,
  updateCustomer,
  deleteCustomer,
  getSales,
  getSaleById,
  createSale,
  collectSaleDue,
  deleteSale,
} from "../controllers/sale.controller.js";
import { verifyToken, requirePermission } from "../middleware/auth.js";

export const customersRouter = Router();
customersRouter.use(verifyToken);
customersRouter.get("/", requirePermission("sales", "view"), getCustomers);
customersRouter.get("/:id", requirePermission("sales", "view"), getCustomerById);
customersRouter.post("/", requirePermission("sales", "create"), createCustomer);
customersRouter.post("/:id/settle-due", requirePermission("sales", "edit"), settleCustomerDue);
customersRouter.post("/:id/advances", requirePermission("sales", "edit"), createCustomerAdvance);
customersRouter.put("/advances/:advanceId", requirePermission("sales", "edit"), updateCustomerAdvance);
customersRouter.delete("/advances/:advanceId", requirePermission("sales", "delete"), deleteCustomerAdvance);
customersRouter.put("/:id", requirePermission("sales", "edit"), updateCustomer);
customersRouter.delete("/:id", requirePermission("sales", "delete"), deleteCustomer);

export const salesRouter = Router();
salesRouter.use(verifyToken);
salesRouter.get("/", requirePermission("sales", "view"), getSales);
salesRouter.get("/:id", requirePermission("sales", "view"), getSaleById);
salesRouter.post("/", requirePermission("sales", "create"), createSale);
salesRouter.patch("/:id/collect-due", requirePermission("sales", "edit"), collectSaleDue);
salesRouter.delete("/:id", requirePermission("sales", "delete"), deleteSale);

export default salesRouter;
