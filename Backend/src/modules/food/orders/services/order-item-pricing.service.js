import mongoose from 'mongoose';
import { FoodItem } from '../../admin/models/food.model.js';
import { FoodAddon } from '../../restaurant/models/foodAddon.model.js';
import { FoodCustomCakeRequest } from '../../restaurant/models/customCakeRequest.model.js';
import { QuickProduct } from '../../../quick-commerce/models/product.model.js';
import { approvedProductFilter, findVariant } from '../../../quick-commerce/services/productPricing.js';
import { ValidationError } from '../../../../core/auth/errors.js';

// Item prices and names sent by the app cannot be trusted: everything charged comes from the database.

const unavailable = (item) =>
    new ValidationError(`${item?.name || 'An item'} is no longer available. Please remove it and add it again.`);

async function priceCustomCake(items, userId, dto) {
    const request = mongoose.isValidObjectId(dto.customCakeRequestId)
        ? await FoodCustomCakeRequest.findById(dto.customCakeRequestId).lean()
        : null;
    if (!request || String(request.userId) !== String(userId)) {
        throw new ValidationError('Custom cake request not found.');
    }
    if (!['quoted', 'confirmed'].includes(request.status) || !(Number(request.quotePrice) > 0)) {
        throw new ValidationError('This custom request does not have a confirmed quote.');
    }
    if (items.length !== 1 || items[0].type !== 'food' || String(items[0].sourceId) !== String(request.restaurantId)) {
        throw new ValidationError('Cart must contain exactly one custom cake for custom cake checkouts.');
    }
    const price = Number(request.quotePrice);
    return [{ ...items[0], name: `Custom Cake (${request.cakeType})`, price, variantPrice: price, variantId: undefined, variantName: undefined, quantity: 1 }];
}

async function priceFoodItem(item) {
    const [baseId, suffix] = String(item.itemId || item.id || '').split('::');
    if (!mongoose.isValidObjectId(baseId) || !mongoose.isValidObjectId(item.sourceId)) throw unavailable(item);

    const food = await FoodItem.findOne({ _id: baseId, restaurantId: item.sourceId }).lean();
    if (food) {
        if (food.approvalStatus !== 'approved' || food.isAvailable === false) throw unavailable(item);
        const key = String(item.variantId || (suffix && suffix !== 'base' ? suffix : ''));
        const variant = key
            ? (food.variants || []).find((v) => String(v._id) === key || v.name === key || v.name === item.variantName)
            : null;
        if (key && !variant) throw unavailable(item);
        const price = Number(variant ? variant.price : food.price);
        return {
            ...item,
            name: food.name,
            price,
            variantPrice: price,
            variantId: variant ? String(variant._id) : undefined,
            variantName: variant?.name,
            isVeg: food.foodType === 'Veg',
        };
    }

    const addon = await FoodAddon.findOne({
        _id: baseId,
        restaurantId: item.sourceId,
        isDeleted: { $ne: true },
        isAvailable: { $ne: false },
        published: { $ne: null },
    }).lean();
    if (!addon) throw unavailable(item);
    const price = Number(addon.published.price);
    return { ...item, name: addon.published.name, price, variantPrice: price, variantId: undefined, variantName: undefined };
}

async function priceQuickItem(item) {
    const [productId, suffix] = String(item.itemId || item.id || '').split('::');
    const product = mongoose.isValidObjectId(productId)
        ? await QuickProduct.findOne({ _id: productId, ...approvedProductFilter }).lean()
        : null;
    if (!product) throw unavailable(item);

    const variant = findVariant(product, item.variantId || suffix, { name: item.name });
    const source = variant || product;
    const price = Number(source.salePrice || 0) > 0 ? Number(source.salePrice) : Number(source.price || 0);
    return {
        ...item,
        name: variant ? `${product.name} (${variant.name})` : product.name,
        price,
        variantPrice: price,
        variantName: variant?.name,
        variantSku: variant?.sku || '',
        sourceId: product.sellerId ? String(product.sellerId) : item.sourceId,
    };
}

export async function priceOrderItems(items, userId, dto = {}) {
    if (dto.isCustomCake) return priceCustomCake(items, userId, dto);
    return Promise.all(items.map((item) => (item.type === 'quick' ? priceQuickItem(item) : priceFoodItem(item))));
}
