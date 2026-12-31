import crypto from "crypto";
import mongoose from "mongoose";
import { FoodOrder } from "../../orders/models/order.model.js";
import { FoodDeliveryWithdrawal } from "../models/foodDeliveryWithdrawal.model.js";
import { FoodDeliveryCashDeposit } from "../models/foodDeliveryCashDeposit.model.js";
import { FoodDeliveryPartner } from "../models/deliveryPartner.model.js";
import { DeliveryBonusTransaction } from "../../admin/models/deliveryBonusTransaction.model.js";
import { getDeliveryCashLimitSettings } from "../../admin/services/admin.service.js";
import { ValidationError } from "../../../../core/auth/errors.js";
import {
  createRazorpayOrder,
  fetchRazorpayOrder,
  getRazorpayKeyId,
  isRazorpayConfigured,
  verifyPaymentSignature,
} from "../../orders/helpers/razorpay.helper.js";
import { Transaction } from "../../../../core/payments/models/transaction.model.js";
import { getTransactionsByEntity } from "../../../../core/payments/transaction.service.js";
import { FoodDeliveryWallet } from "../models/deliveryWallet.model.js";
import { parsePayoutAmount, withPayoutLock } from "../../../../core/payments/payoutLock.js";
import { QuickReturnRequest } from "../../../quick-commerce/models/ReturnRequest.model.js";

/**
 * Enhanced wallet fetch for delivery partners.
 * Integrates:
 * 1. Historical orders (earnings)
 * 2. Admin bonuses
 * 3. Withdrawals (pending/payout)
 * 4. Cash collected vs limit
 */
export const getDeliveryPartnerWalletEnhanced = async (deliveryPartnerId) => {
  if (
    !deliveryPartnerId ||
    !mongoose.Types.ObjectId.isValid(deliveryPartnerId)
  ) {
    throw new ValidationError("Invalid delivery partner ID");
  }

  const partnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
  const partner = await FoodDeliveryPartner.findById(partnerId).lean();
  if (!partner) throw new ValidationError("Delivery partner not found");

  const [
    cashLimitSettings,
    walletDoc,
    totalBonusAgg,
    cashCollectedAgg,
    totalDepositedCashAgg,
    pendingWithdrawalsAgg,
    approvedWithdrawalsAgg,
    transactionsResult,
    totalDeliveries,
    totalEarningsAgg,
    totalReturnDeliveriesCount,
    totalReturnEarningsAgg,
  ] = await Promise.all([
    getDeliveryCashLimitSettings(),
    FoodDeliveryWallet.findOne({ deliveryPartnerId: partnerId }).lean(),
    DeliveryBonusTransaction.aggregate([
      { $match: { deliveryPartnerId: partnerId } },
      { $group: { _id: null, total: { $sum: { $ifNull: ["$amount", 0] } } } },
    ]),
    FoodOrder.aggregate([
      {
        $match: {
          "dispatch.deliveryPartnerId": partnerId,
          orderStatus: "delivered",
          "payment.method": { $in: ["cash", "cod", "cash_on_delivery"] },
        },
      },
      {
        $group: {
          _id: null,
          cashCollected: {
            $sum: {
              // The rider keeps the cash tip, so it is not owed back to the company.
              $subtract: [{
              $let: {
                vars: {
                  amountDue: { $ifNull: ["$payment.amountDue", 0] },
                  payableAmount: { $ifNull: ["$payableAmount", 0] },
                  totalAmount: { $ifNull: ["$totalAmount", 0] },
                  amount: { $ifNull: ["$amount", 0] },
                  total: { $ifNull: ["$total", 0] },
                  pricingTotal: { $ifNull: ["$pricing.total", 0] },
                  platformFee: { $ifNull: ["$pricing.platformFee", 0] },
                  platformFeeIncluded: { $ifNull: ["$pricing.platformFeeIncluded", false] },
                },
                in: {
                  $cond: [
                    { $gt: ["$$amountDue", 0] },
                    "$$amountDue",
                    {
                      $let: {
                        vars: {
                          explicitAmount: {
                            $max: [0, "$$payableAmount", "$$totalAmount", "$$amount", "$$total"],
                          },
                        },
                        in: {
                          $cond: [
                            { $gt: ["$$explicitAmount", 0] },
                            "$$explicitAmount",
                            {
                              $max: [
                                0,
                                {
                                  $cond: [
                                    "$$platformFeeIncluded",
                                    "$$pricingTotal",
                                    {
                                      $add: [
                                        "$$pricingTotal",
                                        {
                                          $cond: [
                                            { $gt: ["$$platformFee", 0] },
                                            "$$platformFee",
                                            0,
                                          ],
                                        },
                                      ],
                                    },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
              }, { $ifNull: ["$pricing.deliveryTip", 0] }],
            },
          },
        },
      },
    ]),
    FoodDeliveryCashDeposit.aggregate([
      { $match: { deliveryPartnerId: partnerId, status: "Completed" } },
      {
        $group: {
          _id: null,
          depositedCash: { $sum: { $ifNull: ["$amount", 0] } },
        },
      },
    ]),
    FoodDeliveryWithdrawal.aggregate([
      { $match: { deliveryPartnerId: partnerId, status: "pending" } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]),
    FoodDeliveryWithdrawal.aggregate([
      { $match: { deliveryPartnerId: partnerId, status: "approved" } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]),
    getTransactionsByEntity("deliveryBoy", partnerId, { page: 1, limit: 50 }),
    FoodOrder.countDocuments({
      "dispatch.deliveryPartnerId": partnerId,
      orderStatus: "delivered",
    }),
    FoodOrder.aggregate([
      {
        $match: {
          "dispatch.deliveryPartnerId": partnerId,
          orderStatus: "delivered",
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: { $ifNull: ["$riderEarning", 0] } },
          tips: { $sum: { $ifNull: ["$riderTip", 0] } },
        },
      },
    ]),
    QuickReturnRequest.countDocuments({
      deliveryPartnerId: partnerId,
      status: { $in: ["RETURN_RECEIVED_BY_SELLER", "REFUND_COMPLETED"] }
    }),
    QuickReturnRequest.aggregate([
      {
        $match: {
          deliveryPartnerId: partnerId,
          status: { $in: ["RETURN_RECEIVED_BY_SELLER", "REFUND_COMPLETED"] }
        }
      },
      { $group: { _id: null, total: { $sum: { $ifNull: ["$returnPickupEarning", 0] } } } }
    ])
  ]);

  const wallet = walletDoc || {
    balance: 0,
    totalEarnings: 0,
    totalBonus: 0,
    totalSettled: 0,
  };

  // Real-time earnings from orders (handles lag in wallet document updates)
  const aggregatedEarnings = (Number(totalEarningsAgg?.[0]?.total) || 0) + (Number(totalReturnEarningsAgg?.[0]?.total) || 0);
  const effectiveTotalEarnings = Math.max(Number(wallet.totalEarnings || 0), aggregatedEarnings);
  const missingEarningsBalance = Math.max(0, aggregatedEarnings - Number(wallet.totalEarnings || 0));

  const recordedBonus = Number(wallet.totalBonus || 0);
  const aggregatedBonus = Number(totalBonusAgg?.[0]?.total) || 0;
  // Every bonus is recorded as a transaction; admin corrections can be negative, so keep the sign.
  const effectiveBonus = aggregatedBonus;
  const missingBonusBalance = aggregatedBonus - recordedBonus;

  const grossCashCollected = Number(cashCollectedAgg?.[0]?.cashCollected) || 0;
  const totalDepositedCash =
    Number(totalDepositedCashAgg?.[0]?.depositedCash) || 0;
  const cashInHand = Math.max(0, grossCashCollected - totalDepositedCash);

  const pendingWithdrawals = Number(pendingWithdrawalsAgg?.[0]?.total) || 0;
  const totalCashLimit = Number(cashLimitSettings.deliveryCashLimit) || 0;
  const deliveryWithdrawalLimit =
    Number(cashLimitSettings.deliveryWithdrawalLimit) || 100;

  const effectiveWalletBalance =
    Number(wallet.balance || 0) + missingBonusBalance + missingEarningsBalance;
  const pocketBalance = Math.max(
    0,
    effectiveWalletBalance - pendingWithdrawals,
  );

  const transactions = transactionsResult.transactions.map((t) => ({
    id: t._id,
    type:
      t.category === "settlement_payout"
        ? "withdrawal"
        : t.type === "credit"
          ? "payment"
          : "adjustment",
    amount: t.amount,
    status:
      t.status === "completed"
        ? "Completed"
        : t.status === "pending"
          ? "Pending"
          : "Failed",
    date: t.createdAt,
    description: t.description || "Wallet transaction",
    orderId: t.orderId,
    module: t.module,
  }));

  return {
    totalBalance: effectiveTotalEarnings + effectiveBonus,
    pocketBalance,
    cashInHand,
    totalWithdrawn: Number(approvedWithdrawalsAgg?.[0]?.total) || 0,
    pendingWithdrawals,
    totalEarned: effectiveTotalEarnings,
    totalBonus: effectiveBonus,
    // Shown separately; already included in totalEarned and pocketBalance.
    totalTips: Number(totalEarningsAgg?.[0]?.tips) || 0,
    totalCashLimit,
    availableCashLimit: Math.max(0, totalCashLimit - cashInHand),
    deliveryWithdrawalLimit,
    totalDeliveries: (Number(totalDeliveries) || 0) + (Number(totalReturnDeliveriesCount) || 0),
    transactions,
  };
};

/**
 * Submits a new withdrawal request for a delivery partner.
 */
export const requestDeliveryWithdrawal = (deliveryPartnerId, payload) =>
  withPayoutLock("DELIVERY_PARTNER", deliveryPartnerId, () => createDeliveryWithdrawal(deliveryPartnerId, payload));

const createDeliveryWithdrawal = async (deliveryPartnerId, payload) => {
  const { bankDetails, paymentMethod = "bank_transfer" } = payload;
  const amount = parsePayoutAmount(payload.amount);

  const wallet = await getDeliveryPartnerWalletEnhanced(deliveryPartnerId);
  if (amount < wallet.deliveryWithdrawalLimit) {
    throw new ValidationError(
      `Minimum withdrawal amount is ₹${wallet.deliveryWithdrawalLimit}`,
    );
  }
  if (amount > wallet.pocketBalance) {
    throw new ValidationError("Insufficient balance for this withdrawal");
  }

  const partner = await FoodDeliveryPartner.findById(deliveryPartnerId).lean();
  if (!partner) throw new ValidationError("Delivery partner not found");

  const withdrawal = await FoodDeliveryWithdrawal.create({
    deliveryPartnerId,
    amount,
    paymentMethod,
    bankDetails: bankDetails || {
      accountNumber: partner.bankAccountNumber,
      ifscCode: partner.bankIfscCode,
      bankName: partner.bankName,
      accountHolderName: partner.bankAccountHolderName,
    },
    upiId: partner.upiId,
    upiQrCode: partner.upiQrCode,
    status: "pending",
  });

  return withdrawal;
};

const depositReceiptPrefix = (deliveryPartnerId) =>
  `cash_deposit_${String(deliveryPartnerId).slice(-8)}_`;

/**
 * Creates a Razorpay order for cash deposit.
 */
export const createDeliveryCashDepositOrder = async (
  deliveryPartnerId,
  amountInr,
) => {
  const amount = Number(amountInr);
  if (!Number.isFinite(amount) || amount < 1) {
    throw new ValidationError("Amount must be at least ₹1");
  }

  const wallet = await getDeliveryPartnerWalletEnhanced(deliveryPartnerId);
  if (amount > wallet.cashInHand) {
    throw new ValidationError("Deposit amount cannot exceed cash in hand");
  }

  const amountPaise = Math.round(amount * 100);
  const receipt = `${depositReceiptPrefix(deliveryPartnerId)}${Date.now()}`;

  if (!isRazorpayConfigured()) {
    return {
      razorpay: {
        key: getRazorpayKeyId() || "rzp_test_dummy",
        orderId: `order_dev_${Date.now()}`,
        amount: amountPaise,
        currency: "INR",
      },
    };
  }

  const order = await createRazorpayOrder(amountPaise, "INR", receipt, {
    type: "cash_deposit",
    deliveryPartnerId: String(deliveryPartnerId),
  });
  return {
    razorpay: {
      key: getRazorpayKeyId(),
      orderId: String(order.id),
      amount: Number(order.amount) || amountPaise,
      currency: order.currency || "INR",
    },
  };
};

/**
 * Records a paid cash deposit exactly once. The document id is derived from the Razorpay order, so
 * the app and the webhook (or two parallel calls) can never count the same payment twice.
 */
export const recordCashDeposit = async (
  deliveryPartnerId,
  { orderId, paymentId, amount, paymentMethod = "razorpay" },
) => {
  const existing = await FoodDeliveryCashDeposit.findOne({
    deliveryPartnerId,
    razorpayOrderId: orderId,
    status: "Completed",
  }).lean();
  if (existing) return existing;

  const _id = new mongoose.Types.ObjectId(
    crypto.createHash("sha256").update(`cash_deposit:${orderId}`).digest("hex").slice(0, 24),
  );
  try {
    return await FoodDeliveryCashDeposit.create({
      _id,
      deliveryPartnerId,
      amount,
      paymentMethod,
      status: "Completed",
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
    });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    return FoodDeliveryCashDeposit.findById(_id).lean();
  }
};

/**
 * Verifies a cash deposit payment. The amount comes from Razorpay, never from the app, and a deposit
 * that was already paid is always recorded: refusing it here would only lose the rider's money.
 */
export const verifyDeliveryCashDepositPayment = async (
  deliveryPartnerId,
  payload = {},
) => {
  const orderId = String(payload?.razorpayOrderId || "").trim();
  const paymentId = String(payload?.razorpayPaymentId || "").trim();
  const signature = String(payload?.razorpaySignature || "").trim();

  if (!orderId) throw new ValidationError("razorpayOrderId is required");
  if (!paymentId) throw new ValidationError("razorpayPaymentId is required");

  let amount;
  if (isRazorpayConfigured()) {
    if (!verifyPaymentSignature(orderId, paymentId, signature)) {
      throw new ValidationError("Payment verification failed");
    }
    const rzOrder = await fetchRazorpayOrder(orderId);
    if (!String(rzOrder?.receipt || "").startsWith(depositReceiptPrefix(deliveryPartnerId))) {
      throw new ValidationError("This payment does not belong to your cash deposit");
    }
    amount = Number(rzOrder.amount) / 100;
  } else {
    // Without gateway keys there is no payment to check, so never clear cash on a live server.
    if (process.env.NODE_ENV === "production") {
      throw new ValidationError("Online payment is not available right now");
    }
    amount = Number(payload?.amount);
    if (!Number.isFinite(amount) || amount < 1) throw new ValidationError("amount is required");
  }

  const deposit = await recordCashDeposit(deliveryPartnerId, {
    orderId,
    paymentId,
    amount,
    paymentMethod: isRazorpayConfigured() ? "razorpay" : "cash",
  });

  return {
    deposit,
    wallet: await getDeliveryPartnerWalletEnhanced(deliveryPartnerId),
  };
};
