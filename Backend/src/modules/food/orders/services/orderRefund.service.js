import { FoodOrder } from '../models/order.model.js';
import * as foodTransactionService from './foodTransaction.service.js';
import { cancelPaymentLink, initiateRazorpayRefund } from '../helpers/razorpay.helper.js';
import { refundWalletBalance } from '../../user/services/userWallet.service.js';
import { logger } from '../../../../utils/logger.js';

export const ONLINE_PAYMENT_METHODS = ['razorpay', 'razorpay_qr'];
const CANCELLED_STATUSES = ['cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'];
// A refund left in 'processing' for this long was interrupted (e.g. server restart) and may be retried.
const STALE_REFUND_MS = 10 * 60 * 1000;

async function recordLedger(orderId, kind, details) {
  try {
    await foodTransactionService.updateTransactionStatus(orderId, kind, details);
  } catch (err) {
    logger.error(`Ledger update '${kind}' failed for order ${orderId}: ${err?.message || err}`);
  }
}

/**
 * Refunds a cancelled order that was paid online. The refund is claimed atomically first, so
 * parallel calls (double click, webhook + app) can never send the money back twice.
 */
export async function refundOnlineOrder(
  orderId,
  { amount, destination = 'gateway', role = 'SYSTEM', roleId, note = '' } = {},
) {
  const order = await FoodOrder.findOneAndUpdate(
    {
      _id: orderId,
      orderStatus: { $in: CANCELLED_STATUSES },
      'payment.method': { $in: ONLINE_PAYMENT_METHODS },
      'payment.status': 'paid',
      $or: [
        { 'payment.refund.status': { $nin: ['processing', 'processed'] } },
        {
          'payment.refund.status': 'processing',
          'payment.refund.processingAt': { $lt: new Date(Date.now() - STALE_REFUND_MS) },
        },
      ],
    },
    { $set: { 'payment.refund.status': 'processing', 'payment.refund.processingAt': new Date() } },
    { new: true },
  ).lean();
  if (!order) {
    return { success: false, claimed: false, error: 'Refund is already processed or in progress for this order' };
  }

  const refundAmount = Number(amount ?? order.pricing?.total ?? 0);
  let result;
  try {
    if (destination === 'wallet') {
      await refundWalletBalance(
        order.userId,
        refundAmount,
        `Refund for order #${order.orderId}`,
        { orderId: String(order._id), orderReadableId: String(order.orderId || '') },
        { oncePerOrder: true },
      );
      result = { success: true, refundId: `wallet_refund_${order._id}` };
    } else if (!order.payment?.razorpay?.paymentId) {
      result = { success: false, error: 'Original payment reference not found for this online order' };
    } else {
      result = await initiateRazorpayRefund(order.payment.razorpay.paymentId, refundAmount);
    }
  } catch (err) {
    result = { success: false, error: err?.message || 'Refund failed' };
  }

  const previous = order.payment?.refund || {};
  await FoodOrder.updateOne(
    { _id: order._id },
    {
      $set: {
        ...(result.success ? { 'payment.status': 'refunded' } : {}),
        'payment.refund.status': result.success ? 'processed' : 'failed',
        'payment.refund.amount': refundAmount,
        'payment.refund.processedMethod': destination,
        'payment.refund.requestedMethod': previous.requestedMethod || destination,
        'payment.refund.requestedAt': previous.requestedAt || new Date(),
        ...(result.success
          ? { 'payment.refund.refundId': result.refundId || '', 'payment.refund.processedAt': new Date() }
          : {}),
      },
      $unset: { 'payment.refund.processingAt': '' },
    },
  );

  if (result.success) {
    await recordLedger(order._id, 'refunded', {
      status: 'refunded',
      note: note || `Refund of ₹${refundAmount.toFixed(2)} processed`,
      recordedByRole: role,
      recordedById: roleId,
    });
  } else {
    logger.error(`Refund failed for order ${order.orderId}: ${result.error}`);
  }
  return { ...result, claimed: true, amount: refundAmount };
}

/**
 * Brings the payment side in line after an order was cancelled. Every write is conditional on the
 * current payment state, so a payment landing at the same moment is never overwritten.
 */
export async function settleCancelledPayment(
  orderId,
  { autoRefund = false, requestedMethod = 'gateway', requestedByUser = false, reason = '', role = 'SYSTEM', roleId, kind } = {},
) {
  const ledgerKind = kind || 'cancelled';
  const order = await FoodOrder.findById(orderId).lean();
  if (!order) return null;

  // Unpaid (COD, or online never completed): nothing to give back.
  const closed = await FoodOrder.updateOne(
    { _id: order._id, 'payment.status': { $nin: ['paid', 'refunded'] } },
    { $set: { 'payment.status': 'cancelled' } },
  );
  if (closed.modifiedCount) {
    const linkId = order.payment?.qr?.paymentLinkId;
    if (linkId) await cancelPaymentLink(linkId);
    await recordLedger(order._id, ledgerKind, {
      status: 'failed', note: reason || 'Order cancelled', recordedByRole: role, recordedById: roleId,
    });
    return FoodOrder.findById(orderId);
  }

  if (ONLINE_PAYMENT_METHODS.includes(order.payment?.method)) {
    await FoodOrder.updateOne(
      {
        _id: order._id,
        'payment.status': 'paid',
        'payment.refund.status': { $nin: ['pending', 'processing', 'processed'] },
      },
      {
        $set: {
          'payment.refund.status': 'pending',
          'payment.refund.amount': Number(order.pricing?.total || 0),
          'payment.refund.requestedMethod': requestedMethod,
          'payment.refund.requestedAt': new Date(),
          'payment.refund.requestedByUser': requestedByUser,
          'payment.refund.reason': reason,
        },
      },
    );
    await recordLedger(order._id, ledgerKind, {
      note: reason || 'Order cancelled, refund pending', recordedByRole: role, recordedById: roleId,
    });
    if (autoRefund) await refundOnlineOrder(order._id, { destination: requestedMethod, role, roleId });
  } else if (order.payment?.status === 'refunded') {
    // Wallet orders are credited back by the order model's post-save hook.
    await recordLedger(order._id, ledgerKind, {
      status: 'refunded', note: reason || 'Order cancelled, wallet refunded', recordedByRole: role, recordedById: roleId,
    });
  }
  return FoodOrder.findById(orderId);
}
