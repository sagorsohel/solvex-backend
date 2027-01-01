import express from "express";
import cors from "cors";
import * as dotenv from "dotenv";
import authRoutes from "./routes/auth.routes.js";
import userRoutes from "./routes/user.routes.js";
import dashboardRoutes from "./routes/dashboard.routes.js";
import productRoutes from "./routes/product.routes.js";
import aboutRoutes from "./routes/about.routes.js";
import boardRoutes from "./routes/board.routes.js";
import uploadRoutes, { getUploadsDir } from "./routes/upload.routes.js";
import fs from "fs";
import zlib from "zlib";
import { servicesRouter, servicesPageRouter } from "./routes/service.routes.js";
import {
  projectsRouter,
  projectCategoriesRouter,
  projectsPageRouter,
} from "./routes/project.routes.js";
import {
  sisterConcernsRouter,
  productCategoriesRouter,
  productSubCategoriesRouter,
  productTreeCategoriesRouter,
  productBrandsRouter,
  productModelsRouter,
} from "./routes/products-settings.routes.js";
import homepageRoutes from "./routes/homepage.routes.js";
import solutionsRoutes from "./routes/solutions.routes.js";
import translateRoutes from "./routes/translate.routes.js";
import blogsRouter from "./routes/blog.routes.js";
import siteSettingsRoutes from "./routes/site-settings.routes.js";
import testimonialsRouter from "./routes/testimonials.routes.js";
import pageHeaderRoutes from "./routes/page-header.routes.js";
import calculatorRouter from "./routes/calculator.routes.js";
import expenseRoutes from "./routes/expense.routes.js";
import { salesRouter, customersRouter } from "./routes/sale.routes.js";
import profitLossRoutes from "./routes/profit-loss.routes.js";
import { purchasesRouter, suppliersRouter } from "./routes/purchase.routes.js";
import purchaseReturnRoutes from "./routes/purchase-return.routes.js";
import inventoryRoutes from "./routes/inventory.routes.js";
import shareholderRoutes from "./routes/shareholder.routes.js";
import serviceProviderRoutes from "./routes/service-provider.routes.js";
import { branchesRouter, branchTransfersRouter } from "./routes/branch.routes.js";
import bankRoutes from "./routes/bank.routes.js";
import balanceRoutes from "./routes/balance.routes.js";
import financialReportRoutes from "./routes/financial-report.routes.js";
import periodClosingRoutes from "./routes/period-closing.routes.js";
import accountingSettingsRoutes from "./routes/accounting-settings.routes.js";
import assetRoutes from "./routes/asset.routes.js";
import shareholderPortalRoutes from "./routes/shareholder-portal.routes.js";
import { testDbConnection, pool } from "./db/index.js";
import { ensureProductsColumns } from "./controllers/product.controller.js";
import { ensureBlogTable } from "./controllers/blog.controller.js";
import { ensureSiteSettingsTable } from "./controllers/site-settings.controller.js";
import { ensureTestimonialsTable } from "./controllers/testimonials.controller.js";
import { ensureAboutPageColumns } from "./controllers/about.controller.js";
import { ensurePageHeadersTable } from "./controllers/page-header.controller.js";
import { ensureCalculatorTables } from "./controllers/calculator.controller.js";
import { ensureUsersColumns } from "./controllers/user.controller.js";
import { ensureAccountingSuperAdmin } from "./controllers/auth.controller.js";
import { ensureExpensesTable } from "./controllers/expense.controller.js";
import { ensureSalesTables } from "./controllers/sale.controller.js";
import { ensurePurchaseTables } from "./controllers/purchase.controller.js";
import { ensurePurchaseReturnTables } from "./controllers/purchase-return.controller.js";
import { ensureInventoryTable } from "./controllers/inventory.controller.js";
import { ensureShareholderTables } from "./controllers/shareholder.controller.js";
import { ensureServiceProviderTables } from "./controllers/service-provider.controller.js";
import { ensureBranchTables } from "./controllers/branch.controller.js";
import { ensureBankTables } from "./controllers/bank.controller.js";
import { ensureBalanceTable } from "./controllers/balance.controller.js";
import { ensurePeriodClosingTables } from "./controllers/period-closing.controller.js";
import { ensureAssetsTable } from "./controllers/asset.controller.js";
import path from "path";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Enable reverse proxy trust (Required for Hostinger / Nginx / Cloudflare SSL)
app.set("trust proxy", 1);

// CORS configuration (Accepts * or comma-separated domains from CORS_ORIGIN)
const corsOrigin = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.includes(",")
    ? process.env.CORS_ORIGIN.split(",").map((item) => item.trim())
    : process.env.CORS_ORIGIN.trim()
  : "*";

// Middleware
app.use(
  cors({
    origin: corsOrigin,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);
app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true, limit: "25mb" }));

// Built-in lightweight Gzip compression for JSON API responses (> 1KB)
// Cuts payload sizes by ~75–85% across all endpoints with zero extra packages.
app.use((req, res, next) => {
  const acceptEncoding = String(req.headers["accept-encoding"] || "");
  if (!acceptEncoding.includes("gzip") || req.method === "HEAD") {
    next();
    return;
  }
  const origJson = res.json.bind(res);
  res.json = (body: any) => {
    try {
      const payload = JSON.stringify(body);
      if (payload.length < 1024 || res.headersSent) {
        return origJson(body);
      }
      zlib.gzip(Buffer.from(payload, "utf8"), (err, compressed) => {
        if (err || res.headersSent) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(payload);
          return;
        }
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Vary", "Accept-Encoding");
        res.setHeader("Content-Length", String(compressed.length));
        res.end(compressed);
      });
      return res;
    } catch {
      return origJson(body);
    }
  };
  next();
});

// Static uploads directory - supports persistent external storage (UPLOADS_DIR)
const uploadsDir = getUploadsDir();
const localUploadsDir = path.resolve(process.cwd(), "uploads");

// Serve static uploads from persistent directory
app.use("/uploads", express.static(uploadsDir));
app.use("/api/uploads", express.static(uploadsDir));

// Fallback to local ./uploads if custom directory is configured
if (uploadsDir !== localUploadsDir) {
  app.use("/uploads", express.static(localUploadsDir));
  app.use("/api/uploads", express.static(localUploadsDir));
}

// Health & Info Endpoint
app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "Solvex Backend API",
    orm: "Drizzle ORM (MySQL)",
    auth: "JWT Authentication",
    timestamp: new Date().toISOString(),
  });
});

// API Routes
app.use("/api/auth", authRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/users", userRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/products", productRoutes);
app.use("/api/homepage", homepageRoutes);
app.use("/api/about-page", aboutRoutes);
app.use("/api/about-us", aboutRoutes);
app.use("/api/board-members", boardRoutes);
app.use("/api/board-of-directors", boardRoutes);
app.use("/api/services", servicesRouter);
app.use("/api/services-page", servicesPageRouter);
app.use("/api/projects", projectsRouter);
app.use("/api/project-categories", projectCategoriesRouter);
app.use("/api/projects-page", projectsPageRouter);
app.use("/api/testimonials", testimonialsRouter);
app.use("/api", solutionsRoutes);

// Products Settings & Sister Concerns Hierarchy Routes
app.use("/api/sister-concerns", sisterConcernsRouter);
app.use("/api/product-categories", productCategoriesRouter);
app.use("/api/product-sub-categories", productSubCategoriesRouter);
app.use("/api/product-tree-categories", productTreeCategoriesRouter);
app.use("/api/product-brands", productBrandsRouter);
app.use("/api/product-models", productModelsRouter);
app.use("/api/translate", translateRoutes);
app.use("/api/blogs", blogsRouter);
app.use("/api/site-settings", siteSettingsRoutes);
app.use("/api/page-headers", pageHeaderRoutes);
app.use("/api/calculator", calculatorRouter);
app.use("/api/expenses", expenseRoutes);
app.use("/api/sales", salesRouter);
app.use("/api/customers", customersRouter);
app.use("/api/profit-loss", profitLossRoutes);
app.use("/api/purchases", purchasesRouter);
app.use("/api/suppliers", suppliersRouter);
app.use("/api/purchase-returns", purchaseReturnRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/shareholders", shareholderRoutes);
app.use("/api/service-providers", serviceProviderRoutes);
app.use("/api/branches", branchesRouter);
app.use("/api/branch-transfers", branchTransfersRouter);
app.use("/api/banks", bankRoutes);
app.use("/api/balance", balanceRoutes);
app.use("/api/financial-report", financialReportRoutes);
app.use("/api/profit-distribution", periodClosingRoutes);
app.use("/api/accounting-settings", accountingSettingsRoutes);
app.use("/api/assets", assetRoutes);
app.use("/api/shareholder-portal", shareholderPortalRoutes);


// 404 Handler
app.use((_req, res) => {
  res.status(404).json({ success: false, message: "API endpoint not found" });
});

// Error handling middleware
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("Unhandled API Error:", err);
  res.status(500).json({ success: false, message: "Internal server error", error: err?.message });
});

const server = app.listen(PORT, async () => {
  console.log(`🚀 Solvex Backend running at http://localhost:${PORT}`);
  console.log(`📦 Health Check: http://localhost:${PORT}/api/health`);
  console.log(`📁 Uploads Storage Directory: ${uploadsDir}`);
  await testDbConnection();
  await ensureUsersColumns();
  await ensureAccountingSuperAdmin();
  await ensureProductsColumns();
  await ensureInventoryTable();
  await ensureShareholderTables();
  await ensureServiceProviderTables();
  await ensureBranchTables();
  await ensureBankTables();
  await ensureBalanceTable();
  await ensurePeriodClosingTables();
  await ensureAssetsTable();
  await ensureBlogTable();
  await ensureSiteSettingsTable();
  await ensureTestimonialsTable();
  await ensureAboutPageColumns();
  await ensurePageHeadersTable();
  await ensureCalculatorTables();
  await ensureExpensesTable();
  await ensureSalesTables();
  await ensurePurchaseTables();
  await ensurePurchaseReturnTables();

  // Sync any existing legacy images from ./uploads to persistent uploadsDir
  if (uploadsDir !== localUploadsDir && fs.existsSync(localUploadsDir)) {
    try {
      const files = fs.readdirSync(localUploadsDir);
      for (const file of files) {
        if (file === ".gitkeep") continue;
        const src = path.join(localUploadsDir, file);
        const dest = path.join(uploadsDir, file);
        if (fs.existsSync(src) && !fs.existsSync(dest)) {
          fs.copyFileSync(src, dest);
        }
      }
    } catch (e) {
      console.warn("Could not sync local uploads to persistent directory:", e);
    }
  }
});

// Graceful shutdown on reload/termination
const shutdown = async () => {
  server.close(() => {
    console.log("🛑 HTTP server closed.");
    pool.end().then(() => {
      console.log("🛑 MySQL connection pool closed.");
      process.exit(0);
    });
  });
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

export default app;
