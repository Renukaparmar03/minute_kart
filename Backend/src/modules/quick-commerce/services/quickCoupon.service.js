import { NotFoundError, ValidationError } from '../../../core/auth/errors.js';
import { getQuickCoupons } from './content.service.js';

// Coupons store their window as validFrom/validTill (seller/admin) or startDate/expiryDate (legacy).
export const isCouponUsableNow = (coupon, now = new Date()) => {
  if (!coupon || coupon.isActive === false) return false;
  if (coupon.status && String(coupon.status).toLowerCase() !== 'active') return false;
  const from = coupon.validFrom || coupon.startDate;
  const till = coupon.validTill || coupon.expiryDate;
  if (from && new Date(from) > now) return false;
  if (till && new Date(till) < now) return false;
  return true;
};

/**
 * Works out what a coupon is worth for a cart. Used both for the "Apply" preview and when the order
 * is placed, so the two can never disagree. Throws when the coupon cannot be used.
 * @param {{ code: string, cartTotal: number, lines: { sellerId: any, price: number, quantity: number }[] }} input
 */
export const evaluateQuickCoupon = async ({ code, cartTotal = 0, lines = [] }) => {
  const normalizedCode = String(code || '').trim().toUpperCase();
  const matches = (await getQuickCoupons()).filter(
    (c) => String(c.code || '').toUpperCase() === normalizedCode
  );
  if (!matches.length) throw new NotFoundError('Coupon not found or expired');

  const now = new Date();
  const usable = matches.filter((c) => isCouponUsableNow(c, now));
  if (!usable.length) {
    const notStarted = matches.some((c) => {
      const from = c.validFrom || c.startDate;
      return c.isActive !== false && from && new Date(from) > now;
    });
    throw new ValidationError(notStarted ? 'This coupon is not active yet' : 'This coupon has expired');
  }

  const sellerSubtotal = (sellerId) =>
    lines
      .filter((line) => String(line.sellerId) === String(sellerId))
      .reduce((sum, line) => sum + Number(line.price || 0) * Number(line.quantity || 0), 0);

  // Prefer a platform-wide coupon, otherwise the seller coupon whose seller is in the cart.
  let coupon = usable.find((c) => !c.sellerId);
  let total = Number(cartTotal || 0);
  if (!coupon) {
    coupon = usable.find((c) => sellerSubtotal(c.sellerId) > 0);
    if (!coupon) throw new ValidationError('This coupon is not valid for the items in your cart');
    total = Math.min(total || Infinity, sellerSubtotal(coupon.sellerId));
  }

  const minOrder = Number(coupon.minOrderValue || coupon.minOrder || 0);
  if (minOrder > 0 && total < minOrder) {
    throw new ValidationError(`Minimum order value of ₹${minOrder} required for this coupon`);
  }

  const discountType = String(coupon.discountType || 'flat').toLowerCase();
  const discountValue = Number(coupon.discountValue || coupon.discount || 0);
  const maxDiscount = Number(coupon.maxDiscount || coupon.maxDiscountValue || 0);
  let discountAmount = discountValue;
  if (discountType === 'percent' || discountType === 'percentage') {
    discountAmount = Math.round((total * discountValue) / 100);
    if (maxDiscount > 0) discountAmount = Math.min(discountAmount, maxDiscount);
  }

  return {
    code: coupon.code,
    description: coupon.description,
    discountAmount: Math.max(0, Math.min(discountAmount, total)),
    discountType,
    discountValue,
  };
};
