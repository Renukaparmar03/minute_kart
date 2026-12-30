const toNumber = (value) => {
  if (value === null || value === undefined || value === "") return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * What the restaurant receives for an order: food + packaging, less commission.
 * Mirrors restaurantNet in the backend's foodTransaction.service.js. Never falls
 * back to the customer total, which includes delivery and platform fees.
 */
export const getRestaurantNetAmount = (order) => {
  const settled = toNumber(order?.restaurantEarning?.amount)
  if (settled !== null) return settled

  const pricing = order?.pricing || {}
  const itemsTotal = (Array.isArray(order?.items) ? order.items : []).reduce(
    (sum, item) => sum + (toNumber(item?.price) || 0) * (toNumber(item?.quantity) || 1),
    0,
  )
  const net =
    (toNumber(pricing.subtotal) ?? itemsTotal) +
    (toNumber(pricing.packagingFee) || 0) -
    (toNumber(pricing.restaurantCommission) || 0)

  return Math.max(0, Math.round(net * 100) / 100)
}
