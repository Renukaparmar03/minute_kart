// Order Service - Backend Logic
import mongoose from 'mongoose';
import { FoodOrder, FoodSettings } from '../models/order.model.js';
// import { paymentSnapshotFromOrder } from './foodOrderPayment.service.js';
import { logger } from '../../../../utils/logger.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodCustomCakeRequest } from '../../restaurant/models/customCakeRequest.model.js';
import { FoodDeliveryPartner } from '../../delivery/models/deliveryPartner.model.js';
import { FoodZone } from '../../admin/models/zone.model.js';
import { FoodFeeSettings } from '../../admin/models/feeSettings.model.js';
import { ValidationError, ForbiddenError, NotFoundError } from '../../../../core/auth/errors.js';
import { buildPaginationOptions, buildPaginatedResult } from '../../../../utils/helpers.js';
import { FoodOffer } from '../../admin/models/offer.model.js';
import { FoodOfferUsage } from '../../admin/models/offerUsage.model.js';
import { FoodDeliveryCommissionRule } from '../../admin/models/deliveryCommissionRule.model.js';
import { FoodRestaurantCommission } from '../../admin/models/restaurantCommission.model.js';
import {
  sendNotificationToOwner,
  sendNotificationToOwners,
} from "../../../../core/notifications/firebase.service.js";
import { FoodTransaction } from '../models/foodTransaction.model.js';
import { FoodSupportTicket } from '../../user/models/supportTicket.model.js';
import { Seller } from '../../../quick-commerce/seller/models/seller.model.js';
import { SellerOrder } from '../../../quick-commerce/seller/models/sellerOrder.model.js';
import {
    createRazorpayOrder,
    createPaymentLink,
    verifyPaymentSignature,
    getRazorpayKeyId,
    isRazorpayConfigured,
    fetchRazorpayPaymentLink,
    cancelPaymentLink
} from '../helpers/razorpay.helper.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { addOrderJob } from '../../../../queues/producers/order.producer.js';
import { fetchPolyline } from '../utils/googleMaps.js';
import { getFirebaseDB } from '../../../../config/firebase.js';
import { deductWalletBalance, refundWalletOrderPayment } from "../../user/services/userWallet.service.js";
import { priceOrderItems } from "./order-item-pricing.service.js";
import { reserveQuickStock, releaseQuickStock } from "../../../quick-commerce/services/quickStock.service.js";
import { checkDeliveryZone } from "./delivery-zone.service.js";
import {
  RIDER_ZONE_FIELDS,
  filterOrdersInRiderZone,
  filterRidersInSourceZone,
  getDispatchSource,
} from "./rider-zone.service.js";
import * as foodTransactionService from './foodTransaction.service.js';
import { isStatusAdvance } from './order.helpers.js';
import { ONLINE_PAYMENT_METHODS, settleCancelledPayment } from './orderRefund.service.js';
import { getSellerCommissionSnapshot } from '../../../quick-commerce/admin/services/commission.service.js';
import { syncSellerOrderFromDelivery } from '../../../quick-commerce/services/quickOrder.service.js';

const ORDER_ID_PREFIX = "FOD-";
const ORDER_ID_LENGTH = 6;
const USER_CANCEL_FULL_REFUND_WINDOW_MS = 30 * 1000;
const USER_CANCEL_EDIT_WINDOW_MS = 60 * 1000;

const SCHEDULED_ORDER_LEAD_MS = 15 * 60 * 1000;
const DISPATCH_OFFER_TIMEOUT_MS = 30 * 1000;
const noopEmitter = { to: () => noopEmitter, emit: () => true };

/**
 * Socket.IO runs in its own process (socket-server.js), so in the API process there may be no io.
 * Falling back to a no-op keeps rider dispatch and push notifications running in that case.
 */
function getSocket() {
  return getIO() || noopEmitter;
}

/**
 * Moves an order to `to` only if nobody changed its status since it was read. This decides races
 * such as "customer cancels while the restaurant accepts": exactly one of them wins.
 */
async function claimOrderStatus(order, to, { byRole, byId, note = "", set = {} }) {
  const from = order.orderStatus;
  const claimed = await FoodOrder.findOneAndUpdate(
    { _id: order._id, orderStatus: from },
    {
      $set: { ...set, orderStatus: to },
      $push: { statusHistory: { at: new Date(), byRole, byId: byId || undefined, from, to, note } },
    },
    { new: true },
  );
  if (!claimed) {
    throw new ValidationError("This order was just updated. Please refresh and try again.");
  }
  return claimed;
}

/** Atomically cancels an order; the model's post-save hooks then return wallet money and stock. */
export async function cancelOrderAtomically(order, to, details, settleOptions) {
  const claimed = await claimOrderStatus(order, to, details);
  await claimed.save({ validateModifiedOnly: true });
  return (await settleCancelledPayment(claimed._id, settleOptions)) || claimed;
}

/** Online orders only count once the money has arrived. */
function isPaymentReady(orderLike) {
  const method = String(orderLike?.payment?.method || "").toLowerCase();
  const status = String(orderLike?.payment?.status || "").toLowerCase();
  if (method === "razorpay") {
    return ["paid", "authorized", "captured", "settled"].includes(status);
  }
  return true;
}

function assertOrderIsActive(order) {
  const status = String(order.orderStatus || "");
  if (status.startsWith("cancelled")) throw new ValidationError("This order has been cancelled");
  if (status === "delivered") throw new ValidationError("Order already delivered");
}

/**
 * Fire-and-forget BullMQ enqueue for order lifecycle events.
 * Never blocks API response; failures are logged only.
 */
function enqueueOrderEvent(action, payload = {}, options = {}) {
    try {
        void addOrderJob({ action, ...payload }, options).catch((err) => {
            logger.warn(`BullMQ enqueue order event failed: ${action} - ${err?.message || err}`);
        });
    } catch (err) {
        logger.warn(`BullMQ enqueue order event failed (sync): ${action} - ${err?.message || err}`);
    }
}

function generateFourDigitDeliveryOtp() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

/** Remove secret fields before returning order JSON to delivery partner / restaurant. */
function sanitizeOrderForExternal(orderDoc) {
  const o = orderDoc?.toObject ? orderDoc.toObject() : { ...(orderDoc || {}) };
  delete o.deliveryOtp;
  const dv = o.deliveryVerification;
  if (dv && dv.dropOtp != null) {
    const d = dv.dropOtp;
    o.deliveryVerification = {
      ...dv,
      dropOtp: {
        required: Boolean(d.required),
        verified: Boolean(d.verified),
      },
    };
  }
  return o;
}

function emitDeliveryDropOtpToUser(order, plainOtp) {
  try {
    const io = getSocket();
    if (!io || !plainOtp || !order?.userId) return;
    io.to(rooms.user(order.userId)).emit("delivery_drop_otp", {
      orderMongoId: order._id?.toString?.(),
      orderId: order.orderId,
      otp: plainOtp,
      message:
        "Share this OTP with your delivery partner to hand over the order.",
    });
  } catch (e) {
    logger.warn(`emitDeliveryDropOtpToUser failed: ${e?.message || e}`);
  }
}

async function notifyOwnersSafely(targets, payload) {
  try {
    await sendNotificationToOwners(targets, payload);
  } catch (error) {
    logger.warn(`FCM notification failed: ${error?.message || error}`);
  }
}

async function notifyOwnerSafely(target, payload) {
  try {
    await sendNotificationToOwner({ ...target, payload });
  } catch (error) {
    logger.warn(`FCM notification failed: ${error?.message || error}`);
  }
}

function buildOrderIdentityFilter(orderIdOrMongoId) {
  const raw = String(orderIdOrMongoId || "").trim();
  if (!raw) return null;
  if (mongoose.isValidObjectId(raw))
    return { _id: new mongoose.Types.ObjectId(raw) };
  return { orderId: raw };
}

function generateOrderId() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < ORDER_ID_LENGTH; i++) {
    s += chars[Math.floor(Math.random() * chars.length)];
  }
  return ORDER_ID_PREFIX + s;
}

async function ensureUniqueOrderId() {
  let orderId;
  let exists = true;
  let attempts = 0;
  while (exists && attempts < 10) {
    orderId = generateOrderId();
    const found = await FoodOrder.exists({ orderId });
    exists = !!found;
    attempts++;
  }
  if (exists) throw new ValidationError("Could not generate unique order id");
  return orderId;
}

function normalizeDeliveryAddress(address) {
  if (!address || typeof address !== "object") return undefined;

  const street =
    String(address.street || "").trim() ||
    String(address.address || "").trim() ||
    String(address.formattedAddress || "").trim();
  const city =
    String(address.city || "").trim() ||
    String(address.area || "").trim();
  const state =
    String(address.state || "").trim() ||
    city;

  return {
    label: address.label || "Home",
    street,
    additionalDetails:
      String(address.additionalDetails || "").trim() ||
      String(address.area || "").trim(),
    city,
    state,
    zipCode: String(address.zipCode || address.postalCode || "").trim(),
    phone: String(address.phone || "").trim(),
    location: address.location?.coordinates
      ? { type: "Point", coordinates: address.location.coordinates }
      : undefined,
  };
}

function toGeoPoint(lat, lng) {
  if (lat == null || lng == null) return undefined;
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return undefined;
  return { type: "Point", coordinates: [b, a] };
}

function getItemType(item, fallbackOrderType = "food") {
  if (item?.type === "quick" || item?.orderType === "quick") return "quick";
  if (item?.type === "food" || item?.orderType === "food") return "food";
  return fallbackOrderType === "quick" ? "quick" : "food";
}

function buildSourceIdForItem(item, itemType) {
  if (item?.sourceId) return String(item.sourceId);
  if (itemType === "quick") {
    return String(
      item?.quickStoreId ||
        item?.storeId ||
        item?.sellerId ||
        item?.restaurantId ||
        "quick-commerce",
    );
  }
  return String(item?.restaurantId || item?.sourceRestaurantId || "");
}

function normalizeOrderItems(items = [], fallbackOrderType = "food") {
  return (Array.isArray(items) ? items : []).map((item) => {
    const itemType = getItemType(item, fallbackOrderType);
    const sourceId = buildSourceIdForItem(item, itemType);
    return {
      ...item,
      type: itemType,
      sourceId,
      sourceName:
        item?.sourceName ||
        (itemType === "quick"
          ? item?.quickStoreName || item?.storeName || item?.sellerName || ""
          : item?.restaurant || item?.restaurantName || ""),
    };
  });
}

/** Food and quick items are always ordered separately. */
function resolveOrderType(items) {
  const hasFood = items.some((item) => item.type === "food");
  const hasQuick = items.some((item) => item.type === "quick");
  if (hasFood && hasQuick) {
    throw new ValidationError("Food and quick items cannot be in one order. Please order them separately.");
  }
  return hasQuick ? "quick" : "food";
}

async function fetchPickupSourcesByType(items = []) {
  const foodSourceIds = [...new Set(items.filter((item) => item.type === "food").map((item) => item.sourceId).filter(Boolean))];
  const quickSourceIds = [...new Set(items.filter((item) => item.type === "quick").map((item) => item.sourceId).filter(Boolean))];

  const [restaurants, sellers] = await Promise.all([
    foodSourceIds.length
      ? FoodRestaurant.find({ _id: { $in: foodSourceIds.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id)) } })
          .select("restaurantName location addressLine1 area city state zoneId status isAcceptingOrders")
          .lean()
      : [],
    quickSourceIds.length
      ? Seller.find({ _id: { $in: quickSourceIds.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id)) } })
          .select("shopName name location shopInfo approvalStatus approved isActive")
          .lean()
      : [],
  ]);

  const sourceMap = new Map();
  for (const restaurant of restaurants) {
    sourceMap.set(String(restaurant._id), {
      type: "food",
      sourceId: String(restaurant._id),
      sourceName: restaurant.restaurantName || restaurant.name || "Restaurant",
      status: restaurant.status,
      isAcceptingOrders: restaurant.isAcceptingOrders,
      location: restaurant.location,
      zoneId: restaurant.zoneId || null,
      address:
        restaurant.location?.address ||
        restaurant.location?.formattedAddress ||
        restaurant.addressLine1 ||
        [restaurant.area, restaurant.city, restaurant.state].filter(Boolean).join(", "),
    });
  }
  for (const seller of sellers) {
    sourceMap.set(String(seller._id), {
      type: "quick",
      sourceId: String(seller._id),
      sourceName: seller.shopName || seller.name || "Quick Commerce",
      status:
        seller.approvalStatus ||
        (seller.approved && seller.isActive ? "approved" : "inactive"),
      location: seller.location,
      zoneId: seller.shopInfo?.zoneId || null,
      address:
        seller.location?.formattedAddress ||
        seller.location?.address ||
        "",
    });
  }
  return sourceMap;
}

function buildPickupPointsFromItems(items = [], sourceMap = new Map()) {
  const grouped = new Map();
  for (const item of items) {
    const key = `${item.type}:${item.sourceId}`;
    if (!grouped.has(key)) {
      const source = sourceMap.get(String(item.sourceId)) || {};
      grouped.set(key, {
        pickupType: item.type,
        sourceId: String(item.sourceId),
        sourceName: item.sourceName || source.sourceName || "",
        address: source.address || "",
        location: source.location?.coordinates
          ? { type: "Point", coordinates: source.location.coordinates }
          : undefined,
        itemIds: [],
      });
    }
    grouped.get(key).itemIds.push(String(item.itemId || item.id || item.name));
  }
  return [...grouped.values()];
}

function pushStatusHistory(order, { byRole, byId, from, to, note = "" }) {
  order.statusHistory.push({
    at: new Date(),
    byRole,
    byId: byId || undefined,
    from,
    to,
    note,
  });
}

function normalizeOrderForClient(orderDoc) {
  const order = orderDoc?.toObject ? orderDoc.toObject() : orderDoc || {};
  return {
    ...order,
    status: order?.orderStatus || order?.status || "",
    deliveredAt:
      order?.deliveryState?.deliveredAt || order?.deliveredAt || null,
    deliveryPartnerId:
      order?.dispatch?.deliveryPartnerId || order?.deliveryPartnerId || null,
    rating: order?.ratings?.restaurant?.rating ?? order?.rating ?? null,
    deliveryState: {
      ...(order?.deliveryState || {}),
      currentLocation: order?.lastRiderLocation?.coordinates?.length >= 2 ? {
        lat: order.lastRiderLocation.coordinates[1],
        lng: order.lastRiderLocation.coordinates[0]
      } : (order?.deliveryState?.currentLocation || null)
    }
  };
}

function toIdString(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  return value?._id?.toString?.() || value?.toString?.() || "";
}

/** Only old two-rider orders have riders on their legs; new orders always have a single rider. */
function getAssignedDispatchLeg(order, deliveryPartnerId) {
  const partnerId = toIdString(deliveryPartnerId);
  if (!partnerId) return null;
  return (
    (order?.dispatchPlan?.legs || []).find(
      (leg) => toIdString(leg?.deliveryPartnerId) === partnerId,
    ) || null
  );
}

function isOrderAssignedToDeliveryPartner(order, deliveryPartnerId) {
  const partnerId = toIdString(deliveryPartnerId);
  if (!partnerId) return false;

  const wholeOrderPartnerId = toIdString(order?.dispatch?.deliveryPartnerId);
  if (wholeOrderPartnerId === partnerId) return true;

  return Boolean(getAssignedDispatchLeg(order, deliveryPartnerId));
}

export async function populateQuickOrderSellers(orders) {
  const isArray = Array.isArray(orders);
  const list = isArray ? orders : [orders];

  const quickOrders = list.filter(o => o && (o.orderType === 'quick' || o.orderType === 'mixed'));
  if (quickOrders.length === 0) return orders;

  const sellerIds = new Set();
  for (const o of quickOrders) {
    if (o.pickupPoints && o.pickupPoints.length > 0) {
      for (const p of o.pickupPoints) {
        if (p?.sourceId) sellerIds.add(p.sourceId.toString());
      }
    }
    if (o.items) {
      for (const item of o.items) {
        if (item.type === 'quick' && item.sourceId) {
          sellerIds.add(item.sourceId.toString());
        }
      }
    }
    if (o.dispatchPlan?.legs) {
      for (const leg of o.dispatchPlan.legs) {
        if (leg.pickupType === 'quick' && leg.sourceId) {
          sellerIds.add(leg.sourceId.toString());
        }
      }
    }
  }

  if (sellerIds.size > 0) {
    const sellers = await Seller.find({ _id: { $in: Array.from(sellerIds) } })
      .select('shopName name phone location profileImage')
      .lean();
    const sellerMap = new Map(sellers.map(s => [s._id.toString(), s]));

    for (const o of quickOrders) {
      if (o.pickupPoints && o.pickupPoints.length > 0) {
        for (const p of o.pickupPoints) {
          if (p?.sourceId && sellerMap.has(p.sourceId.toString())) {
            const s = sellerMap.get(p.sourceId.toString());
            if (!p.profileImage && s.profileImage) p.profileImage = s.profileImage;
            if (!p.image && s.profileImage) p.image = s.profileImage;
            if (!p.phone && s.phone) p.phone = s.phone;
          }
        }
      } else {
        const points = [];
        if (o.items) {
          const grouped = new Map();
          for (const item of o.items) {
            if (item.type === 'quick' && item.sourceId) {
              const sId = item.sourceId.toString();
              if (!grouped.has(sId)) {
                const s = sellerMap.get(sId);
                if (s) {
                  grouped.set(sId, {
                    pickupType: 'quick',
                    sourceId: sId,
                    sourceName: s.shopName || s.name || 'Seller Store',
                    address: s.location?.address || s.location?.formattedAddress || '',
                    location: s.location?.coordinates
                      ? { type: 'Point', coordinates: s.location.coordinates }
                      : (Number.isFinite(s.location?.latitude) && Number.isFinite(s.location?.longitude)
                          ? { type: 'Point', coordinates: [s.location.longitude, s.location.latitude] }
                          : undefined),
                    phone: s.phone || '',
                    profileImage: s.profileImage || '',
                    image: s.profileImage || '',
                    itemIds: [],
                  });
                }
              }
              if (grouped.has(sId)) {
                grouped.get(sId).itemIds.push(item.itemId || item.id || item.name);
              }
            }
          }
          points.push(...grouped.values());
        }
        o.pickupPoints = points;
      }

      const firstSellerId = o.pickupPoints?.[0]?.sourceId?.toString();
      const firstSeller = firstSellerId ? sellerMap.get(firstSellerId) : null;
      const sellerImg = o.pickupPoints?.[0]?.profileImage || firstSeller?.profileImage || '';
      if (sellerImg) {
        o.storeImage = sellerImg;
        o.sellerImage = sellerImg;
        o.restaurantImage = sellerImg;
      }
    }
  }

  for (const o of list) {
    if (o && (o.orderType === 'quick' || o.orderType === 'mixed')) {
      if (o.pickupPoints && o.pickupPoints.length > 0) {
        const primary = o.pickupPoints[0];
        if (!o.restaurantLocation) {
          o.restaurantLocation = primary.location;
        }
        if (!o.restaurantName) {
          o.restaurantName = primary.sourceName;
        }
        if (!o.restaurantAddress) {
          o.restaurantAddress = primary.address;
        }
        if (!o.restaurantPhone) {
          o.restaurantPhone = primary.phone || '';
        }
        if (!o.storeImage && primary.profileImage) {
          o.storeImage = primary.profileImage;
        }
        if (!o.sellerImage && primary.profileImage) {
          o.sellerImage = primary.profileImage;
        }
        if (!o.restaurantImage && primary.profileImage) {
          o.restaurantImage = primary.profileImage;
        }
        if (primary.location?.coordinates?.length === 2) {
          o.restaurantLat = primary.location.coordinates[1];
          o.restaurantLng = primary.location.coordinates[0];
          o.latitude = primary.location.coordinates[1];
          o.longitude = primary.location.coordinates[0];
        }
      }
    }
  }

  return orders;
}

function buildDeliveryOrderView(orderDoc, deliveryPartnerId) {
  const order = normalizeOrderForClient(orderDoc);
  order.orderMongoId =
    orderDoc?._id?.toString?.() || order?._id?.toString?.() || toIdString(order?._id);
  order.orderId = order?.orderId || order?.order_id || order.orderMongoId;

  const assignedLeg = getAssignedDispatchLeg(orderDoc, deliveryPartnerId);
  if (assignedLeg) order.deliveryPartnerId = assignedLeg.deliveryPartnerId;
  return order;
}

async function applyAggregateRating(model, entityId, newRating) {
  if (!entityId) return;
  const doc = await model.findById(entityId).select("rating totalRatings");
  if (!doc) return;

  const totalRatings = Number(doc.totalRatings || 0);
  const currentAverage = Number(doc.rating || 0);
  const nextTotal = totalRatings + 1;
  const nextAverage = Number(
    ((currentAverage * totalRatings + Number(newRating)) / nextTotal).toFixed(
      1,
    ),
  );

  doc.totalRatings = nextTotal;
  doc.rating = nextAverage;
  await doc.save();
}

// 🗑️ Moved to foodTransaction.service.js to centralize finance logic.

// 🗑️ Moved to foodTransaction.service.js to centralize finance logic.




/** Append-only food_order_payments row; never blocks main flow on failure */
// 🗑️ Deprecated in favor of FoodTransaction system.

function buildDeliverySocketPayload(orderDoc, restaurantDoc = null) {
  const order = orderDoc?.toObject ? orderDoc.toObject() : orderDoc || {};
  const restaurant = restaurantDoc || order?.restaurantId || null;
  const restaurantLocation = restaurant?.location || {};
  const pickupPoints = Array.isArray(order?.pickupPoints) ? order.pickupPoints : [];
  const mongoId = orderDoc?._id?.toString?.() || order?._id?.toString?.() || order?._id;

  return {
    _id: mongoId,
    id: mongoId,
    orderMongoId: mongoId,
    orderId: order?.orderId,
    orderType: order?.orderType || "food",
    status: orderDoc?.orderStatus || order?.orderStatus || "preparing",
    orderStatus: orderDoc?.orderStatus || order?.orderStatus || "preparing",
    items: order?.items || [],
    pickupPoints,
    pricing: order?.pricing,
    total: order?.pricing?.total,
    payment: order?.payment,
    paymentMethod: order?.payment?.method,
    restaurantId:
      order?.restaurantId?._id?.toString?.() ||
      order?.restaurantId?.toString?.() ||
      order?.restaurantId,
    restaurantName: restaurant?.restaurantName || order?.restaurantName,
    restaurantAddress:
      restaurantLocation?.address ||
      restaurantLocation?.formattedAddress ||
      restaurant?.addressLine1 ||
      "",
    restaurantPhone: restaurant?.phone || restaurant?.ownerPhone || "",
    restaurantImage: restaurant?.profileImage || restaurant?.logo || restaurant?.image || order?.restaurantImage || order?.restaurantId?.profileImage || "",
    storeImage: restaurant?.profileImage || order?.storeImage || order?.sellerImage || "",
    sellerImage: restaurant?.profileImage || order?.sellerImage || "",
    restaurantLocation: {
      latitude:
        restaurantLocation?.latitude ||
        (Array.isArray(restaurantLocation?.coordinates)
          ? restaurantLocation.coordinates[1]
          : undefined),
      longitude:
        restaurantLocation?.longitude ||
        (Array.isArray(restaurantLocation?.coordinates)
          ? restaurantLocation.coordinates[0]
          : undefined),
      address:
        restaurantLocation?.address ||
        restaurantLocation?.formattedAddress ||
        restaurant?.addressLine1 ||
        "",
      area: restaurantLocation?.area || restaurant?.area || "",
      city: restaurantLocation?.city || restaurant?.city || "",
      state: restaurantLocation?.state || restaurant?.state || "",
    },
    deliveryAddress: order?.deliveryAddress,
    customerAddress: order?.deliveryAddress?.formattedAddress || order?.deliveryAddress?.addressLine1 || "",
    customerName: order?.userId?.name || order?.customerName || "",
    customerPhone: order?.userId?.phone || order?.deliveryAddress?.phone || "",
    userName: order?.userId?.name || order?.customerName || "",
    userPhone: order?.userId?.phone || order?.deliveryAddress?.phone || "",
    note: order?.note || "",
    riderEarning: order?.riderEarning || order?.pricing?.deliveryFee || 0,
    earnings: order?.riderEarning || order?.pricing?.deliveryFee || 0,
    deliveryFee: order?.pricing?.deliveryFee || 0,
    deliveryFleet: order?.deliveryFleet,
    dispatch: order?.dispatch || { status: 'unassigned' },
    createdAt: order?.createdAt,
    updatedAt: order?.updatedAt,
  };
}

function emitOrderClaimedToOtherPartners(order, {
  acceptedBy,
  candidatePartnerIds = [],
} = {}) {
  try {
    const io = getSocket();
    if (!io) return;

    const acceptedById = toIdString(acceptedBy);
    const payload = {
      orderId: String(order?.orderId || ""),
      orderMongoId: order?._id?.toString?.() || "",
      claimedBy: acceptedById,
    };

    const partnerIds = [...new Set(
      (Array.isArray(candidatePartnerIds) ? candidatePartnerIds : [])
        .map((value) => toIdString(value))
        .filter(Boolean)
        .filter((value) => value !== acceptedById),
    )];

    for (const partnerId of partnerIds) {
      io.to(rooms.delivery(partnerId)).emit("order_claimed", payload);
      io.to(rooms.delivery(partnerId)).emit("order_reassigned_elsewhere", payload);
    }
  } catch (error) {
    logger.warn(`emitOrderClaimedToOtherPartners failed: ${error?.message || error}`);
  }
}

function canExposeOrderToRestaurant(orderLike) {
  if (orderLike?.orderStatus === "scheduled") return false;
  const method = String(orderLike?.payment?.method || "").toLowerCase();
  const status = String(orderLike?.payment?.status || "").toLowerCase();

  // Cash and Wallet are considered confirmed immediately
  if (["cash", "wallet"].includes(method)) return true;
  // Online payments must be successful
  return ["paid", "authorized", "captured", "settled"].includes(status);
}

async function notifyRestaurantNewOrder(orderDoc) {
  try {
    if (!orderDoc || !canExposeOrderToRestaurant(orderDoc)) return;
    if (orderDoc.orderStatus === "scheduled") return;

    const io = getSocket();
    if (io) {
      const payload = {
        ...orderDoc.toObject(),
        orderMongoId: orderDoc._id?.toString?.() || undefined,
      };
      io.to(rooms.restaurant(orderDoc.restaurantId)).emit("new_order", payload);
      io.to(rooms.restaurant(orderDoc.restaurantId)).emit(
        "play_notification_sound",
        {
          orderId: payload.orderId,
          orderMongoId: payload.orderMongoId,
        },
      );
    }

    await notifyOwnersSafely(
      [{ ownerType: "RESTAURANT", ownerId: orderDoc.restaurantId }],
      {
        title: "New order received",
        body: `Order ${orderDoc.orderId} is waiting for review.`,
        data: {
          type: "new_order",
          orderId: orderDoc.orderId,
          orderMongoId: orderDoc._id?.toString?.() || "",
          link: `/restaurant/orders/${orderDoc._id?.toString?.() || ""}`,
        },
      },
    );
  } catch {
    // Do not block order/payment flow if notification fails.
  }
}

function buildSellerOrderAddress(deliveryAddress) {
  if (!deliveryAddress) return { address: "", city: "" };
  const coords = deliveryAddress?.location?.coordinates;
  return {
    address: deliveryAddress.street || "",
    city: deliveryAddress.city || "",
    ...(Array.isArray(coords) && coords.length === 2
      ? {
          location: {
            lat: Number(coords[1]),
            lng: Number(coords[0]),
          },
        }
      : {}),
  };
}

async function buildSellerOrdersFromParent(orderDoc, { customerName = "", customerPhone = "" } = {}) {
  const order = orderDoc?.toObject ? orderDoc.toObject() : orderDoc || {};
  const quickItems = Array.isArray(order.items)
    ? order.items.filter((item) => item?.type === "quick")
    : [];
  if (!quickItems.length) return [];

  const quickSubtotal = quickItems.reduce(
    (sum, item) => sum + Number(item?.price || 0) * Number(item?.quantity || 0),
    0,
  );
  const totalDeliveryFee = Number(order?.pricing?.deliveryFee || 0);
  const isAwaitingPayment = !isPaymentReady(order);
  const sellerBuckets = new Map();

  for (const item of quickItems) {
    const sellerId = String(item?.sourceId || "").trim();
    if (!sellerId || !mongoose.isValidObjectId(sellerId)) continue;
    if (!sellerBuckets.has(sellerId)) sellerBuckets.set(sellerId, []);
    sellerBuckets.get(sellerId).push(item);
  }

  return Promise.all(Array.from(sellerBuckets.entries()).map(async ([sellerId, sellerItems]) => {
    const sellerSubtotal = sellerItems.reduce(
      (sum, item) => sum + Number(item?.price || 0) * Number(item?.quantity || 0),
      0,
    );
    const allocatedDeliveryFee =
      quickSubtotal > 0
        ? Number(((totalDeliveryFee * sellerSubtotal) / quickSubtotal).toFixed(2))
        : 0;
    const { commissionAmount } = await getSellerCommissionSnapshot(sellerId, sellerSubtotal);

    return {
      orderType: order.orderType === "mixed" ? "mixed" : "quick",
      parentOrderId: orderDoc?._id || order?._id || null,
      sellerId: new mongoose.Types.ObjectId(sellerId),
      orderId: order.orderId,
      customer: {
        name:
          String(customerName || order?.userId?.name || "").trim() || "Customer",
        phone:
          String(customerPhone || order?.deliveryAddress?.phone || "").trim() || "",
      },
      items: sellerItems.map((item) => ({
        productId: mongoose.isValidObjectId(String(item?.itemId || ""))
          ? new mongoose.Types.ObjectId(String(item.itemId))
          : null,
        name: item?.name || "Item",
        price: Number(item?.price || 0),
        quantity: Math.max(1, Number(item?.quantity || 1)),
        image: item?.image || "",
      })),
      pricing: {
        subtotal: sellerSubtotal,
        commission: commissionAmount,
        total: sellerSubtotal + allocatedDeliveryFee,
        receivable: Math.max(0, Number((sellerSubtotal - commissionAmount).toFixed(2))),
      },
      status: isAwaitingPayment ? "created" : "pending",
      workflowStatus: isAwaitingPayment ? "PENDING_PAYMENT" : "SELLER_PENDING",
      sellerPendingExpiresAt: new Date(Date.now() + 2 * 60 * 1000),
      address: buildSellerOrderAddress(order.deliveryAddress),
      payment: {
        method: ["cash", "cod"].includes(String(order?.payment?.method || "").toLowerCase())
          ? "cash"
          : "online",
      },
    };
  }));
}

/** Creates the seller legs. Existing legs are left as they are, so a retry never resets a seller's progress. */
async function upsertSellerOrdersForParent(orderDoc, options = {}) {
  const sellerOrders = await buildSellerOrdersFromParent(orderDoc, options);
  if (!sellerOrders.length) return [];

  return Promise.all(
    sellerOrders.map((sellerOrder) =>
      SellerOrder.findOneAndUpdate(
        {
          sellerId: sellerOrder.sellerId,
          orderId: sellerOrder.orderId,
        },
        { $setOnInsert: sellerOrder },
        {
          upsert: true,
          new: true,
          setDefaultsOnInsert: true,
        },
      ).lean(),
    ),
  );
}

/** Hands legs that were waiting for an online payment over to their sellers. */
async function releaseSellerOrdersAfterPayment(orderDoc) {
  await upsertSellerOrdersForParent(orderDoc);
  await SellerOrder.updateMany(
    { parentOrderId: orderDoc._id, status: "created" },
    {
      $set: {
        status: "pending",
        workflowStatus: "SELLER_PENDING",
        sellerPendingExpiresAt: new Date(Date.now() + 2 * 60 * 1000),
      },
    },
  );
  return SellerOrder.find({ parentOrderId: orderDoc._id, status: "pending" }).lean();
}

async function notifySellerNewOrders(orderDoc, sellerOrders = []) {
  try {
    if (!orderDoc || !canExposeOrderToRestaurant(orderDoc) || !sellerOrders.length) return;
    if (orderDoc.orderStatus === "scheduled") return;

    const io = getSocket();
    for (const sellerOrder of sellerOrders) {
      if (!sellerOrder?.sellerId) continue;
      const payload = {
        orderId: sellerOrder.orderId,
        sellerOrderId: sellerOrder._id?.toString?.() || "",
        orderType: sellerOrder.orderType || "quick",
        status: sellerOrder.status,
        workflowStatus: sellerOrder.workflowStatus,
        items: sellerOrder.items || [],
        pricing: sellerOrder.pricing || {},
        createdAt: sellerOrder.createdAt || new Date(),
      };

      if (io) {
        io.to(rooms.seller(sellerOrder.sellerId)).emit("new_order", payload);
        io.to(rooms.seller(sellerOrder.sellerId)).emit("order:new", payload);
        io.to(rooms.seller(sellerOrder.sellerId)).emit("play_notification_sound", {
          orderId: sellerOrder.orderId,
          sellerOrderId: sellerOrder._id?.toString?.() || "",
        });
      }

      await notifyOwnerSafely(
        { ownerType: "SELLER", ownerId: sellerOrder.sellerId },
        {
          title:
            sellerOrder.orderType === "mixed"
              ? "New mixed order received"
              : "New quick order received",
          body:
            sellerOrder.orderType === "mixed"
              ? `Order ${sellerOrder.orderId} includes a mixed-order seller leg waiting for action.`
              : `Order ${sellerOrder.orderId} is waiting for seller action.`,
          data: {
            type: "new_seller_order",
            orderId: sellerOrder.orderId,
            sellerOrderId: sellerOrder._id?.toString?.() || "",
            orderType: sellerOrder.orderType || "quick",
            link: `/seller/orders`,
          },
        },
      );
    }
  } catch (error) {
    logger.warn(`Seller order notify failed: ${error?.message || error}`);
  }
}

/**
 * Synchronize cancellation of all seller-specific order legs associated with a parent order.
 * Triggers status updates and real-time socket notifications to sellers.
 */
export async function cancelSellerOrdersForParent(orderDoc, reason = "Parent order cancelled") {
  try {
    const parentId = orderDoc._id;
    // Find active seller order legs (not yet delivered or already cancelled)
    const activeSellerOrders = await SellerOrder.find({
      parentOrderId: parentId,
      status: { $nin: ["cancelled", "delivered"] }
    });

    if (!activeSellerOrders.length) return;

    logger.info(`MixedOrder: Cancelling ${activeSellerOrders.length} seller legs for Order ${orderDoc.orderId}`);

    // Update all matching legs to 'cancelled' status
    await SellerOrder.updateMany(
      { 
        parentOrderId: parentId, 
        status: { $nin: ["cancelled", "delivered"] } 
      },
      { 
        $set: { 
          status: "cancelled",
          workflowStatus: "CANCELLED"
        } 
      }
    );

    // Notify each seller via Socket.io and Push Notifications
    await notifySellerOrderCancelled(orderDoc, activeSellerOrders, reason);
  } catch (error) {
    logger.error(`cancelSellerOrdersForParent failed for Order ${orderDoc?.orderId}: ${error.message}`);
  }
}

/**
 * Emit real-time socket events and send push notifications to sellers when their leg of a mixed order is cancelled.
 */
async function notifySellerOrderCancelled(orderDoc, sellerOrders, reason) {
  try {
    const io = getSocket();
    for (const sellerOrder of sellerOrders) {
      const sellerId = sellerOrder.sellerId?.toString?.() || sellerOrder.sellerId;
      
      if (io && sellerId) {
        const payload = {
          orderId: sellerOrder.orderId,
          sellerOrderId: sellerOrder._id?.toString?.() || "",
          reason,
          status: "cancelled"
        };
        
        console.log(`[MIXED-SYNC] Emitting cancellation for SellerOrder ${sellerOrder.orderId} to seller room: ${rooms.seller(sellerId)}`);
        // Emit specific cancellation events to seller room
        io.to(rooms.seller(sellerId)).emit("order_cancelled", payload);
        io.to(rooms.seller(sellerId)).emit("order:cancelled", payload);
        
        // Also emit 'order_status_update' so generic UI listeners (like DashboardLayout) can update status tags
        io.to(rooms.seller(sellerId)).emit("order_status_update", {
            ...payload,
            orderStatus: "cancelled",
            sellerStatus: "cancelled",
            message: `Order #${sellerOrder.orderId} was cancelled.`
        });
      }

      if (sellerId) {
        await notifyOwnerSafely(
          { ownerType: "SELLER", ownerId: sellerId },
          {
            title: "Order Cancelled ❌",
            body: `The order has been cancelled by the ${reason.includes('user') ? 'user' : 'restaurant'}.`,
            data: {
              type: "seller_order_cancelled",
              orderId: sellerOrder.orderId,
              sellerOrderId: sellerOrder._id?.toString?.() || "",
              link: `/seller/orders`,
            },
          }
        );
      }
    }
  } catch (error) {
    logger.warn(`notifySellerOrderCancelled failed: ${error.message}`);
  }
}


async function listNearbyOnlineDeliveryPartners(
  sourceId,
  { maxKm = 15, limit = 25, sourceType = "food" } = {},
) {
  const restaurant =
    sourceType === "quick"
      ? await Seller.findById(sourceId).select("location shopInfo").lean()
      : await FoodRestaurant.findById(sourceId).select("location zoneId").lean();
  const online = await FoodDeliveryPartner.find({
    status: "approved",
    availabilityStatus: "online",
  })
    .select(`_id ${RIDER_ZONE_FIELDS}`)
    .lean();
  const inZone = await filterRidersInSourceZone(online, restaurant, sourceType);
  if (!restaurant?.location?.coordinates?.length) {
    // Fallback: if the pickup location is missing, notify any online approved partners of its zone.
    const partners = inZone.slice(0, Math.max(1, limit));
    return {
      restaurant: null,
      partners: partners.map((p) => ({ partnerId: p._id, distanceKm: null })),
    };
  }

  const [rLng, rLat] = restaurant.location.coordinates;
  const partners = inZone.filter((p) => p.lastLat != null && p.lastLng != null);

  console.log(
    `[DEBUG] listNearby: Restaurant [${rLat}, ${rLng}] found ${partners.length} online approved partners with GPS`,
  );

  const scored = [];
  for (const p of partners) {
    const d = haversineKm(rLat, rLng, p.lastLat, p.lastLng);
    if (Number.isFinite(d) && d <= maxKm)
      scored.push({ partnerId: p._id, distanceKm: d });
  }

  scored.sort((a, b) => a.distanceKm - b.distanceKm);
  const picked = scored.slice(0, Math.max(1, limit));

  // Fallback: if no one has GPS yet, still notify online partners of the zone (common right after login).
  if (picked.length === 0) {
    const anyOnline = inZone.slice(0, Math.max(1, limit));
    return {
      restaurant,
      partners: anyOnline.map((p) => ({ partnerId: p._id, distanceKm: null })),
    };
  }

  return { restaurant, partners: picked };
}

/** Triggered by BullMQ 15 minutes before scheduledAt. */
export async function processScheduledOrderNotification(orderMongoId) {
  let order = await FoodOrder.findById(orderMongoId);
  if (!order) return { success: false, reason: "Order not found" };

  // If order was cancelled or already confirmed, skip
  if (order.orderStatus !== "scheduled") {
    return { success: false, reason: `Order is in ${order.orderStatus} status` };
  }

  // Update status to 'placed' (which is the state for orders waiting restaurant action)
  order = await claimOrderStatus(order, "placed", {
    byRole: "SYSTEM",
    note: "Scheduled order activated for restaurant review (15m window reached)",
  });

  // Now trigger the actual notifications
  await notifyRestaurantNewOrder(order);
  
  const sellerOrders = order.orderType === "quick" || order.orderType === "mixed" 
    ? await upsertSellerOrdersForParent(order)
    : [];
  if (sellerOrders.length > 0) {
    await notifySellerNewOrders(order, sellerOrders);
  }

  return { success: true };
}

/** Safety net for when the queue is off or lost a job: activates scheduled orders that are due. */
export async function activateDueScheduledOrders() {
  const due = await FoodOrder.find({
    orderStatus: "scheduled",
    scheduledAt: { $lte: new Date(Date.now() + SCHEDULED_ORDER_LEAD_MS) },
    $or: [{ "payment.method": { $ne: "razorpay" } }, { "payment.status": "paid" }],
  })
    .select("_id")
    .limit(100)
    .lean();
  for (const { _id } of due) {
    await processScheduledOrderNotification(_id).catch((err) =>
      logger.warn(`Scheduled order ${_id} not activated: ${err?.message || err}`),
    );
  }
  return due.length;
}

// ----- Settings -----
export async function getDispatchSettings() {
  let doc = await FoodSettings.findOne({ key: "dispatch" }).lean();
  if (!doc) {
    await FoodSettings.create({ key: "dispatch", dispatchMode: "manual" });
    doc = await FoodSettings.findOne({ key: "dispatch" }).lean();
  }
  return { dispatchMode: doc?.dispatchMode || "manual" };
}

export async function updateDispatchSettings(dispatchMode, adminId) {
  await FoodSettings.findOneAndUpdate(
    { key: "dispatch" },
    {
      $set: {
        dispatchMode,
        updatedBy: { role: "ADMIN", adminId, at: new Date() },
      },
    },
    { upsert: true, new: true },
  );
  return getDispatchSettings();
}

// ----- Calculate (validation + return pricing from payload) -----
export async function calculateOrder(userId, dto) {
  const items = await priceOrderItems(normalizeOrderItems(dto.items, dto.orderType), userId, dto);

  if (dto.isCustomCake) {
    if (!dto.customCakeRequestId) {
      throw new ValidationError("Custom cake request ID is required for custom cakes.");
    }
    const requestDoc = await FoodCustomCakeRequest.findById(dto.customCakeRequestId);
    if (!requestDoc) {
      throw new NotFoundError("Custom cake request not found.");
    }
    if (String(requestDoc.userId) !== String(userId)) {
      throw new ValidationError("Unauthorized order for this request.");
    }
    if (!['quoted', 'confirmed'].includes(requestDoc.status)) {
      throw new ValidationError("This custom request does not have a confirmed quote.");
    }
    if (items.length !== 1) {
      throw new ValidationError("Cart must contain exactly one custom cake for custom cake checkouts.");
    }
    const customItem = items[0];
    if (Number(customItem.price) !== requestDoc.quotePrice) {
      throw new ValidationError("Order price must match the quoted price exactly.");
    }
  }

  const orderType = resolveOrderType(items);
  const subtotal = items.reduce(
    (sum, it) => sum + (Number(it.price) || 0) * (Number(it.quantity) || 1),
    0,
  );

  // Fee settings (admin-configured). Use safe fallbacks for dev if not configured.
  const feeDoc = await FoodFeeSettings.findOne({ isActive: true })
    .sort({ createdAt: -1 })
    .lean();
  
  const defaultFeeSettings = {
    deliveryFee: 25,
    deliveryFeeRanges: [],
    freeDeliveryThreshold: 149,
    platformFee: 5,
    gstRate: 5,
  };

  const feeSettings = {
    ...defaultFeeSettings,
    ...(feeDoc || {})
  };

  // Ensure individual fields are numbers and not NaN/undefined even if feeDoc exists
  feeSettings.platformFee = Number(feeSettings.platformFee ?? defaultFeeSettings.platformFee);
  feeSettings.gstRate = Number(feeSettings.gstRate ?? defaultFeeSettings.gstRate);
  feeSettings.deliveryFee = Number(feeSettings.deliveryFee ?? defaultFeeSettings.deliveryFee);
  feeSettings.freeDeliveryThreshold = Number(feeSettings.freeDeliveryThreshold ?? defaultFeeSettings.freeDeliveryThreshold);

  const sourceMap = await fetchPickupSourcesByType(items);
  const pickupPoints = buildPickupPointsFromItems(items, sourceMap);
  const deliveryZone = await checkDeliveryZone(sourceMap, dto.address);

  if (orderType === "quick") {
    const packagingFee = 0;
    const platformFee = feeSettings.platformFee;
    const deliveryFee = feeSettings.deliveryFee;
    const gstRate = feeSettings.gstRate;
    const tax =
      Number.isFinite(gstRate) && gstRate > 0
        ? Math.round(subtotal * (gstRate / 100))
        : 0;
    const discount = 0;
    const total = Math.max(
      0,
      subtotal + packagingFee + deliveryFee + platformFee + tax - discount,
    );

    return {
      pricing: {
        subtotal,
        tax,
        packagingFee,
        deliveryFee,
        platformFee,
        discount,
        total,
        currency: "INR",
        couponCode: null,
        appliedCoupon: null,
        deliveryZone,
      },
    };
  }

  const foodSourceIds = [
    ...new Set(
      items
        .filter((item) => item.type === "food")
        .map((item) => item.sourceId)
        .filter(Boolean),
    ),
  ];
  const primaryRestaurantId = dto.restaurantId || foodSourceIds[0];
  const primaryRestaurant = sourceMap.get(String(primaryRestaurantId));
  if (!primaryRestaurant) throw new ValidationError("Restaurant not found");
  if (primaryRestaurant.status !== "approved")
    throw new ValidationError("Restaurant not available");
  if (primaryRestaurant.isAcceptingOrders === false)
    throw new ValidationError("Restaurant is currently offline and not accepting orders");

  const packagingFee = 0;
  const platformFee = feeSettings.platformFee;

  // Delivery fee by subtotal range (fallback to flat fee; free above threshold).
  const freeThreshold = feeSettings.freeDeliveryThreshold;
  let deliveryFee = 0;
  if (
    Number.isFinite(freeThreshold) &&
    freeThreshold > 0 &&
    subtotal >= freeThreshold
  ) {
    deliveryFee = 0;
  } else {
    const ranges = Array.isArray(feeSettings.deliveryFeeRanges)
      ? [...feeSettings.deliveryFeeRanges]
      : [];
    if (ranges.length > 0) {
      ranges.sort((a, b) => Number(a.min) - Number(b.min));
      let matched = null;
      for (let i = 0; i < ranges.length; i += 1) {
        const r = ranges[i] || {};
        const min = Number(r.min);
        const max = Number(r.max);
        const fee = Number(r.fee);
        if (
          !Number.isFinite(min) ||
          !Number.isFinite(max) ||
          !Number.isFinite(fee)
        )
          continue;
        const isLast = i === ranges.length - 1;
        const inRange = isLast
          ? subtotal >= min && subtotal <= max
          : subtotal >= min && subtotal < max;
        if (inRange) {
          matched = fee;
          break;
        }
      }
      deliveryFee = Number.isFinite(matched)
        ? matched
        : feeSettings.deliveryFee;
    } else {
      deliveryFee = feeSettings.deliveryFee;
    }
  }

  const gstRate = feeSettings.gstRate;
  const tax =
    Number.isFinite(gstRate) && gstRate > 0
      ? Math.round(subtotal * (gstRate / 100))
      : 0;

  let discount = 0;
  let appliedCoupon = null;
  const codeRaw = dto.couponCode
    ? String(dto.couponCode).trim().toUpperCase()
    : "";
  if (codeRaw) {
    const now = new Date();
    const offer = await FoodOffer.findOne({ couponCode: codeRaw }).lean();
    if (!offer) {
      discount = 0;
    } else {
      const statusOk = offer.status === "active";
      const startOk = !offer.startDate || now >= new Date(offer.startDate);
      const endOk = !offer.endDate || now < new Date(offer.endDate);
      const scopeOk =
        offer.restaurantScope !== "selected" ||
        String(offer.restaurantId || "") === String(primaryRestaurantId || "");
      const minOk = subtotal >= (Number(offer.minOrderValue) || 0);
      let usageOk = true;
      if (
        Number(offer.usageLimit) > 0 &&
        Number(offer.usedCount || 0) >= Number(offer.usageLimit)
      )
        usageOk = false;
      let perUserOk = true;
      if (userId && Number(offer.perUserLimit) > 0) {
        const usage = await FoodOfferUsage.findOne({
          offerId: offer._id,
          userId,
        }).lean();
        if (usage && Number(usage.count) >= Number(offer.perUserLimit))
          perUserOk = false;
      }
      let firstOrderOk = true;
      if (userId && offer.customerScope === "first-time") {
        const c = await FoodOrder.countDocuments({
          userId: new mongoose.Types.ObjectId(userId),
        });
        firstOrderOk = c === 0;
      }
      if (userId && offer.isFirstOrderOnly === true) {
        const c2 = await FoodOrder.countDocuments({
          userId: new mongoose.Types.ObjectId(userId),
        });
        if (c2 > 0) firstOrderOk = false;
      }
      const allowed =
        statusOk &&
        startOk &&
        endOk &&
        scopeOk &&
        minOk &&
        usageOk &&
        perUserOk &&
        firstOrderOk;
      if (allowed) {
        if (offer.discountType === "percentage") {
          const raw = subtotal * (Number(offer.discountValue) / 100);
          const capped = Number(offer.maxDiscount)
            ? Math.min(raw, Number(offer.maxDiscount))
            : raw;
          discount = Math.max(0, Math.min(subtotal, Math.floor(capped)));
        } else {
          discount = Math.max(
            0,
            Math.min(subtotal, Math.floor(Number(offer.discountValue) || 0)),
          );
        }
        appliedCoupon = { code: codeRaw, discount };
      }
    }
  }
  const total = Math.max(
    0,
    subtotal + packagingFee + deliveryFee + platformFee + tax - discount,
  );
  return {
    pricing: {
      subtotal,
      tax,
      packagingFee,
      deliveryFee,
      platformFee,
      discount,
      total,
      currency: "INR",
      couponCode: appliedCoupon?.code || codeRaw || null,
      appliedCoupon,
      pickupPoints,
      deliveryZone,
    },
  };
}

// ----- Create order -----
export async function createOrder(userId, dto) {
  const items = await priceOrderItems(normalizeOrderItems(dto.items, dto.orderType), userId, dto);

  if (dto.isCustomCake) {
    if (!dto.customCakeRequestId) {
      throw new ValidationError("Custom cake request ID is required for custom cakes.");
    }
    const requestDoc = await FoodCustomCakeRequest.findById(dto.customCakeRequestId);
    if (!requestDoc) {
      throw new NotFoundError("Custom cake request not found.");
    }
    if (String(requestDoc.userId) !== String(userId)) {
      throw new ValidationError("Unauthorized order for this request.");
    }
    if (!['quoted', 'confirmed'].includes(requestDoc.status)) {
      throw new ValidationError("This custom request does not have a confirmed quote.");
    }
    if (items.length !== 1) {
      throw new ValidationError("Cart must contain exactly one custom cake for custom cake checkouts.");
    }
    const customItem = items[0];
    if (Number(customItem.price) !== requestDoc.quotePrice) {
      throw new ValidationError("Order price must match the quoted price exactly.");
    }
  }

  const orderType = resolveOrderType(items);
  const hasFoodItems = orderType === "food";
  const sourceMap = await fetchPickupSourcesByType(items);
  const foodSourceIds = [
    ...new Set(
      items
        .filter((item) => item.type === "food")
        .map((item) => item.sourceId)
        .filter(Boolean),
    ),
  ];
  const primaryRestaurantId = dto.restaurantId || foodSourceIds[0] || null;
  const primaryRestaurant = primaryRestaurantId
    ? sourceMap.get(String(primaryRestaurantId))
    : null;
  if (hasFoodItems) {
    if (!primaryRestaurant) throw new ValidationError("Restaurant not found");
    if (primaryRestaurant.status !== "approved")
      throw new ValidationError("Restaurant not accepting orders");
    if (primaryRestaurant.isAcceptingOrders === false)
      throw new ValidationError("Restaurant is currently offline and not accepting orders");
  }
  const inactiveQuickSource = [...sourceMap.values()].find(
    (source) =>
      source.type === "quick" &&
      !["approved", "active"].includes(String(source.status || "").toLowerCase()),
  );
  if (inactiveQuickSource) {
    throw new ValidationError(
      `${inactiveQuickSource.sourceName || "Quick store"} is not accepting orders`,
    );
  }
  const deliveryZone = await checkDeliveryZone(sourceMap, dto.address);
  if (!deliveryZone.deliverable) throw new ValidationError(deliveryZone.message);

  const orderId = await ensureUniqueOrderId();
  const settings = orderType === "food" ? await getDispatchSettings() : null;
  const dispatchMode = settings?.dispatchMode || "manual";

  const deliveryAddress = normalizeDeliveryAddress(dto.address);

  const paymentMethod =
    dto.paymentMethod === "card" ? "razorpay" : dto.paymentMethod;
  const isCash = paymentMethod === "cash";
  const isWallet = paymentMethod === "wallet";
  const pickupPoints = buildPickupPointsFromItems(items, sourceMap);
  // The amount charged is always worked out here; the client total is only used to detect stale carts.
  const { pricing: serverPricing } = await calculateOrder(userId, {
    ...dto,
    couponCode: dto.pricing?.couponCode || undefined,
  });
  const normalizedPricing = {
    subtotal: serverPricing.subtotal,
    tax: serverPricing.tax,
    packagingFee: serverPricing.packagingFee,
    deliveryFee: serverPricing.deliveryFee,
    platformFee: serverPricing.platformFee,
    discount: serverPricing.discount,
    total: serverPricing.total,
    currency: serverPricing.currency,
  };
  // Never charge more than the customer was shown (1 rupee covers rounding).
  if (normalizedPricing.total - Number(dto.pricing?.total || 0) > 1) {
    throw new ValidationError(
      `Prices have changed. The new total is ₹${normalizedPricing.total.toFixed(2)}. Please refresh your cart and try again.`,
    );
  }
  const appliedCouponCode = serverPricing.appliedCoupon?.code || "";

  // Client total excludes the tip; add it here so the customer is actually charged for it.
  normalizedPricing.deliveryTip =
    Math.round(Math.max(0, Number(dto.pricing?.deliveryTip) || 0) * 100) / 100;
  normalizedPricing.total += normalizedPricing.deliveryTip;

  const payment = {
    method: paymentMethod,
    status: isCash ? "cod_pending" : isWallet ? "paid" : "created",
    amountDue: normalizedPricing.total ?? 0,
    razorpay: {},
    qr: {},
  };

  let distanceKm = null;
  if (
    orderType === "food" &&
    primaryRestaurant?.location?.coordinates?.length === 2 &&
    dto.address?.location?.coordinates?.length === 2
  ) {
    const [rLng, rLat] = primaryRestaurant.location.coordinates;
    const [dLng, dLat] = dto.address.location.coordinates;
    const d = haversineKm(rLat, rLng, dLat, dLng);
    distanceKm = Number.isFinite(d) ? d : null;
  } else {
    console.warn(
      `Food order ${orderId}: distance not available, rider earning set to 0`,
    );
  }

  const riderEarning =
    await foodTransactionService.getRiderEarning(distanceKm);

  // Calculate restaurant commission from subtotal
  const { commissionAmount: restaurantCommission } =
    hasFoodItems
      ? await foodTransactionService.getRestaurantCommissionSnapshot({
          pricing: normalizedPricing,
          restaurantId: primaryRestaurantId,
          orderType,
          items,
        })
      : { commissionAmount: 0 };

  normalizedPricing.restaurantCommission = restaurantCommission || 0;

  const platformProfit = Math.max(
    0,
    (Number.isFinite(normalizedPricing.deliveryFee) ? normalizedPricing.deliveryFee : 0) +
      (Number.isFinite(normalizedPricing.platformFee) ? normalizedPricing.platformFee : 0) +
      restaurantCommission -
      riderEarning,
  );

  const dispatchPlan = {
    strategy: "single",
    legs: pickupPoints.map((point) => ({
      legId: `${point.pickupType}:${point.sourceId}`,
      pickupType: point.pickupType,
      sourceId: point.sourceId,
      sourceName: point.sourceName || "",
    })),
  };

  const order = new FoodOrder({
    orderType,
    orderId,
    isCustomCake: dto.isCustomCake || false,
    customCakeRequestId: dto.isCustomCake ? new mongoose.Types.ObjectId(dto.customCakeRequestId) : null,
    userId: new mongoose.Types.ObjectId(userId),
    restaurantId:
      hasFoodItems && primaryRestaurantId ? new mongoose.Types.ObjectId(primaryRestaurantId) : null,
    zoneId:
      hasFoodItems
        ? dto.zoneId
          ? new mongoose.Types.ObjectId(dto.zoneId)
          : primaryRestaurant?.zoneId || undefined
        : undefined,
    items,
    pickupPoints,
    ...(deliveryAddress ? { deliveryAddress } : {}),
    pricing: normalizedPricing,
    payment,
    orderStatus: dto.scheduledAt ? "scheduled" : "created",
    ...(orderType === "food"
      ? { dispatch: { modeAtCreation: dispatchMode, status: "unassigned" } }
      : {}),
    dispatchPlan,
    statusHistory: [
      {
        at: new Date(),
        byRole: "SYSTEM",
        from: "",
        to: "created",
        note: "Order placed",
      },
    ],
    note: dto.note || "",
    restaurantNote: dto.restaurantNote || "",
    sendCutlery: dto.sendCutlery !== false,
    deliveryFleet: orderType === "food" ? dto.deliveryFleet || "standard" : "quick",
    scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
    riderEarning,
    platformProfit,
  });

  let razorpayPayload = null;

  if (paymentMethod === "razorpay") {
    if (!isRazorpayConfigured()) {
      throw new ValidationError("Online payment is not available right now. Please choose another payment method.");
    }
    const amountPaise = Math.round((normalizedPricing.total ?? 0) * 100);
    if (amountPaise < 100)
      throw new ValidationError("Amount too low for online payment");
    try {
      const rzOrder = await createRazorpayOrder(amountPaise, "INR", orderId);
      order.payment.razorpay = {
        orderId: rzOrder.id,
        paymentId: "",
        signature: "",
      };
      order.payment.status = "created";
      razorpayPayload = {
        key: getRazorpayKeyId(),
        orderId: rzOrder.id,
        amount: rzOrder.amount,
        currency: rzOrder.currency || "INR",
      };
    } catch (err) {
      throw new ValidationError(err?.message || "Payment gateway error");
    }
  }

  // Take quick-commerce stock now (atomically) so the same units can't be sold twice.
  const quickOrderItems = order.items.filter((item) => item.type === "quick");
  const stockReservation = await reserveQuickStock(
    quickOrderItems.map((item) => ({
      productId: String(item.itemId).split("::")[0],
      stockVariantId: item.get("variantId") || "",
      variantSku: item.get("variantSku") || "",
      name: item.name,
      quantity: item.quantity,
    })),
  );
  if (!stockReservation.ok) {
    throw new ValidationError(
      `${stockReservation.failed?.name || "An item"} is out of stock or doesn't have enough quantity left. Please update your cart.`,
    );
  }
  quickOrderItems.forEach((item, index) => {
    item.set("stockVariantId", stockReservation.reserved[index].stockVariantId);
  });

  // Take the money before the order exists; give it back if saving fails.
  const chargeWallet = isWallet && normalizedPricing.total > 0;
  if (chargeWallet) {
    try {
      await deductWalletBalance(userId, normalizedPricing.total, `Payment for order #${orderId}`, {
        orderId: String(order._id),
        orderReadableId: orderId,
      });
    } catch (err) {
      await releaseQuickStock(stockReservation.reserved);
      throw err;
    }
  }
  try {
    await order.save();
  } catch (err) {
    await releaseQuickStock(stockReservation.reserved);
    if (chargeWallet) {
      await refundWalletOrderPayment(order.userId, order._id, `Order #${orderId} could not be placed`);
    }
    throw err;
  }

  if (order.isCustomCake && (isCash || isWallet)) {
    await FoodCustomCakeRequest.findByIdAndUpdate(order.customCakeRequestId, {
      status: 'ordered',
      orderId: order._id
    });
  }

  await foodTransactionService.createInitialTransaction(order);
  const sellerOrders = orderType === "quick"
    ? await upsertSellerOrdersForParent(order, {
        customerName: dto.customerName,
        customerPhone: dto.customerPhone || dto.address?.phone,
      })
    : [];

  if (paymentMethod === "razorpay" && order.payment?.razorpay?.orderId) {
    // Audit can still happen here or via FinanceService events
  }

  // Realtime + push notifications.
  try {
    // Notify customer. For online payments, order is created but awaits payment confirmation.
    const isAwaitingOnlinePayment =
      String(order.payment?.method || "").toLowerCase() === "razorpay" &&
      String(order.payment?.status || "").toLowerCase() !== "paid";
    await notifyOwnersSafely([{ ownerType: "USER", ownerId: userId }], {
      title: isAwaitingOnlinePayment
        ? "Complete Payment to Confirm Order"
        : orderType === "quick"
          ? "Quick Order Confirmed!"
          : "Order Confirmed!",
      body: isAwaitingOnlinePayment
        ? orderType === "quick"
          ? `Order #${orderId} is created. Please complete payment to confirm your quick order.`
          : `Order #${orderId} is created. Please complete payment to send it to ${primaryRestaurant?.sourceName || "the restaurant"}.`
        : orderType === "quick"
          ? `Your quick order #${orderId} has been placed successfully.`
          : `Your order #${orderId} from ${primaryRestaurant?.sourceName || "the restaurant"} has been placed successfully.`,
      image: "https://i.ibb.co/3m2Yh7r/Appzeto-Brand-Image.png",
      sound: !isAwaitingOnlinePayment,
      data: {
        ...(isAwaitingOnlinePayment ? {} : { orderSound: "placed" }),
        type: isAwaitingOnlinePayment
          ? "order_created_pending_payment"
          : "order_created",
        orderId: String(orderId),
        orderMongoId: order._id?.toString?.() || "",
        link: `/food/user/orders/${order._id?.toString?.() || ""}`,
      },
    });

    // Restaurant gets new-order request only when payment flow is eligible.
    if (hasFoodItems) {
      await notifyRestaurantNewOrder(order);
    }
    if (orderType === "quick") {
      await notifySellerNewOrders(order, sellerOrders);
    }

    // Unpaid online orders are scheduled once the payment is verified.
    if (isPaymentReady(order)) scheduleOrderActivation(order);
  } catch {
    // Don't block order placement on socket failures.
  }
  const couponCode = appliedCouponCode;
  if (orderType === "food" && couponCode) {
    const offer = await FoodOffer.findOne({ couponCode }).lean();
    if (offer) {
      await FoodOffer.updateOne({ _id: offer._id }, { $inc: { usedCount: 1 } });
      if (userId) {
        await FoodOfferUsage.updateOne(
          { offerId: offer._id, userId: new mongoose.Types.ObjectId(userId) },
          { $inc: { count: 1 }, $set: { lastUsedAt: new Date() } },
          { upsert: true },
        );
      }
    }
  }

  // Riders are offered the order once the restaurant accepts it (see updateOrderStatusRestaurant).
  const saved = order.toObject();
  return { order: saved, razorpay: razorpayPayload };
}

// ----- Verify payment -----
/**
 * Single place where an online order becomes paid. Used by the app's verify call and by the Razorpay
 * webhook; whichever arrives first does the work, the other one is a no-op.
 * The caller must already have proven that `paymentId` belongs to this order's Razorpay order.
 */
export async function finalizeOnlinePayment(orderMongoId, { paymentId, signature = "", role = "SYSTEM", roleId } = {}) {
  const order = await FoodOrder.findOneAndUpdate(
    {
      _id: orderMongoId,
      "payment.method": "razorpay",
      "payment.status": { $nin: ["paid", "refunded"] },
    },
    [
      {
        $set: {
          "payment.status": "paid",
          "payment.razorpay.paymentId": { $literal: String(paymentId || "") },
          "payment.razorpay.signature": { $literal: String(signature || "") },
          statusHistory: {
            $concatArrays: [
              { $ifNull: ["$statusHistory", []] },
              [
                {
                  at: "$$NOW",
                  byRole: role,
                  ...(roleId ? { byId: new mongoose.Types.ObjectId(String(roleId)) } : {}),
                  from: "$orderStatus",
                  to: "$orderStatus",
                  note: "Payment verified",
                },
              ],
            ],
          },
        },
      },
    ],
    { new: true },
  );
  if (!order) return { order: await FoodOrder.findById(orderMongoId), newlyPaid: false };

  await foodTransactionService.updateTransactionStatus(order._id, 'captured', {
    status: 'captured',
    razorpayPaymentId: paymentId,
    razorpaySignature: signature,
    recordedByRole: role,
    recordedById: roleId,
  });

  // The order was cancelled before the money arrived: give it straight back.
  if (String(order.orderStatus).startsWith("cancelled")) {
    const refunded = await settleCancelledPayment(order._id, {
      autoRefund: true,
      reason: "Payment received after the order was cancelled",
    });
    return { order: refunded || order, newlyPaid: true };
  }

  try {
    if (order.isCustomCake) {
      await FoodCustomCakeRequest.findByIdAndUpdate(order.customCakeRequestId, {
        status: 'ordered',
        orderId: order._id
      });
    }

    // Now that the money is in, the restaurant / sellers get to see the order.
    if (order.orderType === "food" || order.orderType === "mixed") {
      await notifyRestaurantNewOrder(order);
    }
    if (order.orderType === "quick" || order.orderType === "mixed") {
      const sellerOrders = await releaseSellerOrdersAfterPayment(order);
      await notifySellerNewOrders(order, sellerOrders);
    }
    scheduleOrderActivation(order);

    await notifyOwnersSafely([{ ownerType: "USER", ownerId: order.userId }], {
      title: "Payment Successful! ✅",
      body: `We have received your payment of ₹${order.payment.amountDue} for Order #${order.orderId}.`,
      image: "https://i.ibb.co/3m2Yh7r/Appzeto-Brand-Image.png",
      sound: true,
      data: {
        orderSound: "placed",
        type: "payment_success",
        orderId: String(order.orderId),
        orderMongoId: String(order._id),
      },
    });
  } catch (err) {
    // The payment itself is recorded; a follow-up failure must not make the app report "payment failed".
    logger.error(`Post-payment steps failed for order ${order.orderId}: ${err?.message || err}`);
  }

  return { order, newlyPaid: true };
}

/** Checks the signature and that the payment was made for exactly this order, then records it. */
export async function verifyOrderPayment(order, { razorpayOrderId, razorpayPaymentId, razorpaySignature }, { role = "USER", roleId } = {}) {
  const expectedOrderId = String(order.payment?.razorpay?.orderId || "");
  if (!expectedOrderId || expectedOrderId !== String(razorpayOrderId || "")) {
    throw new ValidationError("This payment does not belong to this order");
  }
  if (!verifyPaymentSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature)) {
    throw new ValidationError("Payment verification failed");
  }
  const result = await finalizeOnlinePayment(order._id, {
    paymentId: razorpayPaymentId,
    signature: razorpaySignature,
    role,
    roleId,
  });
  if (String(result.order.orderStatus).startsWith("cancelled")) {
    throw new ValidationError("This order was cancelled. The amount you paid is being refunded.");
  }
  return result;
}

export async function verifyPayment(userId, dto) {
  const identity = buildOrderIdentityFilter(dto.orderId);
  if (!identity) throw new ValidationError("Order id required");

  const existing = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!existing) throw new NotFoundError("Order not found");

  const { order } = await verifyOrderPayment(existing, dto, { roleId: userId });
  return { order: order.toObject(), payment: order.payment };
}

/** Queues the "send to restaurant" step of a scheduled order for 15 minutes before its slot. */
function scheduleOrderActivation(order) {
  if (order.orderStatus !== "scheduled" || !order.scheduledAt) return;
  const delay = Math.max(0, new Date(order.scheduledAt).getTime() - SCHEDULED_ORDER_LEAD_MS - Date.now());
  enqueueOrderEvent(
    "NOTIFY_SCHEDULED_ORDER",
    { orderId: order.orderId, orderMongoId: order._id.toString() },
    { delay },
  );
}

// ----- Auto-assign -----
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Start or continue a smart cascading dispatch.
 * @param {string} orderId - Mongo ID of the order.
 * @param {object} options - Options (retry count, etc)
 */
export async function tryAutoAssign(orderId, options = {}) {
    let order = await FoodOrder.findById(orderId).populate(['restaurantId', 'userId']);
    if (!order) return null;

    // Guard: only dispatch if unassigned OR if we are doing a timeout-reassign.
    const isUnassigned = order.dispatch?.status === 'unassigned';
    const isAssignedButUnaccepted = order.dispatch?.status === 'assigned' && !order.dispatch?.acceptedAt;
    
    if (!isUnassigned && !isAssignedButUnaccepted) {
        return order;
    }
    if (!['confirmed', 'preparing', 'ready_for_pickup'].includes(order.orderStatus)) return order;

    // Find ineligible partners (who already rejected it or were already offered if we want fresh ones)
    const offeredIds = (order.dispatch?.offeredTo || []).map(o => o.partnerId.toString());
    
    // Find nearby online partners
    const { partners } = await listNearbyOnlineDeliveryPartners(order.restaurantId, { maxKm: 15, limit: 10 });
    
    // Filter out already offered/rejected partners
    const eligible = partners.filter(p => !offeredIds.includes(p.partnerId.toString()));

    if (eligible.length === 0) {
        // No more specific partners to offer to? 
        // If it's still unassigned, we leave it in the marketplace pool (broadcast was already sent)
        // or we could expand the search radius.
        logger.info(`SmartDispatch: No more eligible partners for order ${order.orderId}. Leaving in marketplace.`);
        return order;
    }

    // Pick the best (first in sorted list)
    const best = eligible[0];
    
    // Assign to this partner, unless a rider accepted or the order was cancelled during the search above
    const assigned = await FoodOrder.findOneAndUpdate(
        {
            _id: order._id,
            orderStatus: { $in: ['confirmed', 'preparing', 'ready_for_pickup'] },
            'dispatch.status': order.dispatch.status,
            'dispatch.deliveryPartnerId': order.dispatch.deliveryPartnerId || null,
            'dispatch.acceptedAt': null,
        },
        {
            $set: {
                'dispatch.status': 'assigned',
                'dispatch.deliveryPartnerId': best.partnerId,
                'dispatch.assignedAt': new Date(),
            },
            $push: { 'dispatch.offeredTo': { partnerId: best.partnerId, at: new Date(), action: 'offered' } },
        },
        { new: true },
    ).populate(['restaurantId', 'userId']);
    if (!assigned) return order;
    order = assigned;

    // 🚀 Notify the specific partner instantly
    try {
        const io = getSocket();
        if (io) {
            const restaurant = order.restaurantId;
            const payload = buildDeliverySocketPayload(order, restaurant);
            io.to(rooms.delivery(best.partnerId)).emit('new_order', payload);
            io.to(rooms.delivery(best.partnerId)).emit('play_notification_sound', {
                orderId: payload.orderId,
                orderMongoId: payload.orderMongoId
            });
        }
        await notifyOwnerSafely(
            { ownerType: 'DELIVERY_PARTNER', ownerId: best.partnerId },
            {
                title: 'New order assigned! 🛵',
                body: `You have 30 seconds to accept Order #${order.orderId}.`,
                data: {
                    type: 'new_order',
                    orderId: order.orderId,
                    orderMongoId: order._id.toString(),
                    link: '/delivery'
                }
            }
        );
    } catch (err) {
        logger.error(`SmartDispatch: Failed to notify partner ${best.partnerId}: ${err.message}`);
    }

    // ⏱️ Schedule a timeout check in 30 seconds
    const job = await addOrderJob({
        action: 'DISPATCH_TIMEOUT_CHECK',
        orderMongoId: order._id.toString(),
        orderId: order.orderId,
        partnerId: best.partnerId.toString()
    }, { delay: DISPATCH_OFFER_TIMEOUT_MS }).catch(() => null);
    if (!job) {
        // Queue is off: without this the order would stay locked to a rider who never answers.
        setTimeout(() => {
            processDispatchTimeout(order._id, best.partnerId).catch((err) =>
                logger.error(`SmartDispatch: timeout check failed: ${err.message}`));
        }, DISPATCH_OFFER_TIMEOUT_MS).unref();
    }

    return order;
}

/**
 * Triggered by worker after 30 seconds of zero response.
 */
export async function processDispatchTimeout(orderId, partnerId) {
    // One atomic step, so a rider who accepts at the last moment keeps the order.
    const order = await FoodOrder.findOneAndUpdate(
        {
            _id: orderId,
            'dispatch.status': 'assigned',
            'dispatch.deliveryPartnerId': partnerId,
            'dispatch.acceptedAt': null,
        },
        {
            $set: {
                'dispatch.status': 'unassigned',
                'dispatch.deliveryPartnerId': null,
                'dispatch.offeredTo.$[offer].action': 'timeout',
            },
        },
        {
            arrayFilters: [{ 'offer.partnerId': new mongoose.Types.ObjectId(String(partnerId)), 'offer.action': 'offered' }],
            new: true,
        },
    );
    if (!order) return;

    logger.info(`SmartDispatch: Timeout for order ${order.orderId} (Partner: ${partnerId}). Moving to next.`);
    // 🔄 Recursively try next partner
    await tryAutoAssign(orderId);
}

// ----- User: list, get, cancel -----
export async function listOrdersUser(userId, query) {
  const { page, limit, skip } = buildPaginationOptions(query);
  const filter = { userId: new mongoose.Types.ObjectId(userId) };
  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .populate(
        "restaurantId",
        "restaurantName profileImage area city location rating totalRatings",
      )
      .populate("dispatch.deliveryPartnerId", "name phone rating totalRatings")
      .populate("dispatchPlan.legs.deliveryPartnerId", "name phone rating totalRatings")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);
  return buildPaginatedResult({
    docs: docs.map((doc) => normalizeOrderForClient(doc)),
    total,
    page,
    limit,
  });
}

/** What the restaurant receives for an order. The transaction ledger wins; older orders fall back to order pricing. */
async function buildRestaurantEarning(order) {
  const tx = await FoodTransaction.findOne({ orderId: order._id })
    .select("amounts pricing")
    .lean();
  const itemSubtotal = Number(tx?.pricing?.subtotal ?? order.pricing?.subtotal ?? 0) || 0;
  const packagingFee = Number(tx?.pricing?.packagingFee ?? order.pricing?.packagingFee ?? 0) || 0;
  const commission =
    Number(tx?.amounts?.restaurantCommission ?? order.pricing?.restaurantCommission ?? 0) || 0;
  const amount =
    Number(tx?.amounts?.restaurantShare ?? Math.max(0, itemSubtotal + packagingFee - commission)) || 0;
  return { itemSubtotal, packagingFee, commission, amount };
}

export async function getOrderById(
  orderId,
  { userId, restaurantId, deliveryPartnerId, admin } = {},
) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");
  const order = await FoodOrder.findOne(identity)
    .populate(
      "restaurantId",
      // Owner's number is only for the rider's call button, never for customers.
      `restaurantName profileImage area city location rating totalRatings${deliveryPartnerId ? " ownerPhone" : ""}`,
    )
    .populate("dispatch.deliveryPartnerId", "name phone rating totalRatings profilePhoto")
    .populate("dispatchPlan.legs.deliveryPartnerId", "name phone rating totalRatings profilePhoto")
    .populate("userId", "name phone email")
    .select("+deliveryOtp")
    .lean();
  if (!order) throw new NotFoundError("Order not found");
  await populateQuickOrderSellers(order);
  if (order.restaurantId && !order.restaurantImage) {
    order.restaurantImage = order.restaurantId.profileImage || order.restaurantId.logo || '';
  }

  if (admin) return normalizeOrderForClient(order);

  const orderUserId = order.userId?._id?.toString() || order.userId?.toString();
  const orderRestaurantId = order.restaurantId?._id?.toString() || order.restaurantId?.toString();
  const orderPartnerId = order.dispatch?.deliveryPartnerId?._id?.toString() || order.dispatch?.deliveryPartnerId?.toString();
  const assignedLegPartnerId = deliveryPartnerId
    ? toIdString(getAssignedDispatchLeg(order, deliveryPartnerId)?.deliveryPartnerId)
    : "";

  if (userId && orderUserId !== userId.toString())
    throw new ForbiddenError("Not your order");
  if (restaurantId && orderRestaurantId !== restaurantId.toString())
    throw new ForbiddenError("Not your restaurant order");
  if (
    deliveryPartnerId &&
    orderPartnerId !== deliveryPartnerId.toString() &&
    assignedLegPartnerId !== deliveryPartnerId.toString()
  )
    throw new ForbiddenError("Not assigned to you");

  if (deliveryPartnerId || restaurantId) {
    if (deliveryPartnerId) {
      return buildDeliveryOrderView(order, deliveryPartnerId);
    }
    const out = sanitizeOrderForExternal(order);
    out.restaurantEarning = await buildRestaurantEarning(order);
    return out;
  }

  if (userId) {
    const drop = order.deliveryVerification?.dropOtp || {};
    const secret = String(order.deliveryOtp || "").trim();
    const out = normalizeOrderForClient(order);
    delete out.deliveryOtp;
    out.deliveryVerification = {
      ...(order.deliveryVerification || {}),
      dropOtp: {
        required: Boolean(drop.required),
        verified: Boolean(drop.verified),
      },
    };
    if (drop.required && !drop.verified && secret) {
      out.handoverOtp = secret;
    }
    return out;
  }

  return sanitizeOrderForExternal(order);
}

export async function cancelOrder(orderId, userId, reason, refundTo) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  let order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");

  const orderStatus = String(order.orderStatus || "").trim().toLowerCase();
  const alwaysCancelableStatuses = ["created", "placed", "scheduled"];
  const cancelWindowStatuses = ["confirmed", "preparing", "ready_for_pickup", "picked_up"];
  const dispatchStatus = String(order.dispatch?.status || "").trim().toLowerCase();
  const hasAcceptedDeliveryPartner =
    dispatchStatus === "accepted" ||
    Boolean(order.dispatch?.acceptedAt) ||
    Boolean(order.dispatch?.deliveryPartnerId);
  const canCancelBeforeDispatchStarts =
    ["confirmed", "preparing", "ready_for_pickup"].includes(orderStatus) &&
    !hasAcceptedDeliveryPartner;

  if (!alwaysCancelableStatuses.includes(orderStatus)) {
    const cancelWindowStartEntry = [...(order.statusHistory || [])]
      .reverse()
      .find((entry) => cancelWindowStatuses.includes(String(entry?.to || "").trim().toLowerCase()));
    const cancelWindowStartAt = cancelWindowStartEntry?.at || order.updatedAt || order.createdAt || null;
    const cancelWindowStartMs = cancelWindowStartAt ? new Date(cancelWindowStartAt).getTime() : NaN;
    const isWithinCancelWindow =
      cancelWindowStatuses.includes(orderStatus) &&
      Number.isFinite(cancelWindowStartMs) &&
      Date.now() - cancelWindowStartMs <= USER_CANCEL_EDIT_WINDOW_MS;

    if (!isWithinCancelWindow && !canCancelBeforeDispatchStarts) {
      throw new ValidationError("Order cannot be cancelled");
    }
  }

  const requestedRefundMethod =
    refundTo === "wallet" || refundTo === "gateway" ? refundTo : "gateway";

  // Paid online orders get a pending refund that admin processes, so the 30-second policy can be enforced.
  order = await cancelOrderAtomically(
    order,
    "cancelled_by_user",
    { byRole: "USER", byId: userId, note: reason || "" },
    {
      requestedMethod: requestedRefundMethod,
      requestedByUser: true,
      reason: reason || "",
      role: "USER",
      roleId: userId,
      kind: "cancelled_by_user",
    },
  );
  const isOnlinePaid =
    ONLINE_PAYMENT_METHODS.includes(order.payment?.method) &&
    ["paid", "refunded"].includes(order.payment?.status);

  // Sync mixed order seller legs if applicable
  if (order.orderType === 'mixed' || order.orderType === 'quick') {
    await cancelSellerOrdersForParent(order, "Cancelled by user");
  }

  enqueueOrderEvent("order_cancelled_by_user", {
    orderMongoId: order._id?.toString?.(),
    orderId: order.orderId,
    userId,
    reason: reason || "",
    refundTo: isOnlinePaid ? requestedRefundMethod : undefined,
  });

  // Notify User and Restaurant about the cancellation
  const refundPolicyDetail =
    isOnlinePaid
      ? ` Refund review will follow the cancellation policy: full refund within ${USER_CANCEL_FULL_REFUND_WINDOW_MS / 1000} seconds, otherwise admin may process a partial refund. Requested destination: ${requestedRefundMethod === "wallet" ? "wallet" : "original payment method"}.`
      : "";

  await notifyOwnersSafely(
    [
      { ownerType: "USER", ownerId: userId },
      { ownerType: "RESTAURANT", ownerId: order.restaurantId },
    ],
    {
      title: "Order Cancelled ❌",
      body: `Order #${order.orderId} has been cancelled successfully.${refundPolicyDetail}`,
      image: "https://i.ibb.co/3m2Yh7r/Appzeto-Brand-Image.png",
      data: {
        type: "order_cancelled",
        orderId: String(order.orderId),
        orderMongoId: String(order._id),
      },
    },
  );

  // Real-time: status update via socket
  try {
    const io = getSocket();
    if (io) {
      const payload = {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        message: `Order #${order.orderId} has been cancelled successfully.${refundPolicyDetail}`
      };
      io.to(rooms.user(userId)).emit("order_status_update", payload);
      io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", payload);
    }
  } catch (err) {
    logger.warn(`cancelOrder socket emit failed: ${err?.message || err}`);
  }

  return order.toObject();
}

export async function submitOrderRatings(orderId, userId, dto) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");
  if (String(order.orderStatus) !== "delivered") {
    throw new ValidationError("You can rate only delivered orders");
  }

  const hasDeliveryPartner = !!order.dispatch?.deliveryPartnerId;
  if (hasDeliveryPartner && !dto.deliveryPartnerRating) {
    throw new ValidationError("Delivery partner rating is required");
  }

  const restaurantAlreadyRated = Number.isFinite(
    Number(order?.ratings?.restaurant?.rating),
  );
  const deliveryAlreadyRated = Number.isFinite(
    Number(order?.ratings?.deliveryPartner?.rating),
  );
  if (restaurantAlreadyRated || (hasDeliveryPartner && deliveryAlreadyRated)) {
    throw new ValidationError("Ratings already submitted for this order");
  }

  const now = new Date();
  order.ratings = order.ratings || {};
  order.ratings.restaurant = {
    rating: dto.restaurantRating,
    comment: dto.restaurantComment || "",
    ratedAt: now,
  };

  if (hasDeliveryPartner) {
    order.ratings.deliveryPartner = {
      rating: dto.deliveryPartnerRating,
      comment: dto.deliveryPartnerComment || "",
      ratedAt: now,
    };
  }

  await Promise.all([
    applyAggregateRating(
      FoodRestaurant,
      order.restaurantId,
      dto.restaurantRating,
    ),
    hasDeliveryPartner
      ? applyAggregateRating(
          FoodDeliveryPartner,
          order.dispatch.deliveryPartnerId,
          dto.deliveryPartnerRating,
        )
      : Promise.resolve(),
  ]);

    await order.save();
    enqueueOrderEvent('order_ratings_submitted', {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        userId,
        restaurantRating: dto.restaurantRating,
        deliveryPartnerRating: hasDeliveryPartner ? dto.deliveryPartnerRating : null
    });
}

// ----- Restaurant -----
export async function listOrdersRestaurant(restaurantId, query) {
  const { page, limit, skip } = buildPaginationOptions(query);
  const filter = {
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
    $or: [
      { "payment.method": { $in: ["cash", "wallet"] } },
      { "payment.status": { $in: ["paid", "authorized", "captured", "settled", "refunded"] } },
    ],
  };
  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .populate("userId", "name phone email profileImage")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);
  return buildPaginatedResult({ docs, total, page, limit });
}

export async function updateOrderStatusRestaurant(
  orderId,
  restaurantId,
  orderStatus,
) {
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    throw new ValidationError("Invalid order id");
  }
  if (!mongoose.Types.ObjectId.isValid(restaurantId)) {
    throw new ValidationError("Invalid restaurant id");
  }
  let order = await FoodOrder.findOne({
    _id: new mongoose.Types.ObjectId(orderId),
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
  });
  if (!order) throw new NotFoundError("Order not found");
  const from = order.orderStatus;
  const isCancel = orderStatus === "cancelled_by_restaurant";

  if (!["confirmed", "preparing", "ready_for_pickup", "cancelled_by_restaurant"].includes(orderStatus)) {
    throw new ValidationError("Pickup and delivery are updated by the delivery partner");
  }
  if (isCancel && from === "picked_up") {
    throw new ValidationError("The order is already picked up and cannot be cancelled");
  }
  if (!isCancel && !isPaymentReady(order)) {
    throw new ValidationError("The customer has not completed the online payment yet");
  }
  if (!isStatusAdvance(from, orderStatus)) {
    throw new ValidationError(`Current order status '${from}' is further ahead than '${orderStatus}'. Order cannot be moved backwards or updated after cancellation.`);
  }

  if (isCancel) {
    // The restaurant backed out, so a paid online order is refunded right away.
    order = await cancelOrderAtomically(
      order,
      orderStatus,
      { byRole: "RESTAURANT", byId: restaurantId },
      {
        autoRefund: true,
        reason: "Order cancelled by restaurant",
        role: "RESTAURANT",
        roleId: restaurantId,
        kind: "cancelled_by_restaurant",
      },
    );
    if (order.orderType === "mixed" || order.orderType === "quick") {
      await cancelSellerOrdersForParent(order, "Cancelled by restaurant");
    }
  } else {
    order = await claimOrderStatus(order, orderStatus, { byRole: "RESTAURANT", byId: restaurantId });
  }

  // Real-time: status update to restaurant room.
  try {
    const io = getSocket();
    if (io) {
      console.log(
        `[DEBUG] Emitting status update to restaurant ${restaurantId} and user ${order.userId}: ${orderStatus}`,
      );
      const payload = {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        title: `Order ${order.orderId} updated`,
        message: `Status changed to ${String(orderStatus).replace(/_/g, " ")}`,
      };
      io.to(rooms.restaurant(restaurantId)).emit(
        "order_status_update",
        payload,
      );
      io.to(rooms.user(order.userId)).emit("order_status_update", payload);
    }

    let title = `Order ${order.orderId} updated`;
    let body = `Status changed to ${String(orderStatus).replace(/_/g, " ")}`;

    // Custom messages for customer based on status
    if (orderStatus === "confirmed") {
      title = "Order Accepted! 🧑‍🍳";
      body =
        "The restaurant has accepted your order and is starting to prepare it.";
    } else if (orderStatus === "preparing") {
      title = "Food is being prepared! 🍳";
      body = "Your food is currently being prepared by the restaurant.";
    } else if (orderStatus === "ready_for_pickup" || orderStatus === "ready") {
      title = "Food is ready! 🛍️";
      body = "Your order is ready and waiting to be picked up.";
    } else if (String(orderStatus).includes("cancel")) {
      const isOnlinePaid =
        ONLINE_PAYMENT_METHODS.includes(order.payment?.method) &&
        ["paid", "refunded"].includes(order.payment?.status);
      const refundDetail = isOnlinePaid ? ` Your refund of ₹${order.pricing.total} is being processed and will be credited to your original payment method within 5-7 working days.` : "";
      
      title = "Order Cancelled ❌";
      body = `Unfortunately, your order has been cancelled by the restaurant.${refundDetail}`;
    }

    const acceptedStatuses = ["confirmed", "preparing"];
    const isNewlyAccepted =
      acceptedStatuses.includes(orderStatus) && !acceptedStatuses.includes(from);
    await notifyOwnersSafely(
      [{ ownerType: "USER", ownerId: order.userId }],
      {
        title: title,
        body: body,
        image: "https://i.ibb.co/3m2Yh7r/Appzeto-Brand-Image.png",
        sound: isNewlyAccepted,
        data: {
          ...(isNewlyAccepted ? { orderSound: "restaurant" } : {}),
          type: "order_status_update",
          orderId: order.orderId,
          orderMongoId: order._id?.toString?.() || "",
          orderStatus: String(orderStatus || ""),
          link: `/food/user/orders/${order._id?.toString?.() || ""}`,
        },
      },
    );

    await notifyOwnersSafely(
      [{ ownerType: "RESTAURANT", ownerId: restaurantId }],
      {
        title: title,
        body: body,
        image: "https://i.ibb.co/3m2Yh7r/Appzeto-Brand-Image.png",
        data: {
          type: "order_status_update",
          orderId: order.orderId,
          orderMongoId: order._id?.toString?.() || "",
          orderStatus: String(orderStatus || ""),
          link: `/restaurant/orders/${order._id?.toString?.() || ""}`,
        },
      },
    );

    const assignedRiderId = order.dispatch?.deliveryPartnerId;
    if (assignedRiderId) {
      let riderTitle = `Order updated`;
      let riderBody = `The order status is now ${String(orderStatus).replace(/_/g, " ")}.`;

      if (String(orderStatus).includes("cancel")) {
        riderTitle = "Order Cancelled ❌";
        riderBody = `The order has been cancelled. Please stop your current task.`;
      }

      await notifyOwnersSafely(
        [{ ownerType: "DELIVERY_PARTNER", ownerId: assignedRiderId }],
        {
          title: riderTitle,
          body: riderBody,
          image: "https://i.ibb.co/3m2Yh7r/Appzeto-Brand-Image.png",
          data: {
            type: "order_status_update",
            orderId: order.orderId,
            orderMongoId: order._id?.toString?.() || "",
            orderStatus: String(orderStatus || ""),
            link: `/delivery/orders/${order._id?.toString?.() || ""}`,
          },
        },
      );
    }
  } catch (err) {
    console.error("[DEBUG] Error emitting status update to restaurant:", err);
  }

  // Real-time: delivery request / ready notifications.
  try {
    const io = getSocket();
    if (io) {
      // On accept (confirmed or preparing) -> request delivery partners.
      const isInitialDispatchTrigger = order.isCustomCake
        ? ((String(orderStatus) === "ready_for_pickup" || String(orderStatus) === "ready") && (String(from) !== "ready_for_pickup" && String(from) !== "ready"))
        : ((String(orderStatus) === "preparing" || String(orderStatus) === "confirmed") && (String(from) !== "preparing" && String(from) !== "confirmed"));

      if (isInitialDispatchTrigger) {
        console.log(
          `[DEBUG] Order ${order.orderId} status changed to '${orderStatus}'. Triggering delivery dispatch.`,
        );
        // If auto dispatch, try assign now.
        if (
          order.dispatch?.status === "unassigned" &&
          order.dispatch?.modeAtCreation === "auto"
        ) {
          try {
            console.log(`[DEBUG] Auto-assigning order ${order.orderId}`);
            await tryAutoAssign(order._id);
            // Refresh order state from DB after auto-assignment
            order = await FoodOrder.findById(order._id); 
          } catch (err) {
            console.error(
              `[DEBUG] Auto-assign failed for order ${order.orderId}:`,
              err,
            );
          }
        }

        const restaurant = await FoodRestaurant.findById(order.restaurantId)
          .select("restaurantName location addressLine1 area city state")
          .lean();
        const payload = buildDeliverySocketPayload(order, restaurant);

        // If assigned, notify assigned partner only.
        const assignedId =
          order.dispatch?.deliveryPartnerId?.toString?.() ||
          order.dispatch?.deliveryPartnerId;
        if (assignedId && order.dispatch?.status === "assigned") {
          console.log(
            `[DEBUG] Order ${order.orderId} assigned to ${assignedId}. Notifying.`,
          );
          io.to(rooms.delivery(assignedId)).emit("new_order", payload);
          io.to(rooms.delivery(assignedId)).emit("play_notification_sound", {
            orderId: payload.orderId,
            orderMongoId: payload.orderMongoId,
          });
          await notifyOwnerSafely(
            { ownerType: "DELIVERY_PARTNER", ownerId: assignedId },
            {
              title: "New delivery task",
              body: `Order ${payload.orderId} is assigned to you.`,
              data: {
                type: "new_order",
                orderId: payload.orderId,
                orderMongoId: payload.orderMongoId,
                link: "/delivery",
              },
            },
          );
        } else {
          // Broadcast to nearby online partners so someone can accept/claim.
          console.log(
            `[DEBUG] Searching for nearby partners for order ${order.orderId}`,
          );
          const { partners } = await listNearbyOnlineDeliveryPartners(
            order.restaurantId,
            { maxKm: 15, limit: 25 },
          );
          console.log(
            `[DEBUG] Found ${partners.length} partners: ${JSON.stringify(partners)}`,
          );
          for (const p of partners) {
            const targetRoom = rooms.delivery(p.partnerId);
            console.log(
              `[DEBUG] Emitting new_order_available and new_order to room: ${targetRoom}`,
            );
            io.to(targetRoom).emit("new_order", {
              ...payload,
              pickupDistanceKm: p.distanceKm,
            });
            io.to(targetRoom).emit("new_order_available", {
              ...payload,
              pickupDistanceKm: p.distanceKm,
            });
          }
          await notifyOwnersSafely(
            partners.slice(0, 5).map((p) => ({
              ownerType: "DELIVERY_PARTNER",
              ownerId: p.partnerId,
            })),
            {
              title: "New delivery order available",
              body: `Order ${payload.orderId} is available near ${restaurant?.restaurantName || "your area"}.`,
              data: {
                type: "new_order_available",
                orderId: payload.orderId,
                orderMongoId: payload.orderMongoId,
                link: "/delivery",
              },
            },
          );
          // Also trigger a generic sound event for the first few partners.
          for (const p of partners.slice(0, 5)) {
            io.to(rooms.delivery(p.partnerId)).emit("play_notification_sound", {
              orderId: payload.orderId,
              orderMongoId: payload.orderMongoId,
            });
          }
        }
      }

            // When ready for pickup -> ping assigned delivery partner.
            if (String(orderStatus) === 'ready_for_pickup' && String(from) !== 'ready_for_pickup' && !order.isCustomCake) {
                console.log(`[DEBUG] Order ${order.orderId} changed to 'ready_for_pickup'.`);
                const assignedId = order.dispatch?.deliveryPartnerId?.toString?.() || order.dispatch?.deliveryPartnerId;
                if (assignedId) {
                    console.log(`[DEBUG] Notifying assigned partner ${assignedId} that order is ready.`);
                    const restaurant = await FoodRestaurant.findById(order.restaurantId).select('restaurantName location addressLine1 area city state').lean();
                    const payload = buildDeliverySocketPayload(order, restaurant);
                    io.to(rooms.delivery(assignedId)).emit('order_ready', payload);
                } else {
                    console.log(`[DEBUG] Order ${order.orderId} is ready but no partner assigned.`);
                }
            }
        }
    } catch (err) {
        console.error('[DEBUG] Error in delivery notification logic:', err);
    }

    enqueueOrderEvent('restaurant_order_status_updated', {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        restaurantId,
        from,
        to: orderStatus
    });

    return order.toObject();
}

/**
 * Manually re-trigger delivery partner search for a restaurant order.
 * Only allowed if status is preparing/ready and no partner has accepted yet.
 */
export async function resendDeliveryNotificationRestaurant(orderId, restaurantId) {
    const order = await FoodOrder.findOne({
        _id: new mongoose.Types.ObjectId(orderId),
        restaurantId: new mongoose.Types.ObjectId(restaurantId)
    });

    if (!order) throw new NotFoundError('Order not found');

    // Only allow if order is still active and not already terminal
    const activeStatuses = ['confirmed', 'preparing', 'ready_for_pickup', 'ready'];
    if (!activeStatuses.includes(order.orderStatus)) {
        throw new ValidationError(`Cannot resend notification for order in status: ${order.orderStatus}`);
    }

    // Guard: don't disrupt an active assignment that was already accepted
    if (order.dispatch?.status === 'accepted') {
        throw new ValidationError('A delivery partner has already accepted this order.');
    }

    // Reset dispatch state to unassigned to allow tryAutoAssign to start fresh
    order.dispatch.status = 'unassigned';
    order.dispatch.deliveryPartnerId = null;
    // Clear previously offered partners to give everyone a fresh chance when resending manually.
    order.dispatch.offeredTo = [];
    
    await order.save();

    // Trigger smart dispatch logic immediately
    const { tryAutoAssign } = await import('./order-dispatch.service.js');
    const dispatchRes = await tryAutoAssign(order._id, { attempt: 3 });
    return {
      success: true,
      notifiedCount: dispatchRes?.notifiedCount || 0
    };
}

export async function getCurrentTripDelivery(deliveryPartnerId) {
  if (!deliveryPartnerId) throw new ValidationError("Delivery partner ID required");
  const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
  
  // Find the active order assigned to or accepted by this rider.
  const order = await FoodOrder.findOne({
    $or: [
      { "dispatch.deliveryPartnerId": partnerId },
      { "dispatchPlan.legs": { $elemMatch: { deliveryPartnerId: partnerId } } },
    ],
    orderStatus: {
      $in: ["confirmed", "preparing", "ready_for_pickup", "picked_up", "reached_pickup", "reached_drop"]
    }
  })
    .populate({ path: "restaurantId", select: "restaurantName name phone ownerPhone location addressLine1 area city state profileImage" })
    .populate({ path: "userId", select: "name phone" })
    .sort({ updatedAt: -1 })
    .lean();

  if (!order) return null;
  await populateQuickOrderSellers(order);
  return buildDeliveryOrderView(order, deliveryPartnerId);
}

// ----- Delivery: available, accept, reject, status -----
export async function listOrdersAvailableDelivery(deliveryPartnerId, query) {
  const { page, limit, skip } = buildPaginationOptions(query);
  const partnerObjectId = new mongoose.Types.ObjectId(deliveryPartnerId);
  const filter = {
    $or: [
      {
        "dispatch.status": "unassigned",
        orderStatus: { $in: ["confirmed", "preparing", "ready_for_pickup"] },
      },
      {
        "dispatch.deliveryPartnerId": partnerObjectId,
        orderStatus: {
          $nin: [
            "delivered",
            "cancelled_by_user",
            "cancelled_by_restaurant",
            "cancelled_by_admin",
          ],
        },
      },
      {
        "dispatchPlan.legs": {
          $elemMatch: {
            deliveryPartnerId: partnerObjectId,
          },
        },
        orderStatus: {
          $nin: [
            "delivered",
            "cancelled_by_user",
            "cancelled_by_restaurant",
            "cancelled_by_admin",
          ],
        },
      },
    ],
  };

  const orders = await FoodOrder.find(filter)
    .sort({ createdAt: -1 })
    .populate("userId", "name phone email")
    .populate("restaurantId", "restaurantName name address phone ownerPhone location profileImage")
    .lean();

  await populateQuickOrderSellers(orders);

  const isMarketplaceOrder = (order) =>
    order?.dispatch?.status === "unassigned" &&
    ["confirmed", "preparing", "ready_for_pickup"].includes(order?.orderStatus);
  const rider = await FoodDeliveryPartner.findById(partnerObjectId).select(RIDER_ZONE_FIELDS).lean();
  // Open orders are shown only to riders of the pickup's zone; the rider's own orders always stay.
  const openInZone = new Set(
    await filterOrdersInRiderZone(orders.filter(isMarketplaceOrder), rider),
  );

  const docs = [];
  for (const order of orders) {
    if (openInZone.has(order) || isOrderAssignedToDeliveryPartner(order, deliveryPartnerId)) {
      docs.push(buildDeliveryOrderView(order, deliveryPartnerId));
    }
  }

  return buildPaginatedResult({
    docs: docs.slice(skip, skip + limit),
    total: docs.length,
    page,
    limit,
  });
}
export async function acceptOrderDelivery(orderId, deliveryPartnerId, body = {}) {
  const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  let order = await FoodOrder.findOne({
    ...identity,
    orderStatus: {
      $nin: [
        "delivered",
        "cancelled_by_user",
        "cancelled_by_restaurant",
        "cancelled_by_admin",
      ],
    },
    $or: [
      { "dispatch.status": "unassigned" },
      { "dispatch.deliveryPartnerId": partnerId },
      { "dispatchPlan.legs": { $elemMatch: { deliveryPartnerId: partnerId } } },
    ],
  });

  if (!order) throw new NotFoundError("Order not found");

  if (
    !["confirmed", "preparing", "ready_for_pickup", "picked_up"].includes(
      order.orderStatus,
    )
  ) {
    throw new ValidationError("Order not ready for delivery assignment");
  }

  const wasUnassigned =
    order.dispatch?.status === "unassigned" ||
    !order.dispatch?.deliveryPartnerId;
  if (
    !wasUnassigned &&
    order.dispatch.deliveryPartnerId?.toString() !==
      deliveryPartnerId.toString()
  ) {
    throw new ForbiddenError("Not your order");
  }

  const from = order.dispatch?.status || "unassigned";
  const isRetry = from === "accepted" && !wasUnassigned;
  if (!isRetry) {
    // Several riders see the same offer: only the first one may take it, and only while it is active.
    const now = new Date();
    const claimed = await FoodOrder.findOneAndUpdate(
      {
        _id: order._id,
        orderStatus: { $in: ["confirmed", "preparing", "ready_for_pickup", "picked_up"] },
        "dispatch.status": { $ne: "accepted" },
        "dispatch.deliveryPartnerId": { $in: [null, partnerId] },
      },
      {
        $set: {
          "dispatch.deliveryPartnerId": partnerId,
          "dispatch.status": "accepted",
          "dispatch.assignedAt": order.dispatch?.assignedAt || now,
          "dispatch.acceptedAt": now,
        },
        $push: {
          statusHistory: { at: now, byRole: "DELIVERY_PARTNER", byId: partnerId, from, to: "accepted", note: "" },
        },
      },
      { new: true },
    );
    if (!claimed) throw new ForbiddenError("This order was already claimed by someone else or is no longer available");
    order = claimed;
  }

  emitOrderClaimedToOtherPartners(order, {
    acceptedBy: deliveryPartnerId,
    candidatePartnerIds: [
      ...(order.dispatch?.offeredTo || []).map((entry) => entry?.partnerId),
    ],
  });

  await order.populate('restaurantId');

  try {
      const rest = order.restaurantId;
      const userLoc = order.deliveryAddress?.location?.coordinates;
      const restLoc = rest?.location?.coordinates;

      if (restLoc?.[0] && userLoc?.[0]) {
          const polyline = await fetchPolyline(
              { lat: restLoc[1], lng: restLoc[0] },
              { lat: userLoc[1], lng: userLoc[0] }
          );

          const db = getFirebaseDB();
          if (db) {
              const orderRef = db.ref(`active_orders/${order.orderId}`);
              await orderRef.set({
                  polyline,
                  lat: restLoc[1],
                  lng: restLoc[0],
                  boy_lat: restLoc[1],
                  boy_lng: restLoc[0],
                  restaurant_lat: restLoc[1],
                  restaurant_lng: restLoc[0],
                  customer_lat: userLoc[1],
                  customer_lng: userLoc[0],
                  status: 'accepted',
                  last_updated: Date.now()
              }).catch(e => logger.error(`Firebase orderRef set error: ${e.message}`));
          }
      }
  } catch (err) {
      logger.error(`Error initializing Firebase order tracking: ${err.message}`);
  }

  await foodTransactionService.updateTransactionRider(order._id, deliveryPartnerId);

  try {
    const io = getSocket();
    if (io) {
      io.to(rooms.delivery(deliveryPartnerId)).emit("order_status_update", {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        dispatchStatus: order.dispatch?.status,
      });
      io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        dispatchStatus: order.dispatch?.status,
      });
      io.to(rooms.user(order.userId)).emit("order_status_update", {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        dispatchStatus: order.dispatch?.status,
      });
    }
  } catch (e) {
    logger.warn(`Socket emit on acceptOrderDelivery failed: ${e?.message || e}`);
  }

  if (!isRetry && order.userId) {
    void notifyOwnerSafely(
      { ownerType: "USER", ownerId: order.userId },
      {
        title: "Delivery partner assigned! 🛵",
        body: `A delivery partner has accepted your order #${order.orderId}.`,
        sound: true,
        data: {
          type: "order_status_update",
          orderSound: "delivery",
          orderId: String(order.orderId),
          orderMongoId: String(order._id),
          link: `/food/user/orders/${order._id}`,
        },
      },
    );
  }

  enqueueOrderEvent("delivery_assigned", {
    orderMongoId: order._id?.toString?.(),
    orderId: order.orderId,
    deliveryPartnerId,
    dispatchStatus: order.dispatch?.status,
  });

  return getOrderById(order._id, { deliveryPartnerId });
}
export async function rejectOrderDelivery(orderId, deliveryPartnerId) {
    const identity = buildOrderIdentityFilter(orderId);
    if (!identity) throw new ValidationError('Order id required');
    const order = await FoodOrder.findOne(identity);
    if (!order) throw new NotFoundError('Order not found');
    assertOrderIsActive(order);
    if (order.orderStatus === 'picked_up') {
      throw new ValidationError('You already picked up this order. Please contact support if you cannot deliver it.');
    }

    if (order.dispatch.deliveryPartnerId?.toString() !== deliveryPartnerId.toString()) throw new ForbiddenError('Not your order');
    
    const offer = order.dispatch.offeredTo.find(o => String(o.partnerId) === String(deliveryPartnerId) && o.action === 'offered');
    if (offer) offer.action = 'rejected';
    // Remember the refusal even if the rider picked the order from the open list, so it isn't offered back to them.
    else order.dispatch.offeredTo.push({ partnerId: deliveryPartnerId, at: new Date(), action: 'rejected' });

    order.dispatch.status = 'unassigned';
    order.dispatch.deliveryPartnerId = null;
    order.dispatch.assignedAt = undefined;
    order.dispatch.acceptedAt = undefined;
    pushStatusHistory(order, { byRole: 'DELIVERY_PARTNER', byId: deliveryPartnerId, from: 'assigned', to: 'unassigned', note: 'Rejected' });
    await order.save();
    
    enqueueOrderEvent('delivery_rejected', {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        deliveryPartnerId
    });

    await foodTransactionService.updateTransactionRider(order._id, null);

    if (order.dispatch.modeAtCreation === 'auto') void tryAutoAssign(order._id).catch(err => logger.error(`SmartDispatch: Auto-assign after reject failed: ${err.message}`));

    return order.toObject();
}
export async function confirmReachedPickupDelivery(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");
  if (!isOrderAssignedToDeliveryPartner(order, deliveryPartnerId)) {
    throw new ForbiddenError("Not your order");
  }
  assertOrderIsActive(order);

  // Idempotent: if already at/after pickup, keep success.
  const currentPhase = order.deliveryState?.currentPhase || "";
  const currentStatus = order.deliveryState?.status || "";
  if (
    order.orderStatus === "picked_up" ||
    currentPhase === "at_pickup" ||
    currentStatus === "reached_pickup"
  ) {
    return order.toObject();
  }

  const from = currentStatus || currentPhase || order.orderStatus;
  order.deliveryState = {
    ...(order.deliveryState?.toObject?.() || order.deliveryState || {}),
    currentPhase: "at_pickup",
    status: "reached_pickup",
    reachedPickupAt: order.deliveryState?.reachedPickupAt || new Date(),
  };
  pushStatusHistory(order, {
    byRole: "DELIVERY_PARTNER",
    byId: deliveryPartnerId,
    from,
    to: "reached_pickup",
    note: "Reached pickup location",
  });
  await order.save();

  // Notify
  emitOrderUpdate(order, deliveryPartnerId);

  // Notify Restaurant about rider arrival
  try {
    const restaurant = await FoodRestaurant.findById(order.restaurantId).select("restaurantName").lean();
    const partner = await FoodDeliveryPartner.findById(deliveryPartnerId).select("name").lean();
    
    await notifyOwnersSafely(
      [{ ownerType: "RESTAURANT", ownerId: order.restaurantId }],
      {
        title: "Rider Arrived! 🛵",
        body: `${partner?.name || "The delivery partner"} has arrived at your restaurant to pick up the order.`,
        image: "https://i.ibb.co/3m2Yh7r/Appzeto-Brand-Image.png",
        data: {
          type: "rider_arrived",
          orderId: String(order.orderId),
          orderMongoId: String(order._id),
          partnerName: partner?.name || ""
        }
      }
    );
  } catch (err) {
    console.error("[DEBUG] Error notifying restaurant about rider arrival:", err);
  }

    enqueueOrderEvent('reached_pickup', {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        deliveryPartnerId,
        orderStatus: order.orderStatus,
        deliveryPhase: order.deliveryState?.currentPhase,
        deliveryStatus: order.deliveryState?.status
    });
    return order.toObject();
}

/**
 * Slide to confirm pickup (Bill uploaded)
 */
export async function confirmPickupDelivery(
  orderId,
  deliveryPartnerId,
  billImageUrl,
) {
  const identity = buildOrderIdentityFilter(orderId);
  let order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");
  if (!isOrderAssignedToDeliveryPartner(order, deliveryPartnerId)) {
    throw new ForbiddenError("Not your order");
  }

  assertOrderIsActive(order);
  if (order.orderStatus === "picked_up") return order.toObject();
  if (!["confirmed", "preparing", "ready_for_pickup"].includes(order.orderStatus)) {
    throw new ValidationError("The order is not ready for pickup yet");
  }

  order = await claimOrderStatus(order, "picked_up", {
    byRole: "DELIVERY_PARTNER",
    byId: deliveryPartnerId,
    note: "Order picked up",
    set: {
      "deliveryState.currentPhase": "en_route_to_delivery",
      "deliveryState.status": "picked_up",
      "deliveryState.pickedUpAt": new Date(),
      ...(billImageUrl ? { "deliveryState.billImageUrl": String(billImageUrl) } : {}),
    },
  });
  await syncSellerLegsSafely(order, "picked_up");

    emitOrderUpdate(order, deliveryPartnerId);
    enqueueOrderEvent('picked_up', {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        deliveryPartnerId,
        billImageUrl: billImageUrl || null
    });
    return order.toObject();
}

export async function confirmReachedDropDelivery(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity).select("+deliveryOtp");
  if (!order) throw new NotFoundError("Order not found");
  if (!isOrderAssignedToDeliveryPartner(order, deliveryPartnerId)) {
    throw new ForbiddenError("Not your order");
  }
  assertOrderIsActive(order);
  if (order.orderStatus !== "picked_up") {
    throw new ValidationError("Confirm the pickup first");
  }

  if (order.deliveryVerification?.dropOtp?.verified) {
    emitOrderUpdate(order, deliveryPartnerId);
    return sanitizeOrderForExternal(order);
  }

  const alreadyAtDrop =
    order.deliveryState?.currentPhase === "at_drop" ||
    order.deliveryState?.status === "reached_drop";
  const fromPhase =
    order.deliveryState?.status ||
    order.deliveryState?.currentPhase ||
    order.orderStatus ||
    "";

  const existingOtp = String(order.deliveryOtp || "").trim();
  if (!alreadyAtDrop || !existingOtp) {
    order.deliveryOtp = generateFourDigitDeliveryOtp();
    order.deliveryVerification = {
      ...(order.deliveryVerification?.toObject?.() ||
        order.deliveryVerification ||
        {}),
      dropOtp: { required: true, verified: false },
    };
  }

  order.deliveryState = {
    ...(order.deliveryState?.toObject?.() || order.deliveryState || {}),
    currentPhase: "at_drop",
    status: "reached_drop",
    reachedDropAt: order.deliveryState?.reachedDropAt || new Date(),
  };

  if (!alreadyAtDrop) {
    pushStatusHistory(order, {
      byRole: "DELIVERY_PARTNER",
      byId: deliveryPartnerId,
      from: fromPhase,
      to: "reached_drop",
      note: "Reached drop location",
    });
  }

  await order.save();

    const plainOtp = String(order.deliveryOtp || '').trim();
    emitDeliveryDropOtpToUser(order, plainOtp);
    emitOrderUpdate(order, deliveryPartnerId);
    enqueueOrderEvent('reached_drop', {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        deliveryPartnerId,
        dropOtpRequired: order.deliveryVerification?.dropOtp?.required ?? true,
        dropOtpVerified: order.deliveryVerification?.dropOtp?.verified ?? false
    });
    return sanitizeOrderForExternal(order);
}

/** Handover OTP for the customer who placed the order. */
export async function getDropOtpUser(orderId, userId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  }).select("+deliveryOtp");
  if (!order) throw new NotFoundError("Order not found");

  const dropOtp = order.deliveryVerification?.dropOtp;
  const otp = String(order.deliveryOtp || "").trim();
  return {
    otp: dropOtp?.required && !dropOtp?.verified && otp ? otp : null,
    required: Boolean(dropOtp?.required),
    verified: Boolean(dropOtp?.verified),
  };
}

/** A seller-side hiccup must not stop the rider; the seller's own screens reconcile later as well. */
async function syncSellerLegsSafely(order, status) {
  if (!["quick", "mixed"].includes(order.orderType)) return;
  try {
    await syncSellerOrderFromDelivery(order._id, status);
  } catch (err) {
    logger.error(`Seller leg sync failed for order ${order.orderId}: ${err?.message || err}`);
  }
}

/** Sends the current handover OTP to the customer again (in-app + push). The OTP is never returned to the rider. */
export async function resendDropOtpDelivery(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity).select("+deliveryOtp");
  if (!order) throw new NotFoundError("Order not found");
  if (!isOrderAssignedToDeliveryPartner(order, deliveryPartnerId)) {
    throw new ForbiddenError("Not your order");
  }

  const dropOtp = order.deliveryVerification?.dropOtp;
  if (dropOtp?.verified) throw new ValidationError("OTP is already verified");

  const plainOtp = String(order.deliveryOtp || "").trim();
  if (!dropOtp?.required || !plainOtp) {
    throw new ValidationError("Confirm reached drop first.");
  }

  emitDeliveryDropOtpToUser(order, plainOtp);
  if (order.userId) {
    await notifyOwnerSafely(
      { ownerType: "USER", ownerId: order.userId },
      {
        title: "Delivery OTP",
        body: `Your handover OTP is ${plainOtp}. Share it with your delivery partner to receive the order.`,
        data: {
          type: "delivery_drop_otp",
          orderId: String(order.orderId || order.order_id || order._id),
          orderMongoId: String(order._id),
        },
      },
    );
  }
  return { sent: true };
}

export async function verifyDropOtpDelivery(orderId, deliveryPartnerId, otp) {
  const identity = buildOrderIdentityFilter(orderId);
  const order = await FoodOrder.findOne(identity).select("+deliveryOtp");
  if (!order) throw new NotFoundError("Order not found");
  if (!isOrderAssignedToDeliveryPartner(order, deliveryPartnerId)) {
    throw new ForbiddenError("Not your order");
  }

  const otpStr = String(otp || "").trim();
  if (!otpStr) throw new ValidationError("OTP is required");

  if (!order.deliveryVerification?.dropOtp?.required) {
    throw new ValidationError(
      "OTP verification is not active for this order. Confirm reached drop first.",
    );
  }
  if (order.deliveryVerification?.dropOtp?.verified) {
    return { order: sanitizeOrderForExternal(order) };
  }

  const expected = String(order.deliveryOtp || "").trim();
  if (!expected || expected !== otpStr) {
    throw new ValidationError(
      "Invalid OTP. Ask the customer for the code shown in their app.",
    );
  }

  // Use direct path assignment for robustness in Mongoose change detection
  if (!order.deliveryVerification) order.deliveryVerification = { dropOtp: {} };
  order.deliveryVerification.dropOtp.verified = true;
  order.markModified('deliveryVerification.dropOtp.verified');
  
  order.deliveryOtp = "";
  await order.save();

    emitOrderUpdate(order, deliveryPartnerId);
    enqueueOrderEvent('drop_otp_verified', {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        deliveryPartnerId
    });
    return { order: sanitizeOrderForExternal(order) };
}

export async function completeDelivery(orderId, deliveryPartnerId, body = {}) {
  const identity = buildOrderIdentityFilter(orderId);
  let order = await FoodOrder.findOne(identity).select("+deliveryOtp");
  if (!order) throw new NotFoundError("Order not found");
  if (!isOrderAssignedToDeliveryPartner(order, deliveryPartnerId)) {
    throw new ForbiddenError("Not your order");
  }
  // The rider app retries on a bad network: repeating a finished delivery succeeds without doing it again.
  if (order.orderStatus === "delivered") return sanitizeOrderForExternal(order);
  assertOrderIsActive(order);
  if (order.orderStatus !== "picked_up") {
    throw new ValidationError("Confirm the pickup before completing the delivery");
  }

  const { otp, ratings, paymentMode } = body;

  const dropOtp = order.deliveryVerification?.dropOtp;
  if (!dropOtp?.required) {
    throw new ValidationError("Confirm that you reached the customer first");
  }
  if (!dropOtp.verified) {
    const expected = String(order.deliveryOtp || "").trim();
    if (!expected || expected !== String(otp || "").trim()) {
      throw new ValidationError(
        otp
          ? "Invalid OTP. Ask the customer for the code shown in their app."
          : "Customer handover OTP is required. Verify the OTP from the customer before completing delivery.",
      );
    }
  }

  const prevPayStatus = order.payment.status;
  const payMethod = await resolveCollectedPaymentMethod(order, paymentMode);

  // Online tip goes to the rider's wallet. A cash tip is already in the rider's hand.
  const deliveryTip = Number(order.pricing?.deliveryTip || 0);
  const riderTip = payMethod !== "cash" ? deliveryTip : 0;
  const riderEarning = Number(order.riderEarning || 0) + riderTip;

  order = await claimOrderStatus(order, "delivered", {
    byRole: "DELIVERY_PARTNER",
    byId: deliveryPartnerId,
    note: "Delivery completed successfully",
    set: {
      "payment.method": payMethod,
      "payment.status": "paid",
      riderEarning,
      riderTip,
      "deliveryState.currentPhase": "delivered",
      "deliveryState.status": "delivered",
      "deliveryState.deliveredAt": new Date(),
      "deliveryVerification.dropOtp.verified": true,
      deliveryOtp: "",
      // Split orders have no single rider; whoever hands over is responsible for the collected cash.
      ...(order.dispatch?.deliveryPartnerId
        ? {}
        : { "dispatch.deliveryPartnerId": new mongoose.Types.ObjectId(String(deliveryPartnerId)) }),
    },
  });

  if (ratings) {
    order.ratings = {
       ...(order.ratings?.toObject?.() || order.ratings || {}),
       ...ratings
    };
    await order.save({ validateModifiedOnly: true }).catch((err) =>
      logger.warn(`Ratings not saved for order ${order.orderId}: ${err?.message || err}`),
    );
  }

  await FoodTransaction.updateOne(
    { orderId: order._id },
    { $set: { "amounts.riderShare": riderEarning } },
  );
  await foodTransactionService.updateTransactionStatus(
    order._id,
    payMethod === "cash" ? "cod_marked_paid_on_delivery" : "payment_snapshot_sync",
    {
      status: 'captured',
      paymentMethod: payMethod,
      recordedByRole: "DELIVERY_PARTNER",
      recordedById: deliveryPartnerId,
      note: `Delivery completed. Prev status: ${prevPayStatus}`
    },
  );
  await syncSellerLegsSafely(order, "delivered");

  emitOrderUpdate(order, deliveryPartnerId);
  enqueueOrderEvent('delivery_completed', {
      orderMongoId: order._id?.toString?.(),
      orderId: order.orderId,
      deliveryPartnerId,
      payMethod,
      prevPayStatus,
      paymentStatus: order.payment?.status
  });
  return sanitizeOrderForExternal(order);
}

/**
 * How a delivery was actually paid. Prepaid orders stay prepaid whatever the rider app sends. For
 * COD, a QR the customer already paid always wins over "cash", so the rider never owes that amount.
 */
async function resolveCollectedPaymentMethod(order, paymentMode) {
  const method = order.payment.method;
  if (!["cash", "razorpay_qr"].includes(method)) {
    if (order.payment.status !== "paid") throw new ValidationError("Online payment is not completed for this order");
    return method;
  }

  const linkId = order.payment.qr?.paymentLinkId;
  if (method === "razorpay_qr") {
    await syncRazorpayQrPayment(order);
    if (order.payment.status === "paid") return "razorpay_qr";
  }
  if (paymentMode === "qr" || (method === "razorpay_qr" && paymentMode !== "cash")) {
    throw new ValidationError("QR payment not verified yet");
  }

  if (method === "razorpay_qr" && linkId && !(await cancelPaymentLink(linkId))) {
    // The link could not be closed, possibly because the customer paid it a moment ago.
    await syncRazorpayQrPayment(order);
    if (order.payment.status === "paid") return "razorpay_qr";
  }
  return "cash";
}

function emitOrderUpdate(order, deliveryPartnerId) {
  try {
    const io = getSocket();
    if (io) {
      const dv =
        order.deliveryVerification?.toObject?.() || order.deliveryVerification;
      const payload = {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        deliveryState: order.deliveryState,
        deliveryVerification: dv,
      };
      io.to(rooms.delivery(deliveryPartnerId)).emit(
        "order_status_update",
        payload,
      );
      io.to(rooms.restaurant(order.restaurantId)).emit(
        "order_status_update",
        payload,
      );
      io.to(rooms.user(order.userId)).emit("order_status_update", payload);
    }
    if (order.orderStatus === "delivered") {
      let riderTitle = `Order deliverd! 🏁`;
      let riderBody = `The order has been marked as delivered.`;

      // Special message for COD payment collection
      if (order.payment?.method === "cash") {
        riderTitle = "Payment Collected! 💵";
        riderBody = `You have collected ₹${order.pricing?.total || 0} cash for the order.`;
      }

      void notifyOwnerSafely(
        { ownerType: "USER", ownerId: order.userId },
        {
          title: `Order #${order.orderId} delivered! ✅`,
          body: order.orderType === 'quick' ? `Hope you enjoyed your shopping!` : `Hope you enjoyed your meal!`,
          data: {
            type: "order_status_update",
            orderId: order.orderId,
            orderMongoId: order._id?.toString?.() || "",
            orderStatus: "delivered",
            link: `/food/user/orders/${order._id?.toString?.() || ""}`,
          },
        }
      );

      void notifyOwnerSafely(
        { ownerType: "RESTAURANT", ownerId: order.restaurantId },
        {
          title: `Order Delivered! ✅`,
          body: `The order has been successfully delivered to the customer.`,
          data: {
            type: "order_status_update",
            orderId: order.orderId,
            orderMongoId: order._id?.toString?.() || "",
            orderStatus: "delivered",
            link: `/restaurant/orders/${order._id?.toString?.() || ""}`,
          },
        }
      );

      void notifyOwnerSafely(
        { ownerType: "DELIVERY_PARTNER", ownerId: deliveryPartnerId },
        {
          title: riderTitle,
          body: riderBody,
          data: {
            type: "order_completed",
            orderId: order.orderId,
            orderMongoId: order._id?.toString?.() || "",
            paymentMethod: order.payment?.method,
            amountCollected: String(order.pricing?.total || 0),
            link: `/delivery/orders/${order._id?.toString?.() || ""}`,
          },
        }
      );
    } else if (order.orderStatus === "picked_up") {
      void notifyOwnerSafely(
        { ownerType: "USER", ownerId: order.userId },
        {
          title: `Order Picked Up! 🛵`,
          body: `Your order has been picked up and is on the way.`,
          data: {
            type: "order_status_update",
            orderId: order.orderId,
            orderMongoId: order._id?.toString?.() || "",
            orderStatus: "picked_up",
            link: `/food/user/orders/${order._id?.toString?.() || ""}`,
          },
        }
      );

      void notifyOwnerSafely(
        { ownerType: "RESTAURANT", ownerId: order.restaurantId },
        {
          title: `Order Picked Up! 🛵`,
          body: `The delivery partner has picked up the order.`,
          data: {
            type: "order_status_update",
            orderId: order.orderId,
            orderMongoId: order._id?.toString?.() || "",
            orderStatus: "picked_up",
            link: `/restaurant/orders/${order._id?.toString?.() || ""}`,
          },
        }
      );
    }
  } catch (e) {
    console.error("Error emitting order update:", e);
  }
}

export async function updateOrderStatusDelivery(orderId, deliveryPartnerId, orderStatus) {
    // Delivery needs the OTP and payment checks, cancelling is not the rider's call.
    if (orderStatus === 'picked_up') return confirmPickupDelivery(orderId, deliveryPartnerId);
    throw new ValidationError('Use the pickup / drop / complete steps to update this order');
}

// ----- COD QR collection -----
export async function createCollectQr(
  orderId,
  deliveryPartnerId,
  customerInfo = {},
) {
  const query = mongoose.Types.ObjectId.isValid(orderId) ? { _id: orderId } : { orderId };
  const order = await FoodOrder.findOne(query)
    .populate("userId", "name email phone")
    .lean();
  if (!order) throw new NotFoundError("Order not found");
  if (
    order.dispatch.deliveryPartnerId?.toString() !==
    deliveryPartnerId.toString()
  )
    throw new ForbiddenError("Not your order");
  assertOrderIsActive(order);
  if (!["cash", "razorpay_qr"].includes(order.payment.method) || order.payment.status === "paid")
    throw new ValidationError("Order already paid");
  const amountDue = order.payment.amountDue ?? order.pricing?.total ?? 0;
  if (amountDue < 1) throw new ValidationError("No amount due");

  if (!isRazorpayConfigured())
    throw new ValidationError("QR payment not configured");

  // Reopening the QR shows the same link. A second one could be paid without the order noticing.
  const previousLinkId = order.payment.qr?.paymentLinkId || "";
  if (previousLinkId) {
    const doc = await FoodOrder.findById(order._id);
    await syncRazorpayQrPayment(doc);
    if (doc.payment.status === "paid") throw new ValidationError("Order already paid");
    if (doc.payment.qr?.status === "created") {
      return {
        shortUrl: doc.payment.qr.shortUrl,
        imageUrl: doc.payment.qr.imageUrl,
        amount: amountDue,
        expiresAt: doc.payment.qr.expiresAt || null,
      };
    }
  }

  const amountPaise = Math.round(amountDue * 100);
  const user = order.userId || {};
  const link = await createPaymentLink({
    amountPaise,
    currency: "INR",
    description: `Order ${order.orderId} - COD collect`,
    orderId: order.orderId,
    customerName: customerInfo.name || user.name || "Customer",
    customerEmail: customerInfo.email || user.email || "customer@example.com",
    customerPhone: customerInfo.phone || user.phone,
  });

  const saved = await FoodOrder.updateOne({
    _id: order._id,
    orderStatus: order.orderStatus,
    "payment.status": { $ne: "paid" },
    "payment.qr.paymentLinkId": previousLinkId || { $in: [null, ""] },
  }, {
    $set: {
      "payment.method": "razorpay_qr",
      "payment.status": "pending_qr",
      "payment.qr": {
        paymentLinkId: link.id,
        shortUrl: link.short_url,
        imageUrl: link.short_url,
        status: link.status || "created",
        expiresAt: link.expire_by ? new Date(link.expire_by * 1000) : null,
      },
    },
  });
  if (!saved.modifiedCount) {
    // A parallel tap stored its own link first (or the order just changed): drop ours.
    await cancelPaymentLink(link.id);
    const current = await FoodOrder.findById(order._id).lean();
    if (current?.payment?.status !== "pending_qr") {
      throw new ValidationError("This order was just updated. Please refresh and try again.");
    }
    return {
      shortUrl: current.payment.qr?.shortUrl,
      imageUrl: current.payment.qr?.imageUrl,
      amount: amountDue,
      expiresAt: current.payment.qr?.expiresAt || null,
    };
  }

    const updated = await FoodOrder.findById(order._id).select('orderId restaurantId userId riderEarning payment pricing').lean();
    if (updated) {
        await foodTransactionService.updateTransactionStatus(order._id, 'cod_collect_qr_created', {
            paymentMethod: 'razorpay_qr',
            recordedByRole: 'DELIVERY_PARTNER',
            recordedById: deliveryPartnerId,
            note: 'COD collection QR created'
        });
    }

    enqueueOrderEvent('collect_qr_created', {
        orderMongoId: String(orderId),
        orderId: updated?.orderId || null,
        deliveryPartnerId,
        paymentLinkId: link.id,
        shortUrl: link.short_url,
        amountDue
    });

  // IMPORTANT: return QR payload so frontend can render "Generate QR" / "Show QR".
  const shortUrl =
    link?.short_url ?? link?.shortUrl ?? link?.short_url_path ?? null;
  const imageUrl =
    link?.short_url ??
    link?.image_url ??
    link?.imageUrl ??
    link?.image ??
    null;

  return {
    shortUrl,
    imageUrl,
    amount: amountDue,
    expiresAt:
      link?.expire_by
        ? new Date(link.expire_by * 1000)
        : link?.expiresAt
          ? new Date(link.expiresAt)
          : null,
  };
}

/**
 * Razorpay QR auto-verify:
 * - Fetch payment-link status from Razorpay
 * - Update `order.payment.status` to `paid` when Razorpay marks it paid
 * - Update `order.payment.qr.status` for UI/debugging
 *
 * IMPORTANT: Callers should `await` this before completing delivery.
 */
export async function syncRazorpayQrPayment(orderDoc) {
  if (!orderDoc?.payment) return orderDoc?.payment;
  if (orderDoc.payment.method !== "razorpay_qr") return orderDoc.payment;
  if (orderDoc.payment.status === "paid") return orderDoc.payment;

  const paymentLinkId = orderDoc.payment?.qr?.paymentLinkId;
  if (!paymentLinkId) return orderDoc.payment;
  if (!isRazorpayConfigured()) return orderDoc.payment;

  let link;
  try {
    link = await fetchRazorpayPaymentLink(paymentLinkId);
  } catch (err) {
    logger.warn(
      `Razorpay payment-link fetch failed for ${paymentLinkId}: ${
        err?.message || err
      }`
    );
    return orderDoc.payment;
  }

  const linkStatus = String(link?.status || "").toLowerCase();
  if (!linkStatus) return orderDoc.payment;

  // Update QR snapshot status.
  orderDoc.payment.qr = {
    ...(orderDoc.payment.qr?.toObject?.() || orderDoc.payment.qr || {}),
    status: linkStatus,
  };

  // Mark paid only when Razorpay says it's paid/settled.
  if (["paid", "captured", "authorized"].includes(linkStatus)) {
    orderDoc.payment.status = "paid";
    // Keep the payment reference, otherwise a QR payment could never be refunded.
    const paymentId = (link.payments || []).find((p) => p?.payment_id)?.payment_id;
    if (paymentId) orderDoc.payment.razorpay = { ...(orderDoc.payment.razorpay?.toObject?.() || orderDoc.payment.razorpay || {}), paymentId };
    await orderDoc.save({ validateModifiedOnly: true });
  } else if (["expired", "cancelled", "canceled", "failed"].includes(linkStatus)) {
    orderDoc.payment.status = "failed";
    await orderDoc.save({ validateModifiedOnly: true });
  }

  return orderDoc.payment;
}

export async function getPaymentStatus(orderId, deliveryPartnerId) {
  // Support both short orderId strings and MongoDB _ids.
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity).select(
    "payment dispatch riderEarning platformProfit pricing"
  );
  if (!order) throw new NotFoundError("Order not found");
  if (
    order.dispatch?.deliveryPartnerId?.toString() !==
    deliveryPartnerId.toString()
  )
    throw new ForbiddenError("Not your order");

  // Auto-sync Razorpay QR payment status before returning.
  // syncRazorpayQrPayment calls Razorpay, updates order.payment.status, and saves.
  if (order.payment?.method === "razorpay_qr") {
    await syncRazorpayQrPayment(order);
  }

  const transaction = await FoodTransaction.findOne({ orderId: order._id }).lean();
  const latestHistory = (transaction?.history || []).sort((a, b) => (b.at || 0) - (a.at || 0))[0] || null;

  return {
    payment: {
      ...(order.payment?.toObject?.() || order.payment || {}),
      // Expose the effective status in a flat field for easy frontend reading
      status: order.payment?.status,
    },
    latestPaymentSnapshot: latestHistory,
    riderEarning: order.riderEarning ?? 0,
    platformProfit: order.platformProfit ?? 0,
    pricingTotal: order.pricing?.total ?? 0,
    transactionStatus: transaction?.status ?? null,
  };
}

// ----- Admin -----
export async function listOrdersAdmin(query) {
  const { page, limit, skip } = buildPaginationOptions(query);
  const filter = {
    orderType: { $in: ["food", "mixed"] },
    $or: [
      { "payment.method": { $in: ["cash", "wallet"] } },
      { "payment.status": { $in: ["paid", "authorized", "captured", "settled", "refunded"] } },
    ],
  };

  // Extract raw query params
  const rawStatus = typeof query.status === "string" ? query.status.trim().toLowerCase() : "";
  const cancelledBy = typeof query.cancelledBy === "string" ? query.cancelledBy.trim().toLowerCase() : "";
  const restaurantIdRaw = typeof query.restaurantId === "string" ? query.restaurantId.trim() : "";
  const zoneIdRaw = typeof query.zoneId === "string" ? query.zoneId.trim() : "";
  const userIdRaw = typeof query.userId === "string" ? query.userId.trim() : "";
  const startDateRaw = typeof query.startDate === "string" ? query.startDate.trim() : "";
  const endDateRaw = typeof query.endDate === "string" ? query.endDate.trim() : "";
  const search = typeof query.search === "string" ? query.search.trim() : "";

  if (rawStatus && rawStatus !== "all") {
    switch (rawStatus) {
      case "pending":
        filter.orderStatus = { $in: ["created", "confirmed"] };
        break;
      case "accepted":
        filter.orderStatus = "confirmed";
        break;
      case "processing":
        filter.orderStatus = { $in: ["preparing", "ready_for_pickup"] };
        break;
      case "food-on-the-way":
        filter.orderStatus = "picked_up";
        break;
      case "delivered":
        filter.orderStatus = "delivered";
        break;
      case "canceled":
      case "cancelled":
        filter.orderStatus = {
          $in: ["cancelled_by_user", "cancelled_by_restaurant", "cancelled_by_admin"],
        };
        break;
      case "restaurant-cancelled":
        filter.orderStatus = "cancelled_by_restaurant";
        break;
      case "payment-failed":
        filter["payment.status"] = "failed";
        break;
      case "refunded":
        filter["payment.status"] = "refunded";
        break;
      case "offline-payments":
        filter["payment.method"] = "cash";
        filter.orderStatus = { $in: ["created", "confirmed", "delivered"] };
        break;
      case "scheduled":
        filter.scheduledAt = { $ne: null };
        break;
    }
  }

  if (cancelledBy) {
    if (cancelledBy === "restaurant") {
      filter.orderStatus = "cancelled_by_restaurant";
    } else if (cancelledBy === "user" || cancelledBy === "customer") {
      filter.orderStatus = "cancelled_by_user";
    }
  }

  // ID based filters
  if (restaurantIdRaw && mongoose.Types.ObjectId.isValid(restaurantIdRaw)) {
    filter.restaurantId = new mongoose.Types.ObjectId(restaurantIdRaw);
  }
  if (zoneIdRaw && mongoose.Types.ObjectId.isValid(zoneIdRaw)) {
    filter.zoneId = new mongoose.Types.ObjectId(zoneIdRaw);
  }
  if (userIdRaw && mongoose.Types.ObjectId.isValid(userIdRaw)) {
    filter.userId = new mongoose.Types.ObjectId(userIdRaw);
  }

  // Date filters
  if (startDateRaw || endDateRaw) {
    const createdAt = {};
    const start = startDateRaw ? new Date(startDateRaw) : null;
    const end = endDateRaw ? new Date(endDateRaw) : null;
    if (start && !Number.isNaN(start.getTime())) {
      createdAt.$gte = start;
    }
    if (end && !Number.isNaN(end.getTime())) {
      // Set to end of day
      end.setHours(23, 59, 59, 999);
      createdAt.$lte = end;
    }
    if (Object.keys(createdAt).length > 0) {
      filter.createdAt = createdAt;
    }
  }

  // Search logic
  if (search) {
    // Search by Order ID (exact or partial regex)
    const searchConditions = [
      { orderId: { $regex: search, $options: "i" } }
    ];

    // If search looks like a name, we need to find matching users and restaurants first
    const [matchingUsers, matchingRestaurants] = await Promise.all([
      FoodUser.find({ name: { $regex: search, $options: "i" } }).select('_id').lean(),
      FoodRestaurant.find({ restaurantName: { $regex: search, $options: "i" } }).select('_id').lean()
    ]);

    if (matchingUsers.length > 0) {
      searchConditions.push({ userId: { $in: matchingUsers.map(u => u._id) } });
    }
    if (matchingRestaurants.length > 0) {
      searchConditions.push({ restaurantId: { $in: matchingRestaurants.map(r => r._id) } });
    }

    // Combine base filter with search conditions
    // We use $and to ensure both the visibility/status filters AND the search conditions are met
    const originalFilter = { ...filter };
    delete filter.$or; // We'll reconstruct it

    filter.$and = [
      { $or: originalFilter.$or }, // Visibility filters
      { $or: searchConditions }   // Search conditions
    ];
    
    // Copy other specific filters into $and if needed, but since they are already in `filter` object, 
    // we should be careful. Actually, it's better to just keep them as they are and let Mongo handle it.
  }

  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .populate("userId", "name phone email")
      .populate("restaurantId", "restaurantName area city ownerPhone")
      .populate("dispatch.deliveryPartnerId", "name phone")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);

  const paginated = buildPaginatedResult({ docs, total, page, limit });
  return { ...paginated, orders: paginated.data };
}

export async function assignDeliveryPartnerAdmin(
  orderId,
  deliveryPartnerId,
  adminId,
) {
  const order = await FoodOrder.findById(orderId);
  if (!order) throw new NotFoundError("Order not found");
  assertOrderIsActive(order);
  if (order.dispatch.status === "accepted")
    throw new ValidationError("Order already accepted by partner");

  const partner = await FoodDeliveryPartner.findById(deliveryPartnerId)
    .select("status")
    .lean();
  if (!partner || partner.status !== "approved")
    throw new ValidationError("Delivery partner not available");

    pushStatusHistory(order, { byRole: 'ADMIN', byId: adminId, from: order.dispatch.status, to: 'assigned' });
    order.dispatch.status = 'assigned';
    order.dispatch.deliveryPartnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
    order.dispatch.assignedAt = new Date();
    await order.save();
    enqueueOrderEvent('delivery_partner_assigned', {
        orderMongoId: order._id?.toString?.(),
        orderId: order.orderId,
        deliveryPartnerId,
        adminId
    });
    return order.toObject();
}

export async function deleteOrderAdmin(orderId, adminId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity).lean();
  if (!order) throw new NotFoundError("Order not found");

  // Keep support tickets but detach deleted order reference.
  await Promise.all([
    FoodSupportTicket.updateMany(
      { orderId: order._id },
      { $set: { orderId: null } },
    ),
    FoodTransaction.deleteOne({
      $or: [{ orderId: order._id }, { orderReadableId: String(order.orderId) }],
    }),
    FoodOrder.deleteOne({ _id: order._id }),
  ]);

  // Remove realtime tracking node if present.
  try {
    const db = getFirebaseDB();
    if (db && order?.orderId) {
      await db.ref(`active_orders/${order.orderId}`).remove();
    }
  } catch (err) {
    logger.warn(`Delete order firebase cleanup failed: ${err?.message || err}`);
  }

  // Notify connected apps so stale UI entries can disappear without refresh.
  try {
    const io = getSocket();
    if (io) {
      const payload = {
        orderMongoId: String(order._id),
        orderId: String(order.orderId || ""),
        deletedBy: "ADMIN",
        adminId: adminId ? String(adminId) : null,
      };

      if (order.userId) io.to(rooms.user(order.userId)).emit("order_deleted", payload);
      if (order.restaurantId) io.to(rooms.restaurant(order.restaurantId)).emit("order_deleted", payload);
      if (order.dispatch?.deliveryPartnerId) {
        io.to(rooms.delivery(order.dispatch.deliveryPartnerId)).emit("order_deleted", payload);
      }
    }
  } catch (err) {
    logger.warn(`Delete order socket emit failed: ${err?.message || err}`);
  }

  enqueueOrderEvent("order_deleted_by_admin", {
    orderMongoId: String(order._id),
    orderId: String(order.orderId || ""),
    adminId: adminId ? String(adminId) : null,
  });

  return {
    deleted: true,
    orderId: String(order.orderId || ""),
    orderMongoId: String(order._id),
  };
}

/**
 * 🕵️ Watchdog: Recovers orders that are in intermediate states for too long.
 * Runs once at server startup (triggered in server.js).
 */
export async function recoverStuckOrders() {
  try {
    const STUCK_THRESHOLD_HOURS = 2; // Orders older than this in a transient state are considered stuck
    const thresholdDate = new Date(Date.now() - STUCK_THRESHOLD_HOURS * 60 * 60 * 1000);

    const transientStates = [
      'placed',
      'created',
      'confirmed',
      'preparing',
      'ready_for_pickup',
      'picked_up'
    ];

    // Find orders that haven't been updated recently and are in a transient state
    const stuckOrders = await FoodOrder.find({
      orderStatus: { $in: transientStates },
      updatedAt: { $lt: thresholdDate }
    });

    if (stuckOrders.length === 0) {
      // logger.info('Watchdog: No stuck orders found to recover.');
      return;
    }

    logger.info(`Watchdog: Found ${stuckOrders.length} stuck orders. Mark as cancelled...`);

    const results = await Promise.all(stuckOrders.map(async (order) => {
      try {
        const oldStatus = order.orderStatus;
        await cancelOrderAtomically(
          order,
          'cancelled_by_admin',
          {
            byRole: 'SYSTEM',
            note: 'Watchdog auto-recovery: Order was stuck in transient state for more than 2 hours.'
          },
          { reason: 'Order was not completed in time', kind: 'cancelled_by_admin' },
        );
        
        // Sync mixed order seller legs
        if (order.orderType === 'mixed' || order.orderType === 'quick') {
          await cancelSellerOrdersForParent(order, "Cancelled by system watchdog");
        }
        
        // Enqueue event for housekeeping/finance
        enqueueOrderEvent('order_cancelled_by_watchdog', {
          orderMongoId: order._id.toString(),
          orderId: order.orderId,
          fromStatus: oldStatus
        });

        return true;
      } catch (err) {
        logger.error(`Watchdog: Failed to recover order ${order.orderId}: ${err.message}`);
        return false;
      }
    }));

    const recoveredCount = results.filter(Boolean).length;
    logger.info(`Watchdog: Successfully recovered ${recoveredCount}/${stuckOrders.length} stuck orders.`);
  } catch (err) {
    logger.error(`Watchdog Error during recovery: ${err.message}`);
  }
}

/**
 * 🆕 Resync State Helper:
 * - When a client reconnects, they call this to get their active order state.
 * - For Delivery Partners: returns the current trip details.
 * - For Users: returns the most recent active order being prepared or delivered.
 */
export async function resyncState(userId, role) {
  if (!userId || !role) return { activeOrder: null, pendingOffers: [] };

  let activeOrder = null;
  let pendingOffers = [];

  try {
    const roleUpper = String(role).toUpperCase();
    
    if (roleUpper === 'DELIVERY_PARTNER') {
      activeOrder = await getCurrentTripDelivery(userId);
      
      const cutoff = new Date(Date.now() - 60000);
      const missedOrders = await FoodOrder.find({
        "dispatch.status": "unassigned",
        orderStatus: { $in: ["confirmed", "preparing", "ready_for_pickup"] },
        "dispatch.offeredTo": {
          $elemMatch: {
            partnerId: new mongoose.Types.ObjectId(userId),
            action: "offered",
            at: { $gte: cutoff }
          }
        }
      }).lean();

      if (missedOrders.length > 0) {
        pendingOffers = missedOrders.map(normalizeOrderForClient);
      }
    } else if (roleUpper === 'SELLER') {
      const cutoff = new Date(Date.now() - 60000);
      const missedSellerOrders = await SellerOrder.find({
        sellerId: new mongoose.Types.ObjectId(userId),
        status: { $in: ["placed", "pending"] },
        createdAt: { $gte: cutoff }
      }).lean();

      if (missedSellerOrders.length > 0) {
        pendingOffers = missedSellerOrders.map(sellerOrder => ({
          orderId: sellerOrder.orderId,
          sellerOrderId: sellerOrder._id?.toString?.() || "",
          orderType: sellerOrder.orderType || "quick",
          status: sellerOrder.status,
          workflowStatus: sellerOrder.workflowStatus,
          items: sellerOrder.items || [],
          pricing: sellerOrder.pricing || {},
          createdAt: sellerOrder.createdAt || new Date(),
        }));
      }
    } else if (roleUpper === 'USER') {
      const order = await FoodOrder.findOne({
        userId: new mongoose.Types.ObjectId(userId),
        orderStatus: {
          $in: ["placed", "created", "confirmed", "preparing", "ready_for_pickup", "picked_up", "reached_pickup", "reached_drop"]
        }
      })
      .populate({ path: "restaurantId", select: "restaurantName name phone location addressLine1 area city state profileImage" })
      .sort({ createdAt: -1 })
      .lean();

      if (order) {
        activeOrder = normalizeOrderForClient(order);
        if (order.deliveryVerification?.dropOtp?.required && !order.deliveryVerification?.dropOtp?.verified) {
          activeOrder.handoverOtp = order.deliveryOtp;
        }
      }
    }
  } catch (err) {
    logger.error(`resyncState failed for ${role}:${userId} — ${err.message}`);
  }

  return { activeOrder, pendingOffers };
}

export async function updateOrderInstructions(orderId, userId, instructions) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne({ ...identity, userId });
  if (!order) {
    throw new NotFoundError('Order not found');
  }

  order.note = String(instructions || '').trim();
  await order.save();

  if (typeof emitOrderUpdate === 'function') {
    emitOrderUpdate(order, order.dispatch?.deliveryPartnerId);
  }

  return sanitizeOrderForExternal(order);
}

let dispatchBroadcasterInterval = null;

export function startUnassignedOrdersBroadcasterLoop() {
  if (dispatchBroadcasterInterval) return;
  logger.info('[DISPATCH-BROADCASTER] Starting continuous unassigned orders broadcast loop...');
  dispatchBroadcasterInterval = setInterval(async () => {
    try {
      const io = getIO();
      if (!io) return;

      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const unassignedOrders = await FoodOrder.find({
        orderStatus: { $in: ['confirmed', 'preparing', 'ready_for_pickup', 'ready'] },
        $or: [
          { 'dispatch.status': { $in: ['unassigned', null, ''] } },
          { 'dispatch.deliveryPartnerId': { $exists: false } },
          { 'dispatch.deliveryPartnerId': null }
        ],
        createdAt: { $gte: twoHoursAgo }
      }).limit(50);

      if (!unassignedOrders || unassignedOrders.length === 0) return;

      for (const order of unassignedOrders) {
        if (order.dispatch?.deliveryPartnerId) continue;

        const { sourceType, sourceId } = getDispatchSource(order);
        const source = sourceType === 'quick'
          ? await Seller.findById(sourceId).select('shopName name phone location').lean()
          : await FoodRestaurant.findById(sourceId)
              .select('restaurantName location addressLine1 area city state')
              .lean();
        const payload = {
          ...buildDeliverySocketPayload(order, source),
          ...(sourceType === 'quick' && { restaurantName: source?.shopName || source?.name || 'Quick Commerce Seller' }),
        };

        const { partners } = await listNearbyOnlineDeliveryPartners(
          sourceId,
          { maxKm: 25, limit: 30, sourceType }
        );

        for (const p of partners) {
          const targetRoom = rooms.delivery(p.partnerId);
          io.to(targetRoom).emit('new_order', {
            ...payload,
            pickupDistanceKm: p.distanceKm,
          });
          io.to(targetRoom).emit('new_order_available', {
            ...payload,
            pickupDistanceKm: p.distanceKm,
          });
          io.to(targetRoom).emit('play_notification_sound', {
            orderId: payload.orderId,
            orderMongoId: payload.orderMongoId,
          });
        }
      }
    } catch (err) {
      logger.warn(`[DISPATCH-BROADCASTER] Loop error: ${err?.message || err}`);
    }
  }, 10000);
}
