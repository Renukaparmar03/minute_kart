import { sendResponse, sendError } from '../../../../utils/response.js';
import { FoodRestaurantWithdrawal } from '../models/foodRestaurantWithdrawal.model.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { parsePayoutAmount, withPayoutLock } from '../../../../core/payments/payoutLock.js';
import { getRestaurantFinance } from '../services/restaurantFinance.service.js';

export const createWithdrawalRequestController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const { bankDetails } = req.body || {};

        if (!restaurantId) return sendError(res, 401, 'Restaurant authentication required');
        const amount = parsePayoutAmount(req.body?.amount);

        const withdrawal = await withPayoutLock('RESTAURANT', restaurantId, async () => {
            const finance = await getRestaurantFinance(restaurantId);
            const availableBalance = finance?.currentCycle?.estimatedPayout || 0;
            if (amount > availableBalance) {
                throw new ValidationError(`Insufficient balance. Available: ₹${availableBalance}`);
            }
            return FoodRestaurantWithdrawal.create({ restaurantId, amount, bankDetails, status: 'pending' });
        });

        return sendResponse(res, 201, 'Withdrawal request submitted successfully', withdrawal);
    } catch (error) {
        next(error);
    }
};

export const listMyWithdrawalsController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        if (!restaurantId) return sendError(res, 401, 'Restaurant authentication required');

        const withdrawals = await FoodRestaurantWithdrawal.find({ restaurantId })
            .sort({ createdAt: -1 })
            .lean();

        return sendResponse(res, 200, 'Withdrawals fetched successfully', withdrawals);
    } catch (error) {
        next(error);
    }
};
