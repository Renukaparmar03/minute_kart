import express from 'express';
import mongoose from 'mongoose';
import { requireAdmin } from '../auth/auth.middleware.js';
import { FoodOrder } from '../../modules/food/orders/models/order.model.js';
import { sendError } from '../../utils/response.js';
import {
    getPaymentHistoryController,
    getOrderTransactionsController,
    getUserWalletBalanceController,
    getUserWalletTransactionsController,
    getRestaurantWalletController,
    getDeliveryWalletController,
    getAdminWalletController,
    getAdminFinanceSummaryController,
    listSettlementsController,
    createSettlementController,
    processSettlementController,
    listRefundsController,
    getRefundsByOrderController
} from './payment.controller.js';

const router = express.Router();

const isAdmin = (req) => ['ADMIN', 'SUB_ADMIN'].includes(req.user?.role);

/** A wallet can be read by its owner or an admin. */
const requireOwner = (role, param) => (req, res, next) => {
    if (isAdmin(req) || (req.user?.role === role && String(req.user.userId) === String(req.params[param]))) return next();
    return sendError(res, 403, 'You can only view your own wallet');
};

/** Order payments can be read by the people involved in the order or an admin. */
const requireOrderParty = async (req, res, next) => {
    try {
        if (isAdmin(req)) return next();
        const { orderId } = req.params;
        const order = mongoose.isValidObjectId(orderId)
            ? await FoodOrder.findById(orderId).select('userId restaurantId dispatch.deliveryPartnerId').lean()
            : null;
        const owner = {
            USER: order?.userId,
            RESTAURANT: order?.restaurantId,
            DELIVERY_PARTNER: order?.dispatch?.deliveryPartnerId
        }[req.user?.role];
        if (owner && String(owner) === String(req.user.userId)) return next();
        return sendError(res, 403, 'You cannot view this order');
    } catch (err) {
        return next(err);
    }
};

// ─── Payment history for an order (user sees their payment trail) ───
router.get('/orders/:orderId/payments', requireOrderParty, getPaymentHistoryController);
router.get('/orders/:orderId/transactions', requireOrderParty, getOrderTransactionsController);
router.get('/orders/:orderId/refunds', requireOrderParty, getRefundsByOrderController);

// ─── User wallet (new transaction-based endpoints) ───
router.get('/wallet/balance', getUserWalletBalanceController);
router.get('/wallet/transactions', getUserWalletTransactionsController);

// ─── Restaurant wallet ───
router.get('/restaurant/:restaurantId/wallet', requireOwner('RESTAURANT', 'restaurantId'), getRestaurantWalletController);

// ─── Delivery partner wallet ───
router.get('/delivery/:deliveryPartnerId/wallet', requireOwner('DELIVERY_PARTNER', 'deliveryPartnerId'), getDeliveryWalletController);

// ─── Admin / Finance ───
router.use('/admin', requireAdmin);
router.get('/admin/wallet', getAdminWalletController);
router.get('/admin/finance/summary', getAdminFinanceSummaryController);
router.get('/admin/settlements', listSettlementsController);
router.post('/admin/settlements', createSettlementController);
router.post('/admin/settlements/:id/process', processSettlementController);
router.get('/admin/refunds', listRefundsController);

export default router;
