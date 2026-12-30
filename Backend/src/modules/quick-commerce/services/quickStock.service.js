import { QuickProduct } from '../models/product.model.js';
import { logger } from '../../../utils/logger.js';
import { findVariant } from './productPricing.js';

const stockOf = (doc) => Number(doc?.stock) || 0;

/**
 * Which variant a line's units belong to; null means they are tracked on the product itself.
 * A single-variant product keeps `product.stock` and its variant in step, so it needs no variant.
 */
const resolveStockVariant = (product, item, qty, isReserve) => {
  const variants = Array.isArray(product.variants) ? product.variants : [];
  if (variants.length < 2) return null;

  const byId = item.stockVariantId
    ? variants.find((v) => String(v._id) === String(item.stockVariantId))
    : null;
  const matched = byId || findVariant(product, item.variantSku, { name: item.name, weight: item.weight });
  if (matched || !isReserve) return matched || null;

  // The customer picked no variant: use the first one that can fill the line. If no variant holds
  // stock at all, the seller only tracks a product-level count.
  if (variants.every((v) => stockOf(v) <= 0)) return null;
  return variants.find((v) => stockOf(v) >= qty) || variants[0];
};

/** Applies one line. Returns the variant used ('' when product-level), or null if it could not be applied. */
const applyDelta = async (item, sign) => {
  const qty = Math.max(0, Number(item?.quantity) || 0);
  if (!qty || !item?.productId) return null;

  const product = await QuickProduct.findById(item.productId).select('stock variants').lean();
  if (!product) return null;

  const variant = resolveStockVariant(product, item, qty, sign < 0);
  const isSingleVariant = product.variants?.length === 1;
  const filter = { _id: product._id };
  let update;

  if (variant) {
    // Reserve only succeeds if enough is left (atomic, so concurrent orders can't oversell).
    if (sign < 0) filter.variants = { $elemMatch: { _id: variant._id, stock: { $gte: qty } } };
    update = [
      {
        $set: {
          variants: {
            $map: {
              input: '$variants',
              as: 'v',
              in: {
                $cond: [
                  { $eq: ['$$v._id', variant._id] },
                  { $mergeObjects: ['$$v', { stock: { $add: [{ $ifNull: ['$$v.stock', 0] }, sign * qty] } }] },
                  '$$v',
                ],
              },
            },
          },
        },
      },
      // The product total is always the sum of its variants.
      { $set: { stock: { $sum: '$variants.stock' } } },
    ];
  } else {
    if (sign < 0) filter.stock = { $gte: qty };
    update = [{ $set: { stock: { $add: [{ $ifNull: ['$stock', 0] }, sign * qty] } } }];
    if (isSingleVariant) {
      update.push({
        $set: {
          variants: {
            $map: { input: '$variants', as: 'v', in: { $mergeObjects: ['$$v', { stock: '$stock' }] } },
          },
        },
      });
    }
  }

  const result = await QuickProduct.updateOne(filter, update);
  if (!result.matchedCount) return null;
  return variant ? String(variant._id) : '';
};

/**
 * Atomically takes `quantity` units of stock for each line. If any line can't be fulfilled
 * everything already reserved is put back and the offending line is returned in `failed`.
 * `reserved` keeps the order of `items`; store each `stockVariantId` on the order so a
 * cancellation returns the units to the same variant.
 */
export const reserveQuickStock = async (items = []) => {
  const reserved = [];
  for (const item of items) {
    const stockVariantId = await applyDelta(item, -1);
    if (stockVariantId === null) {
      await releaseQuickStock(reserved);
      return { ok: false, failed: item, reserved: [] };
    }
    reserved.push({ ...item, stockVariantId });
  }
  return { ok: true, failed: null, reserved };
};

export const releaseQuickStock = async (items = []) => {
  for (const item of items) {
    try {
      await applyDelta(item, 1);
    } catch (error) {
      logger.error(`Failed to restore quick stock for ${item?.productId}: ${error?.message || error}`);
    }
  }
};

/** Put stock back for a cancelled order (idempotent via the order's `stockReleased` flag). */
export const releaseStockForCancelledOrder = async (order) => {
  try {
    if (!order || order.stockReleased) return;
    if (!['quick', 'mixed'].includes(order.orderType)) return;
    if (!String(order.orderStatus || '').startsWith('cancelled')) return;

    const model = order.constructor;
    const claimed = await model.updateOne(
      { _id: order._id, stockReleased: { $ne: true } },
      { $set: { stockReleased: true } },
    );
    if (!claimed.modifiedCount) return;
    order.stockReleased = true;

    const lines = (order.items || [])
      .filter((item) => item?.type === 'quick' && item?.itemId)
      .map((item) => ({
        productId: String(item.itemId).split('::')[0],
        stockVariantId: item.stockVariantId || '',
        variantSku: item.variantSku || '',
        name: item.name,
        quantity: item.quantity,
      }));
    await releaseQuickStock(lines);
  } catch (error) {
    logger.error(`releaseStockForCancelledOrder failed: ${error?.message || error}`);
  }
};
