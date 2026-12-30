import mongoose from 'mongoose';
import { ValidationError } from '../auth/errors.js';

const LOCK_MS = 30 * 1000;

const payoutLockSchema = new mongoose.Schema(
    {
        _id: { type: String, required: true },
        expiresAt: { type: Date, required: true }
    },
    { collection: 'payout_locks', versionKey: false }
);
// Locks are removed after use; this only cleans up after a crashed process.
payoutLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const PayoutLock = mongoose.model('PayoutLock', payoutLockSchema);

/**
 * Runs `fn` while no other request for the same owner is inside it, across all server processes.
 * Withdrawals check a computed balance and then insert a request; without this, tapping "Withdraw"
 * several times at once lets every request pass the same balance check.
 */
export async function withPayoutLock(ownerType, ownerId, fn) {
    const key = `${ownerType}:${ownerId}`;
    const expiresAt = new Date(Date.now() + LOCK_MS);
    try {
        // Takes over an expired lock; a live one makes the upsert fail on the duplicate _id.
        await PayoutLock.updateOne(
            { _id: key, expiresAt: { $lt: new Date() } },
            { $set: { expiresAt } },
            { upsert: true }
        );
    } catch (err) {
        if (err?.code === 11000) {
            throw new ValidationError('Your previous request is still being processed. Please try again in a moment.');
        }
        throw err;
    }
    try {
        return await fn();
    } finally {
        await PayoutLock.deleteOne({ _id: key, expiresAt }).catch(() => {});
    }
}

/** Parses a withdrawal amount in rupees; anything that is not a positive number is a client error. */
export function parsePayoutAmount(value) {
    const amount = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
    if (!Number.isFinite(amount) || amount < 1) throw new ValidationError('Enter a valid withdrawal amount');
    return Math.round(amount * 100) / 100;
}
