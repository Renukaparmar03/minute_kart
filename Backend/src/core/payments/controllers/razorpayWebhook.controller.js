import crypto from 'crypto';
import { FoodOrder } from '../../../modules/food/orders/models/order.model.js';
import * as foodTransactionService from '../../../modules/food/orders/services/foodTransaction.service.js';
import { finalizeOnlinePayment, syncRazorpayQrPayment } from '../../../modules/food/orders/services/order.service.js';
import { fetchRazorpayOrder } from '../../../modules/food/orders/helpers/razorpay.helper.js';
import { creditWalletTopupFromWebhook } from '../../../modules/food/user/services/userWallet.service.js';
import { recordCashDeposit } from '../../../modules/food/delivery/services/deliveryFinance.service.js';
import { MilkPlanOrder } from '../../../modules/dudhwala/models/MilkPlanOrder.model.js';
import { MilkOrderService } from '../../../modules/dudhwala/services/MilkOrder.service.js';
import { config } from '../../../config/env.js';
import { logger } from '../../../utils/logger.js';

/**
 * Books a captured payment to whatever it was made for. This is what saves the customer when the
 * app is closed right after paying; every branch is safe to run again after the app's own verify call.
 */
async function applyCapturedPayment({ order_id: rzOrderId, id: paymentId }) {
    if (!rzOrderId) return 'no order (payment link)';

    const order = await FoodOrder.findOne({ 'payment.razorpay.orderId': rzOrderId }).select('_id orderId').lean();
    if (order) {
        const { newlyPaid } = await finalizeOnlinePayment(order._id, { paymentId });
        return `order ${order.orderId} ${newlyPaid ? 'marked paid' : 'was already paid'}`;
    }

    const milkOrder = await MilkPlanOrder.findOne({ 'payment.razorpayOrderId': rzOrderId }).select('_id').lean();
    if (milkOrder) {
        await MilkOrderService.activatePaidOrder(milkOrder._id, { razorpayPaymentId: paymentId });
        return `milk order ${milkOrder._id} activated`;
    }

    const rzOrder = await fetchRazorpayOrder(rzOrderId);
    const details = { orderId: rzOrderId, paymentId, amount: Number(rzOrder.amount) / 100 };
    if (rzOrder.notes?.type === 'wallet_topup') {
        const credited = await creditWalletTopupFromWebhook(rzOrder.notes.userId, details);
        return `wallet top-up ${credited ? 'credited' : 'was already credited'}`;
    }
    if (rzOrder.notes?.type === 'cash_deposit') {
        await recordCashDeposit(rzOrder.notes.deliveryPartnerId, details);
        return 'rider cash deposit recorded';
    }
    return null;
}

/**
 * ✅ NEW: Centralized Razorpay Webhook Handler (Core Layer)
 * Manages atomic updates for order payments and refunds across all modules.
 */
export const handleRazorpayWebhook = async (req, res) => {
    const signature = req.headers['x-razorpay-signature'];
    const secret = config.razorpayWebhookSecret;

    // 1. Verify Signature using raw body buffer
    if (!signature || !secret || !req.rawBody) {
        logger.warn('Razorpay Webhook: Missing signature or rawBody buffer.');
        return res.status(400).send('Invalid signature');
    }

    const expected = crypto
        .createHmac('sha256', secret)
        .update(req.rawBody)
        .digest('hex');

    if (expected !== signature) {
        logger.warn('Razorpay Webhook: Signature verification failed.');
        return res.status(400).send('Invalid signature');
    }

    const { event, payload } = req.body;
    logger.info(`Razorpay Webhook Received: ${event}`);

    try {
        // --- 🟢 Handle Payment Captured (Success) ---
        if (event === 'payment.captured') {
            const paymentObj = payload.payment.entity;
            const outcome = await applyCapturedPayment(paymentObj);
            if (outcome) logger.info(`Webhook [payment.captured]: ${outcome}`);
            else logger.warn(`Webhook [payment.captured]: nothing found for RZ-Order: ${paymentObj.order_id}`);
        }

        // --- 🟢 Rider's COD QR was paid ---
        if (event === 'payment_link.paid') {
            const linkId = payload.payment_link?.entity?.id;
            const order = linkId && await FoodOrder.findOne({ 'payment.qr.paymentLinkId': linkId });
            if (order) {
                await syncRazorpayQrPayment(order);
                logger.info(`Webhook [payment_link.paid]: Order ${order.orderId} (Status=${order.payment.status})`);
            }
        }

        // --- 🔴 Handle Refund Processed ---
        if (event === 'refund.processed') {
            const refundObj = payload.refund.entity;
            const rzPaymentId = refundObj.payment_id;
            const rzRefundId = refundObj.id;
            const refundAmount = refundObj.amount / 100; // to major unit

            // Sync refund fields in the order
            const order = await FoodOrder.findOneAndUpdate(
                { 
                    "payment.razorpay.paymentId": rzPaymentId,
                    "payment.refund.status": { $ne: 'processed' }
                },
                { 
                    $set: { 
                        "payment.status": 'refunded',
                        // Field by field, so who asked for the refund and why is kept.
                        "payment.refund.status": 'processed',
                        "payment.refund.amount": refundAmount,
                        "payment.refund.refundId": rzRefundId,
                        "payment.refund.processedMethod": 'gateway',
                        "payment.refund.processedAt": new Date()
                    } 
                },
                { new: true }
            );

            if (order) {
                await foodTransactionService.updateTransactionStatus(order._id, 'refunded', {
                    status: 'refunded',
                    note: 'Refund confirmed by Razorpay (refund.processed)'
                });
                logger.info(`Webhook [refund.processed]: Synced Order ${order.orderId} (Refunded)`);
            } else {
                // ✅ ADDED: Log warn if order not found for refund
                logger.warn(`Webhook [refund.processed]: Order not found or already refunded for RZ-Payment: ${rzPaymentId}`);
            }
        }

        res.status(200).json({ status: 'ok' });
    } catch (err) {
        logger.error(`Razorpay Webhook Logic Error: ${err.message}`);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};
