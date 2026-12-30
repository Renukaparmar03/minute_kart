import React, { Suspense, useEffect, useState } from "react";
import { Routes, Route, Navigate } from "react-router-dom";
import DashboardLayout from "@shared/layout/DashboardLayout";
import { useAuth } from "@core/context/AuthContext";
import Orders from "../pages/Orders";
import {
  HiOutlineSquares2X2,
  HiOutlineCube,
  HiOutlineCurrencyDollar,
  HiOutlineUser,
  HiOutlineTruck,
  HiOutlineArchiveBox,
  HiOutlineChartBarSquare,
  HiOutlineCreditCard,
  HiOutlineMapPin,
} from "react-icons/hi2";

const ManagerDetails = React.lazy(() => import("../pages/ManagerDetails"));
const SupportVideosPage = React.lazy(() => import("../pages/SupportVideosPage"));
const Dashboard = React.lazy(() => import("../pages/Dashboard"));
const ProductManagement = React.lazy(
  () => import("../pages/ProductManagement"),
);
const StockManagement = React.lazy(() => import("../pages/StockManagement"));
const AddProduct = React.lazy(() => import("../pages/AddProduct"));
const Returns = React.lazy(() => import("../pages/Returns"));
const QuickReturns = React.lazy(() => import("../../quickCommerce/seller/pages/ReturnManagement"));
const QuickReturnDetails = React.lazy(() => import("../../quickCommerce/seller/pages/ReturnDetails"));
const Earnings = React.lazy(() => import("../pages/Earnings"));
const Analytics = React.lazy(() => import("../pages/Analytics"));
const Transactions = React.lazy(() => import("../pages/Transactions"));
const DeliveryTracking = React.lazy(() => import("../pages/DeliveryTracking"));
const Profile = React.lazy(() => import("../pages/Profile"));
const Withdrawals = React.lazy(() => import("../pages/Withdrawals"));
const Onboarding = React.lazy(() => import("../pages/Onboarding"));
const PendingApproval = React.lazy(() => import("../pages/PendingApproval"));
const Explore = React.lazy(() => import("../pages/Explore"));
const OffersAndCoupons = React.lazy(() => import("../pages/OffersAndCoupons"));

export const navItems = [
  { label: "Dashboard", path: "/seller", icon: HiOutlineSquares2X2, end: true },
  { label: "Products", path: "/seller/products", icon: HiOutlineCube },
  { label: "Stock", path: "/seller/inventory", icon: HiOutlineArchiveBox },
  { label: "Orders", path: "/seller/orders", icon: HiOutlineTruck },
  { label: "Offers & Coupons", path: "/seller/coupons", icon: HiOutlineCurrencyDollar },
  { label: "Returns", path: "/seller/returns", icon: HiOutlineArchiveBox },
  { label: "Track Orders", path: "/seller/tracking", icon: HiOutlineMapPin },
  {
    label: "Sales Reports",
    path: "/seller/analytics",
    icon: HiOutlineChartBarSquare,
  },
  {
    label: "Money Request",
    path: "/seller/withdrawals",
    icon: HiOutlineCurrencyDollar,
  },
  {
    label: "Payment History",
    path: "/seller/transactions",
    icon: HiOutlineCreditCard,
  },
  {
    label: "Earnings",
    path: "/seller/earnings",
    icon: HiOutlineCurrencyDollar,
  },
  { label: "Profile", path: "/seller/profile", icon: HiOutlineUser },
];

const Loader = () => (
  <div className="flex min-h-[50vh] items-center justify-center font-black text-slate-600">
    Loading seller workspace...
  </div>
);

const SellerWorkspace = () => (
  <DashboardLayout navItems={navItems} title="Seller Panel">
    <Routes>
      <Route index element={<Dashboard />} />
      <Route path="products" element={<ProductManagement />} />
      <Route path="products/add" element={<AddProduct />} />
      <Route path="inventory" element={<StockManagement />} />
      <Route path="orders" element={<Orders />} />
      <Route path="coupons" element={<OffersAndCoupons />} />
      <Route path="offers" element={<OffersAndCoupons />} />
      <Route path="returns" element={<QuickReturns />} />
      <Route path="quick-commerce/returns" element={<QuickReturns />} />
      <Route path="quick-commerce/returns/:id" element={<QuickReturnDetails />} />
      <Route path="tracking" element={<DeliveryTracking />} />
      <Route path="analytics" element={<Analytics />} />
      <Route path="transactions" element={<Transactions />} />
      <Route path="earnings" element={<Earnings />} />
      <Route path="withdrawals" element={<Withdrawals />} />
      <Route path="profile" element={<Profile />} />
      <Route path="explore" element={<Explore />} />
      <Route path="support" element={<SupportVideosPage />} />
      <Route path="manager-details" element={<ManagerDetails />} />
      <Route path="*" element={<Navigate to="/seller" replace />} />
    </Routes>
  </DashboardLayout>
);

const SellerAccessRouter = () => {
  const { user, refreshUser } = useAuth();
  const [isChecking, setIsChecking] = useState(!user);

  useEffect(() => {
    let alive = true;

    const bootstrap = async () => {
      if (user) {
        setIsChecking(false);
        return;
      }

      try {
        await refreshUser();
      } finally {
        if (alive) setIsChecking(false);
      }
    };

    bootstrap();

    return () => {
      alive = false;
    };
  }, [refreshUser, user]);

  if (isChecking) {
    return <Loader />;
  }

  if (!user) {
    return <Loader />;
  }

  const approved =
    user.approved !== false &&
    (!user.approvalStatus || user.approvalStatus === "approved");
  const onboardingSubmitted = user.onboardingSubmitted === true;
  const requiresOnboarding =
    !approved && (!onboardingSubmitted || user.approvalStatus === "draft");

  return (
    <Routes>
      <Route
        path="onboarding"
        element={
          approved ? <Navigate to="/seller" replace /> : <Onboarding />
        }
      />
      <Route
        path="pending"
        element={
          approved ? (
            <Navigate to="/seller" replace />
          ) : onboardingSubmitted ? (
            <PendingApproval />
          ) : (
            <Navigate to="/seller/onboarding" replace />
          )
        }
      />
      <Route
        path="*"
        element={
          requiresOnboarding ? (
            <Navigate to="/seller/onboarding" replace />
          ) : !approved && onboardingSubmitted ? (
            <Navigate to="/seller/pending" replace />
          ) : (
            <SellerWorkspace />
          )
        }
      />
    </Routes>
  );
};

const SellerRoutes = () => (
  <Suspense fallback={<Loader />}>
    <SellerAccessRouter />
  </Suspense>
);

export default SellerRoutes;
