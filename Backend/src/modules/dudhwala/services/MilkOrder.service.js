import mongoose from 'mongoose';
import { MilkPlanOrder } from '../models/MilkPlanOrder.model.js';
import { MilkConfig } from '../models/MilkConfig.model.js';
import { MilkPricing } from '../models/MilkPricing.model.js';
import { MilkActivePlan } from '../models/MilkActivePlan.model.js';
import { createRazorpayOrder, verifyPaymentSignature } from '../../food/orders/helpers/razorpay.helper.js';
import { ValidationError, NotFoundError } from '../../../core/auth/errors.js';
import { logger } from '../../../utils/logger.js';

/** Price and length of a plan from the admin's own settings; what the app sends is never trusted. */
async function resolvePlanPrice(planConfig) {
  const ids = [planConfig.productId, planConfig.quantityId, planConfig.durationId];
  if (!ids.every((id) => mongoose.isValidObjectId(id))) {
    throw new ValidationError('This milk plan is not available');
  }
  const [pricing, duration] = await Promise.all([
    MilkPricing.findOne({
      productId: planConfig.productId,
      quantityId: planConfig.quantityId,
      isActive: { $ne: false }
    }).lean(),
    MilkConfig.findOne({ _id: planConfig.durationId, type: 'plan_duration', isActive: { $ne: false } }).lean()
  ]);
  const totalDays = parseInt(duration?.value, 10);
  const amount = Math.round(Number(pricing?.pricePerDay || 0) * totalDays * 100) / 100;
  if (!(totalDays > 0) || !(amount >= 1)) throw new ValidationError('This milk plan is not available');
  return { totalDays, amount };
}

export const MilkOrderService = {
  async createSubscriptionOrder(userId, data) {
    const { address, zoneId, zoneName } = data;
    const { totalDays, amount } = await resolvePlanPrice(data.planConfig);
    const planConfig = { ...data.planConfig, totalDays };

    // Check for existing active plan for same user/slot to prevent duplicates
    const existingActive = await MilkActivePlan.findOne({
      userId,
      timeSlot: planConfig.timeSlotLabel,
      status: { $in: ['active', 'paused', 'pending_approval'] }
    });

    if (existingActive) {
      throw new ValidationError(`You already have an active or pending subscription for the ${planConfig.timeSlotLabel} slot.`);
    }

    // The customer must never be charged more than the plan price they were shown.
    if (amount - Number(data.amount || 0) > 1) {
      throw new ValidationError(`The plan price has changed to ₹${amount}. Please refresh and try again.`);
    }

    // Create Razorpay Order
    let razorpayOrderId = null;
    try {
      console.log(`[MilkOrderService] Creating Razorpay order for amount: ${Math.round(amount * 100)} paise`);
      const rpOrder = await createRazorpayOrder(Math.round(amount * 100), 'INR', `MILK-${Date.now()}`);
      razorpayOrderId = rpOrder.id;
      console.log(`[MilkOrderService] Razorpay order created: ${razorpayOrderId}`);
    } catch (err) {
      console.error('[MilkOrderService] Razorpay Error:', err);
      logger.error('Failed to create Razorpay order for milk subscription:', err);
      throw new Error(`Payment gateway error: ${err.message}`);
    }

    const order = await MilkPlanOrder.create({
      userId,
      planConfig,
      address,
      zoneSnapshot: { zoneId, zoneName },
      payment: {
        amount,
        razorpayOrderId,
        status: 'pending'
      }
    });

    return {
      orderId: order._id,
      razorpayOrderId,
      amount: Math.round(amount * 100),
      currency: 'INR'
    };
  },

  async verifySubscriptionPayment(userId, data) {
    const { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = data;

    const order = await MilkPlanOrder.findById(orderId);
    if (!order) throw new NotFoundError('Order not found');
    if (String(order.userId) !== String(userId)) throw new ValidationError('Unauthorized access to order');

    if (!order.payment.razorpayOrderId || order.payment.razorpayOrderId !== razorpayOrderId) {
      throw new ValidationError('This payment does not belong to this subscription');
    }
    if (!verifyPaymentSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature)) {
      throw new ValidationError('Invalid payment signature');
    }

    return this.activatePaidOrder(order._id, { razorpayPaymentId, razorpaySignature });
  },

  /**
   * Records the payment and creates the plan. Called by the app and by the Razorpay webhook; the plan
   * reuses the order's id, so a second call finds the existing plan instead of creating another one.
   */
  async activatePaidOrder(orderId, { razorpayPaymentId, razorpaySignature = '' }) {
    const order = await MilkPlanOrder.findById(orderId);
    if (!order) throw new NotFoundError('Order not found');

    const existingPlan = await MilkActivePlan.findOne({ orderId: order._id }).select('status').lean();
    if (existingPlan) {
      return { success: true, planId: existingPlan._id, status: existingPlan.status };
    }

    // Update order status
    order.payment.razorpayPaymentId = razorpayPaymentId;
    order.payment.razorpaySignature = razorpaySignature;
    order.payment.status = 'completed';
    order.status = 'processed';
    await order.save();

    // Create Active Plan (Pending Admin Approval)
    const startDate = new Date(order.planConfig.startDate);
    const totalDays = order.planConfig.totalDays;
    
    // Calculate Expiry Date (Backend only)
    const expiryDate = new Date(startDate);
    expiryDate.setDate(expiryDate.getDate() + totalDays);

    const activePlan = await MilkActivePlan.findOneAndUpdate({ _id: order._id }, { $setOnInsert: {
      userId: order.userId,
      orderId: order._id,
      productType: order.planConfig.productLabel,
      quantity: order.planConfig.quantityLabel,
      timeSlot: order.planConfig.timeSlotLabel,
      startDate,
      expiryDate,
      totalDays,
      remainingDays: totalDays,
      addressSnapshot: order.address.fullAddress,
      zoneSnapshot: order.zoneSnapshot,
      status: 'pending_approval',
      actionLogs: [{
        action: 'activated',
        actionBy: 'system',
        remarks: 'Subscription created via payment verification. Awaiting admin activation.'
      }]
    } }, { upsert: true, new: true, setDefaultsOnInsert: true });

    return {
      success: true,
      planId: activePlan._id,
      status: activePlan.status
    };
  },

  async getUserPlans(userId) {
    const [active, history] = await Promise.all([
      MilkActivePlan.find({ 
        userId, 
        status: { $in: ['active', 'paused', 'pending_approval', 'expiring_soon'] } 
      }).sort({ createdAt: -1 }),
      MilkActivePlan.find({ 
        userId, 
        status: { $in: ['expired', 'rejected', 'deactivated'] } 
      }).sort({ createdAt: -1 }).limit(10)
    ]);

    return { active, history };
  }
};
