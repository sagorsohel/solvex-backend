import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";

export type PermissionAction = "view" | "create" | "edit" | "delete";

export interface AuthUserPayload {
  id: number;
  email: string;
  role: "super_admin" | "admin" | "editor" | "viewer" | string;
  name: string;
  permissions?: Record<string, { view?: boolean; create?: boolean; edit?: boolean; delete?: boolean }> | null;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUserPayload;
}

export const verifyToken = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({
      success: false,
      message: "Access token missing or invalid authorization header.",
    });
    return;
  }

  const token = authHeader.split(" ")[1];
  const secret = process.env.JWT_SECRET || "super_secret_jwt_key_solvex_2026_change_in_production";

  try {
    const decoded = jwt.verify(token, secret) as AuthUserPayload;
    req.user = decoded;
    next();
  } catch (error: any) {
    res.status(401).json({
      success: false,
      message: "Unauthorized: Invalid or expired token.",
      error: error.message,
    });
  }
};

export const requireRole = (allowedRoles: Array<string>) => {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    // Super Admin has unrestricted authority and bypasses all role restrictions
    if (req.user.role === "super_admin") {
      next();
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        success: false,
        message: "Forbidden: You do not have permission to access this resource.",
      });
      return;
    }

    next();
  };
};

const MODULE_LABELS: Record<string, string> = {
  inventory: "Inventory & Branches",
  products_settings: "Products Settings",
  sales: "Sales & Customers",
  purchases: "Purchases, Suppliers & Service Providers",
  expenses: "Expenses",
  profit_loss: "Profit & Loss",
  financial_report: "Full Accounts Report",
  balance: "Fund Balance",
  shareholders: "Shareholders",
  banks: "Banks & Loans",
  users: "Users & Access",
  products: "Products",
  services: "Services",
  projects: "Projects",
  blogs: "Blogs",
  testimonials: "Testimonials",
  inquiries: "Inquiries",
  board_members: "Board Members",
  about: "About Page",
  homepage: "Homepage",
  solar_calculator: "Solar Calculator",
  page_headers: "Page Headers",
  site_settings: "Site Settings",
  settings: "Settings",
};

// Short-TTL in-memory cache for live user permissions to avoid an extra DB round-trip
// on every single API request while still invalidating immediately on user updates.
const PERM_CACHE_TTL_MS = 30_000;
const permCache = new Map<
  number,
  { role: string; status: string; permissions: any; expiresAt: number }
>();

export const invalidateUserPermCache = (userId?: number) => {
  if (userId !== undefined) permCache.delete(Number(userId));
  else permCache.clear();
};

/**
 * Granular module-level permission middleware
 * Reads live user role/status/permissions from database (cached for 30s)
 * so permission edits apply immediately without slowing down every request.
 */
export const requirePermission = (moduleName: string, action: PermissionAction) => {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    let role = req.user.role;
    let status = "active";
    let perms = req.user.permissions;

    try {
      const uid = Number(req.user.id);
      if (uid) {
        const cached = permCache.get(uid);
        if (cached && cached.expiresAt > Date.now()) {
          role = cached.role;
          status = cached.status;
          perms = cached.permissions;
          req.user.role = role;
          req.user.permissions = perms;
        } else {
          const rows = await db
            .select({
              role: users.role,
              status: users.status,
              permissions: users.permissions,
            })
            .from(users)
            .where(eq(users.id, uid))
            .limit(1);

          if (rows && rows.length > 0) {
            role = rows[0].role;
            status = rows[0].status || "active";
            perms = (rows[0].permissions as any) || null;
            permCache.set(uid, {
              role,
              status,
              permissions: perms,
              expiresAt: Date.now() + PERM_CACHE_TTL_MS,
            });
            req.user.role = role;
            req.user.permissions = perms;
          }
        }
      }
    } catch (_) {
      // Fallback to token payload if DB lookup temporarily unavailable
    }

    if (status === "inactive") {
      res.status(403).json({
        success: false,
        code: "ACCOUNT_INACTIVE",
        module: moduleName,
        action,
        message: "Your account is currently inactive. Please contact your Super Admin.",
      });
      return;
    }

    // Super Admin has full unrestricted access
    if (role === "super_admin") {
      next();
      return;
    }

    if (perms && typeof perms === "object") {
      const modPerm = perms[moduleName];
      if (modPerm && typeof modPerm === "object" && modPerm[action] === true) {
        next();
        return;
      }
    }

    // Legacy fallback: if user role is "admin" with no granular permissions configured
    if (role === "admin" && (!perms || Object.keys(perms).length === 0)) {
      next();
      return;
    }

    const label = MODULE_LABELS[moduleName] || moduleName.replace(/_/g, " ");
    res.status(403).json({
      success: false,
      code: "PERMISSION_DENIED",
      module: moduleName,
      action,
      message: `You do not have permission to ${action} ${label}.`,
    });
  };
};
