import express from "express";
import { authMiddleware } from "../../../../core/auth/auth.middleware.js";
import { requireRoles } from "../../../../core/roles/role.middleware.js";
import { upload } from "../../../../middleware/upload.js";
import {
  adjustSellerStockController,
  approveSellerReturnController,
  createSellerProductController,
  deleteSellerProductController,
  getSellerCategoryTreeController,
  getSellerEarningsController,
  getSellerNotificationsController,
  getSellerOrdersController,
  getSellerProductByIdController,
  getSellerProductsController,
  getSellerProfileController,
  getSellerReturnsController,
  getSellerStatsController,
  getSellerStockHistoryController,
  markAllSellerNotificationsReadController,
  markSellerNotificationReadController,
  rejectSellerReturnController,
  resendSellerOrderDispatchController,
  requestSellerOtpController,
  requestSellerWithdrawalController,
  updateSellerOrderStatusController,
  updateSellerProductController,
  updateSellerProfileController,
  verifySellerOtpController,
  testSellerPushController,
  getSellerCouponsController,
  createSellerCouponController,
  toggleSellerCouponController,
  deleteSellerCouponController,
} from "../controllers/seller.controller.js";

import { listManagers } from "../../../common/controllers/manager.controller.js";

import { listSellerSupportVideos } from "../../../common/controllers/supportVideo.controller.js";
const router = express.Router();
const sellerOnly = [authMiddleware, requireRoles("SELLER")];
const productUpload = upload.fields([
  { name: "mainImage", maxCount: 1 },
  { name: "galleryImages", maxCount: 8 },
]);
const sellerProfileUpload = upload.fields([
  { name: "profileImage", maxCount: 1 },
  { name: "upiQrImage", maxCount: 1 },
  { name: "shopLicenseImage", maxCount: 1 },
]);

router.post("/auth/request-otp", requestSellerOtpController);
router.post("/auth/verify-otp", verifySellerOtpController);

router.get("/managers", ...sellerOnly, listManagers);
router.get("/support-videos", ...sellerOnly, listSellerSupportVideos);
router.get("/categories/tree", ...sellerOnly, getSellerCategoryTreeController);

router.get("/products", ...sellerOnly, getSellerProductsController);
router.get("/products/:productId", ...sellerOnly, getSellerProductByIdController);
router.post("/products", ...sellerOnly, productUpload, createSellerProductController);
router.put(
  "/products/:productId",
  ...sellerOnly,
  productUpload,
  updateSellerProductController,
);
router.delete("/products/:productId", ...sellerOnly, deleteSellerProductController);

router.get("/stock-history", ...sellerOnly, getSellerStockHistoryController);
router.post("/stock-adjustments", ...sellerOnly, adjustSellerStockController);

router.get("/profile", ...sellerOnly, getSellerProfileController);
router.put(
  "/profile",
  ...sellerOnly,
  sellerProfileUpload,
  updateSellerProfileController,
);
router.post("/profile/test-push", ...sellerOnly, testSellerPushController);

router.get("/notifications", ...sellerOnly, getSellerNotificationsController);
router.put(
  "/notifications/mark-all-read",
  ...sellerOnly,
  markAllSellerNotificationsReadController,
);
router.put(
  "/notifications/:notificationId/read",
  ...sellerOnly,
  markSellerNotificationReadController,
);

router.get("/orders", ...sellerOnly, getSellerOrdersController);
router.put("/orders/:orderId/status", ...sellerOnly, updateSellerOrderStatusController);
router.post("/orders/:orderId/resend-dispatch", ...sellerOnly, resendSellerOrderDispatchController);

router.get("/returns", ...sellerOnly, getSellerReturnsController);
router.put("/returns/:orderId/approve", ...sellerOnly, approveSellerReturnController);
router.put("/returns/:orderId/reject", ...sellerOnly, rejectSellerReturnController);

router.get("/earnings", ...sellerOnly, getSellerEarningsController);
router.post("/withdrawals", ...sellerOnly, requestSellerWithdrawalController);
router.get("/stats", ...sellerOnly, getSellerStatsController);

router.get("/coupons", ...sellerOnly, getSellerCouponsController);
router.post("/coupons", ...sellerOnly, createSellerCouponController);
router.put("/coupons/:couponId/toggle", ...sellerOnly, toggleSellerCouponController);
router.delete("/coupons/:couponId", ...sellerOnly, deleteSellerCouponController);

export default router;
