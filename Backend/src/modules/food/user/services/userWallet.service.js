import mongoose from 'mongoose';
import { ValidationError } from '../../../../core/auth/errors.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { FoodUserWallet } from '../models/userWallet.model.js';
import { createRazorpayOrder, fetchRazorpayOrder, getRazorpayKeyId, isRazorpayConfigured, verifyPaymentSignature } from '../../orders/helpers/razorpay.helper.js';

const syncUserWalletBalance = async (userId, balance) => {
    const numericBalance = Math.max(0, Number(balance) || 0);
    await FoodUser.updateOne(
        { _id: userId },
        { $set: { walletBalance: numericBalance } }
    );
};

const ensureWallet = async (userId) => {
    const id = String(userId || '');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        throw new ValidationError('User not found');
    }
    const oid = new mongoose.Types.ObjectId(id);
    const existing = await FoodUserWallet.findOne({ userId: oid });
    if (existing) return existing;
    const created = await FoodUserWallet.create({ userId: oid, balance: 0, transactions: [] });
    await syncUserWalletBalance(oid, created.balance);
    return created;
};

/**
 * Adds one credit entry and its amount in a single update, so parallel credits are never lost.
 * `unless` is matched against existing entries: when one matches, nothing is credited and false is returned.
 */
const creditWalletAtomically = async (userId, entry, { inc = {}, unless = null } = {}) => {
    const { userId: oid } = await ensureWallet(userId);
    const wallet = await FoodUserWallet.findOneAndUpdate(
        { userId: oid, ...(unless ? { transactions: { $not: { $elemMatch: unless } } } : {}) },
        {
            $inc: { balance: entry.amount, ...inc },
            $push: { transactions: { $each: [entry], $position: 0 } }
        },
        { new: true }
    );
    if (!wallet) return false;
    await syncUserWalletBalance(oid, wallet.balance);
    return true;
};

export const creditReferralReward = async (userId, amountInr, metadata = {}) => {
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount <= 0) {
        return { wallet: await getUserWallet(userId) };
    }
    await creditWalletAtomically(
        userId,
        {
            type: 'addition',
            amount,
            status: 'Completed',
            description: 'Referral reward',
            metadata: { source: 'referral_reward', ...(metadata || {}) }
        },
        { inc: { referralEarnings: amount } }
    );
    return { wallet: await getUserWallet(userId) };
};

export const getUserWallet = async (userId) => {
    const id = String(userId || '');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        throw new ValidationError('User not found');
    }
    const oid = new mongoose.Types.ObjectId(id);
    const wallet = await FoodUserWallet.findOne({ userId: oid });
    if (!wallet) {
        return { balance: 0, referralEarnings: 0, transactions: [] };
    }
    // Return newest first (UI expects recent transactions on top)
    const tx = Array.isArray(wallet.transactions) ? [...wallet.transactions].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)) : [];
    return {
        balance: Number(wallet.balance) || 0,
        referralEarnings: Number(wallet.referralEarnings) || 0,
        transactions: tx.map((t) => ({
            id: String(t._id),
            _id: t._id,
            type: t.type,
            amount: Number(t.amount) || 0,
            status: t.status || 'Completed',
            description: t.description || '',
            date: t.createdAt,
            createdAt: t.createdAt,
            metadata: t.metadata || {}
        }))
    };
};

const topupReceiptPrefix = (userId) => `wallet_topup_${String(userId).slice(-8)}_`;

export const createWalletTopupOrder = async (userId, amountInr) => {
    if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
        throw new ValidationError('User not found');
    }
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount <= 0) {
        throw new ValidationError('Amount must be greater than 0');
    }
    if (amount > 50000) {
        throw new ValidationError('Maximum amount is 50,000');
    }

    const amountPaise = Math.round(amount * 100);

    if (!isRazorpayConfigured()) {
        // Dev fallback: return a compatible shape without writing to DB.
        const orderId = `order_dev_${Date.now()}`;
        return {
            razorpay: {
                key: getRazorpayKeyId() || 'rzp_test_dummy',
                orderId,
                amount: amountPaise,
                currency: 'INR'
            }
        };
    }

    const receipt = `${topupReceiptPrefix(userId)}${Date.now()}`;
    
    try {
        const order = await createRazorpayOrder(amountPaise, 'INR', receipt, {
            type: 'wallet_topup',
            userId: String(userId)
        });

        return {
            razorpay: {
                key: getRazorpayKeyId(),
                orderId: String(order.id),
                amount: Number(order.amount) || amountPaise,
                currency: order.currency || 'INR'
            }
        };
    } catch (error) {
        console.error('Razorpay Wallet Topup Error:', error);
        throw new Error(error.description || error.message || 'Failed to create payment order');
    }
};

/** Credits a paid top-up exactly once per Razorpay order. The amount is what Razorpay charged, never what the client sent. */
const creditWalletTopup = (userId, { amount, orderId, paymentId, signature = null, dev = false }) =>
    creditWalletAtomically(
        userId,
        {
            type: 'addition',
            amount,
            status: 'Completed',
            description: dev ? 'Wallet top-up (dev)' : 'Wallet top-up',
            metadata: { source: 'wallet_topup', mode: dev ? 'dev' : 'razorpay' },
            razorpayOrderId: orderId,
            razorpayPaymentId: paymentId,
            razorpaySignature: signature
        },
        { unless: { razorpayOrderId: orderId } }
    );

/** Webhook path: credits the top-up when the customer's app never came back to verify it. */
export const creditWalletTopupFromWebhook = (userId, { amount, orderId, paymentId }) =>
    creditWalletTopup(userId, { amount, orderId, paymentId });

export const verifyWalletTopupPayment = async (userId, payload) => {
    const orderId = String(payload?.razorpayOrderId || '').trim();
    const paymentId = String(payload?.razorpayPaymentId || '').trim();
    const signature = String(payload?.razorpaySignature || '').trim();

    if (!orderId) throw new ValidationError('razorpayOrderId is required');
    if (!paymentId) throw new ValidationError('razorpayPaymentId is required');
    if (!signature) throw new ValidationError('razorpaySignature is required');

    if (!isRazorpayConfigured()) {
        // Without gateway keys there is no payment to check, so never hand out balance on a live server.
        if (process.env.NODE_ENV === 'production') {
            throw new ValidationError('Online payment is not available right now');
        }
        const amount = Number(payload?.amount);
        if (!Number.isFinite(amount) || amount <= 0) throw new ValidationError('amount is required');
        await creditWalletTopup(userId, { amount, orderId, paymentId, signature, dev: true });
        return { wallet: await getUserWallet(userId) };
    }

    if (!verifyPaymentSignature(orderId, paymentId, signature)) {
        throw new ValidationError('Payment verification failed');
    }

    const rzOrder = await fetchRazorpayOrder(orderId);
    if (!String(rzOrder?.receipt || '').startsWith(topupReceiptPrefix(userId))) {
        throw new ValidationError('This payment does not belong to your wallet top-up');
    }

    await creditWalletTopup(userId, { amount: Number(rzOrder.amount) / 100, orderId, paymentId, signature });
    return { wallet: await getUserWallet(userId) };
};

export const deductWalletBalance = async (userId, amountInr, description = 'Order payment', metadata = {}) => {
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount <= 0) {
        throw new ValidationError('Invalid deduction amount');
    }

    const { userId: oid } = await ensureWallet(userId);
    // Balance check and debit in one update, so two parallel orders cannot spend the same money.
    const wallet = await FoodUserWallet.findOneAndUpdate(
        { userId: oid, balance: { $gte: amount } },
        {
            $inc: { balance: -amount },
            $push: {
                transactions: {
                    $each: [{
                        type: 'deduction',
                        amount,
                        status: 'Completed',
                        description,
                        metadata: { source: 'order_payment', ...(metadata || {}) }
                    }],
                    $position: 0
                }
            }
        },
        { new: true }
    );
    if (!wallet) {
        throw new ValidationError('Insufficient wallet balance');
    }
    await syncUserWalletBalance(oid, wallet.balance);

    return { wallet: await getUserWallet(userId) };
};

/**
 * Returns what was debited for an order. Safe to call repeatedly: it refunds at most once,
 * and nothing for orders where no money was ever taken from the wallet.
 */
export const refundWalletOrderPayment = async (userId, orderMongoId, description = 'Order refund') => {
    const orderId = String(orderMongoId || '');
    const existing = await FoodUserWallet.findOne({ userId }).lean();
    const debit = existing?.transactions?.find(
        (t) => t.type === 'deduction' && t.metadata?.orderId === orderId
    );
    if (!debit) return 0;

    const amount = Number(debit.amount) || 0;
    const wallet = await FoodUserWallet.findOneAndUpdate(
        {
            userId,
            transactions: { $not: { $elemMatch: { type: 'refund', 'metadata.orderId': orderId } } }
        },
        {
            $inc: { balance: amount },
            $push: {
                transactions: {
                    $each: [{
                        type: 'refund',
                        amount,
                        status: 'Completed',
                        description,
                        metadata: { source: 'order_refund', orderId }
                    }],
                    $position: 0
                }
            }
        },
        { new: true }
    );
    if (!wallet) return 0;
    await syncUserWalletBalance(userId, wallet.balance);
    return amount;
};

/** Credits a refund. With `oncePerOrder`, a second refund for the same metadata.orderId is ignored. */
export const refundWalletBalance = async (
    userId,
    amountInr,
    description = 'Order refund',
    metadata = {},
    { oncePerOrder = false } = {}
) => {
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount <= 0) {
        return { wallet: await getUserWallet(userId) };
    }

    await creditWalletAtomically(
        userId,
        {
            type: 'refund',
            amount,
            status: 'Completed',
            description,
            metadata: { source: 'order_refund', ...(metadata || {}) }
        },
        oncePerOrder ? { unless: { type: 'refund', 'metadata.orderId': metadata.orderId } } : {}
    );

    return { wallet: await getUserWallet(userId) };
};
