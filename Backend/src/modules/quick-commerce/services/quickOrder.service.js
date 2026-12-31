import mongoose from 'mongoose';
import { logger } from '../../../utils/logger.js';
import { getIO, rooms } from '../../../config/socket.js';
import { Seller } from '../seller/models/seller.model.js';
import { SellerOrder } from '../seller/models/sellerOrder.model.js';
import { SellerTransaction } from '../seller/models/sellerTransaction.model.js';
import { QuickOrder } from '../models/order.model.js';
import { FoodDeliveryPartner } from '../../food/delivery/models/deliveryPartner.model.js';
import {
  notifyOwnerSafely,
  notifyOwnersSafely,
  buildDeliverySocketPayload,
  enqueueOrderEvent,
  isStatusAdvance,
  haversineKm,
} from '../../food/orders/services/order.helpers.js';
import { tryAutoAssign } from '../../food/orders/services/order-dispatch.service.js';
import { settleCancelledPayment } from '../../food/orders/services/orderRefund.service.js';
import { ValidationError, NotFoundError } from '../../../core/auth/errors.js';
import { emitQuickCommerceStatusUpdate } from './quickStatusRealtime.service.js';

/**
 * Status mapping from SellerOrder to Parent QuickOrder (FoodOrder)
 */
const SELLER_TO_PARENT_STATUS_MAP = {
  pending: "placed",
  confirmed: "confirmed",
  packed: "preparing",
  ready_for_pickup: "ready_for_pickup",
  out_for_delivery: "picked_up",
  delivered: "delivered",
  cancelled: "cancelled_by_restaurant",
};

/**
 * Workflow status mapping for parent order
 */
const SELLER_TO_WORKFLOW_MAP = {
  pending: "SELLER_PENDING",
  confirmed: "SELLER_ACCEPTED",
  packed: "PICKUP_READY", // Or stay in SELLER_ACCEPTED until ready
  ready_for_pickup: "PICKUP_READY",
  out_for_delivery: "OUT_FOR_DELIVERY",
  delivered: "DELIVERED",
  cancelled: "CANCELLED",
};

/** How far a seller has come; a step may not go backwards. */
const SELLER_STATUS_RANK = { pending: 1, confirmed: 2, packed: 3, ready_for_pickup: 4 };

const findParentOrder = (sellerOrder) =>
  sellerOrder.parentOrderId
    ? QuickOrder.findById(sellerOrder.parentOrderId)
    : QuickOrder.findOne({ orderType: { $in: ['quick', 'mixed'] }, orderId: sellerOrder.orderId });

/** Throws when the seller may no longer (or not yet) act on the order. */
const assertSellerCanUpdate = (sellerOrder, parentOrder, nextStatus) => {
  const parentStatus = String(parentOrder?.orderStatus || '');
  if (sellerOrder.status === 'cancelled' || parentStatus.startsWith('cancelled')) {
    throw new ValidationError('This order has been cancelled');
  }
  if (['out_for_delivery', 'delivered'].includes(sellerOrder.status) || ['picked_up', 'delivered'].includes(parentStatus)) {
    throw new ValidationError('This order is already with the delivery partner');
  }
  const awaitingPayment =
    sellerOrder.status === 'created' ||
    (parentOrder?.payment?.method === 'razorpay' && parentOrder.payment.status !== 'paid');
  if (awaitingPayment) {
    throw new ValidationError('The customer has not completed the online payment yet');
  }
  if (nextStatus === 'cancelled') return;
  if (!SELLER_STATUS_RANK[nextStatus]) throw new ValidationError('Invalid order status');
  if (SELLER_STATUS_RANK[nextStatus] < (SELLER_STATUS_RANK[sellerOrder.status] || 0)) {
    throw new ValidationError(`Order is already ${String(sellerOrder.status).replace(/_/g, ' ')}`);
  }
};

/**
 * Applies a seller's step to the parent order. Conditional on the status that was read, so it can
 * never overwrite a cancellation (or another seller's step) that happens at the same moment.
 */
const updateParentStatus = async (parentOrder, sellerId, nextStatus) => {
  let current = parentOrder;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const from = current.orderStatus;
    const target = SELLER_TO_PARENT_STATUS_MAP[nextStatus];
    const to = isStatusAdvance(from, target) ? target : from;
    const updated = await QuickOrder.findOneAndUpdate(
      { _id: current._id, orderStatus: from },
      {
        $set: { orderStatus: to },
        $push: {
          statusHistory: {
            at: new Date(),
            byRole: 'SELLER',
            byId: sellerId,
            from,
            to,
            note: current.orderType === 'mixed'
              ? `Seller updated mixed-order leg to ${nextStatus}`
              : `Seller updated status to ${nextStatus}`,
          },
        },
      },
      { new: true },
    );
    if (updated) return updated;
    current = await QuickOrder.findById(current._id);
    if (!current || String(current.orderStatus).startsWith('cancelled')) {
      throw new ValidationError('This order has been cancelled');
    }
    if (['picked_up', 'delivered'].includes(current.orderStatus)) {
      throw new ValidationError('This order is already with the delivery partner');
    }
  }
  throw new ValidationError('This order was just updated. Please refresh and try again.');
};

/**
 * Main service for Quick Commerce Order lifecycle
 */
export const updateSellerOrderStatus = async (sellerOrderId, sellerId, nextStatus) => {
  const isId = mongoose.Types.ObjectId.isValid(sellerOrderId);
  let sellerOrder = await SellerOrder.findOne({
    sellerId,
    $or: [
      ...(isId ? [{ _id: sellerOrderId }] : []),
      { orderId: sellerOrderId }
    ]
  });
  if (!sellerOrder) throw new NotFoundError('Seller order not found');
  if (sellerOrder.status === nextStatus) return sellerOrder;

  let parentOrder = await findParentOrder(sellerOrder);
  assertSellerCanUpdate(sellerOrder, parentOrder, nextStatus);

  // 1. Parent order first: it decides whether the step is still allowed.
  if (parentOrder) {
    parentOrder = await updateParentStatus(parentOrder, sellerId, nextStatus);
    if (nextStatus === 'cancelled') {
      // Fires the model hooks that give wallet money and stock back.
      await parentOrder.save({ validateModifiedOnly: true });
      parentOrder = (await settleCancelledPayment(parentOrder._id, {
        autoRefund: true,
        reason: 'Order cancelled by seller',
        role: 'SELLER',
        roleId: sellerId,
        kind: 'cancelled_by_restaurant',
      })) || parentOrder;
      // The whole order is off, so other sellers must not keep packing their part.
      await SellerOrder.updateMany(
        { parentOrderId: parentOrder._id, status: { $nin: ['cancelled', 'delivered'] } },
        { $set: { status: 'cancelled', workflowStatus: 'CANCELLED' } },
      );
    }
  }

  // 2. This seller's leg
  sellerOrder = (await SellerOrder.findOneAndUpdate(
    { _id: sellerOrder._id, ...(nextStatus === 'cancelled' ? {} : { status: { $nin: ['cancelled', 'delivered', 'out_for_delivery'] } }) },
    { $set: { status: nextStatus, workflowStatus: SELLER_TO_WORKFLOW_MAP[nextStatus] || sellerOrder.workflowStatus } },
    { new: true },
  )) || await SellerOrder.findById(sellerOrder._id);

  if (parentOrder) {
    const isAcceptedStatus = ['confirmed', 'packed', 'ready_for_pickup'].includes(nextStatus);
    const isDispatchUnassigned = !parentOrder.dispatch?.status || parentOrder.dispatch.status === 'unassigned';

    // If confirmed or beyond -> trigger dispatch if not already assigned
    if (isAcceptedStatus && isDispatchUnassigned) {
      logger.info(`[QuickDispatch] Triggering dispatch for order ${parentOrder.orderId} (Status: ${nextStatus})`);
      void triggerQuickOrderDispatch(parentOrder._id, sellerId).catch(err =>
        logger.error(`[QuickDispatch] Trigger failed: ${err.message}`)
      );
    }

    // If ready_for_pickup -> ping rider (sockets may run in another process, then io is null here)
    const assignedId = parentOrder.dispatch?.deliveryPartnerId;
    const io = getIO();
    if (nextStatus === 'ready_for_pickup' && assignedId && io) {
      const seller = await Seller.findById(sellerId).select('shopName name profileImage location phone').lean();
      io.to(rooms.delivery(assignedId)).emit('order_ready', buildDeliverySocketPayload(parentOrder, seller));
    }
    if (nextStatus === 'cancelled' && assignedId) {
      await notifyOwnerSafely(
        { ownerType: 'DELIVERY_PARTNER', ownerId: assignedId },
        {
          title: 'Order Cancelled ❌',
          body: `Order #${parentOrder.orderId} was cancelled by the store. Please stop your current task.`,
          data: { type: 'order_status_update', orderId: parentOrder.orderId, orderMongoId: parentOrder._id.toString() }
        }
      );
    }

    // Emit Socket Updates
    void emitQuickCommerceStatusUpdate(parentOrder, {
      sellerId,
      sellerStatus: sellerOrder.status,
      sellerWorkflowStatus: sellerOrder.workflowStatus,
    });

    // FCM Notification to User
    await notifyOwnerSafely(
      { ownerType: 'USER', ownerId: parentOrder.userId },
      {
        title: `Order Update: ${nextStatus.replace(/_/g, ' ')}`,
        body: `Your order #${parentOrder.orderId} from ${sellerOrder.items?.[0]?.name || 'the store'} is now ${nextStatus.replace(/_/g, ' ')}.`,
        sound: nextStatus === 'confirmed',
        data: {
          ...(nextStatus === 'confirmed' ? { orderSound: 'restaurant' } : {}),
          type: 'order_status_update',
          orderId: parentOrder.orderId,
          orderMongoId: parentOrder._id.toString(),
        }
      }
    );
  }

  return sellerOrder;
};

export const syncSellerOrderFromDelivery = async (parentOrderId, deliveryStatus) => {
  const nextSellerStatus = deliveryStatus === 'picked_up' ? 'out_for_delivery' : (deliveryStatus === 'delivered' ? 'delivered' : null);
  if (!nextSellerStatus) return;

  const deliveredStamp = nextSellerStatus === 'delivered' ? new Date() : null;

  const parent = await QuickOrder.findById(parentOrderId).select('_id orderId').lean();
  if (!parent) return;

  // Backward compatibility: older quick seller orders were created without parentOrderId.
  // Sync by parentOrderId (new) OR by orderId (old), and backfill parentOrderId where missing.
  const syncResults = await Promise.all([
    SellerOrder.find({
      $or: [
        { parentOrderId },
        { orderId: parent.orderId, $or: [{ parentOrderId: null }, { parentOrderId: { $exists: false } }] }
      ],
      status: { $ne: 'cancelled' },
    }),
    SellerOrder.updateMany(
      { parentOrderId, status: { $ne: 'cancelled' } },
      {
        $set: {
          status: nextSellerStatus,
          workflowStatus: SELLER_TO_WORKFLOW_MAP[nextSellerStatus],
          ...(deliveredStamp ? { deliveredAt: deliveredStamp } : {}),
        },
      },
    ),
    SellerOrder.updateMany(
      { orderId: parent.orderId, status: { $ne: 'cancelled' }, $or: [{ parentOrderId: null }, { parentOrderId: { $exists: false } }] },
      {
        $set: {
          parentOrderId: parent._id,
          status: nextSellerStatus,
          workflowStatus: SELLER_TO_WORKFLOW_MAP[nextSellerStatus],
          ...(deliveredStamp ? { deliveredAt: deliveredStamp } : {}),
        },
      },
    ),
  ]);

  // If delivered -> Ensure earnings are credited for each affected seller leg
  if (nextSellerStatus === 'delivered') {
    const affectedSellerOrders = syncResults[0] || [];
    for (const so of affectedSellerOrders) {
      const receivableRaw =
        Number(so?.pricing?.receivable) ||
        Math.max(
          0,
          Number(so?.pricing?.subtotal || 0) - Number(so?.pricing?.commission || 0),
        );
      const receivable = Number.isFinite(receivableRaw) ? Math.max(0, receivableRaw) : 0;

      if (receivable > 0) {
        try {
          await SellerTransaction.findOneAndUpdate(
            { sellerId: so.sellerId, type: 'Order Payment', orderId: so.orderId },
            {
              $set: {
                amount: receivable,
                status: 'Settled',
                reference: so.orderId,
                customer: so?.customer?.name || 'Customer',
              },
              $setOnInsert: {
                sellerId: so.sellerId,
                type: 'Order Payment',
                orderId: so.orderId,
                reason: '',
              },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true },
          );
        } catch (err) {
          logger.error(
            `[QuickEarningsSync] Failed to upsert seller transaction for ${so.orderId}: ${err?.message || err}`,
          );
        }
      }
    }
  }
};

export const triggerQuickOrderDispatch = async (parentOrderId, sellerId) => {
  try {
    logger.info(`[QuickDispatch] Delegating dispatch for order ${parentOrderId} to unified engine`);
    await tryAutoAssign(parentOrderId, { attempt: 1, quickSellerId: sellerId });
  } catch (error) {
    logger.error(`[QuickDispatch] Delegation failed for order ${parentOrderId}: ${error.message}`);
  }
};

export const getSellerLocation = (seller) => {
  if (Array.isArray(seller?.location?.coordinates) && seller.location.coordinates.length === 2) {
    return { lat: Number(seller.location.coordinates[1]), lng: Number(seller.location.coordinates[0]) };
  }
  if (Number.isFinite(Number(seller?.location?.latitude)) && Number.isFinite(Number(seller?.location?.longitude))) {
    return { lat: Number(seller.location.latitude), lng: Number(seller.location.longitude) };
  }
  return null;
};

export const getOrderAddressPoint = (order) => {
  // FoodOrder/QuickOrder schema uses deliveryAddress.location.coordinates [lng, lat]
  if (order?.deliveryAddress?.location?.coordinates?.length === 2) {
    const [lng, lat] = order.deliveryAddress.location.coordinates;
    return { lat, lng };
  }
  // Fallback for address.location.lat/lng
  const lat = Number(order?.address?.location?.lat || order?.location?.lat);
  const lng = Number(order?.address?.location?.lng || order?.location?.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    return { lat, lng };
  }
  return null;
};

export const listNearbyOnlineDeliveryPartnersByCoords = async (origin, { maxKm = 15, limit = 10 } = {}) => {
  if (!origin?.lat || !origin?.lng) return [];

  const onlinePartners = await FoodDeliveryPartner.find({
    availabilityStatus: "online",
    status: { $in: process.env.NODE_ENV === "production" ? ["approved"] : ["approved", "pending"] },
  })
    .select("_id name phone status lastLat lastLng")
    .lean();
  const STALE_GPS_MS = 10 * 60 * 1000;
  const scored = onlinePartners
    .map((partner) => {
      const lat = Number(partner.lastLat);
      const lng = Number(partner.lastLng);
      // Fallback: if lastLocationAt is missing, assume it's fresh if we have coordinates (or check if coordinates exist)
      const isStale = partner.lastLocationAt && Date.now() - new Date(partner.lastLocationAt).getTime() > STALE_GPS_MS;

      if (!Number.isFinite(lat) || !Number.isFinite(lng) || isStale) {
        return {
          partnerId: partner._id,
          distanceKm: null,
          score: Number.MAX_SAFE_INTEGER,
          name: partner.name || "Delivery Partner",
          phone: partner.phone || "",
        };
      }

      const d = haversineKm(origin.lat, origin.lng, lat, lng);
      return {
        partnerId: partner._id,
        distanceKm: d,
        score: d,
        name: partner.name || "Delivery Partner",
        phone: partner.phone || "",
      };
    })
    .filter((p) => p.distanceKm !== null && p.distanceKm <= maxKm)
    .sort((a, b) => a.score - b.score);

  return scored.slice(0, limit);
};
