import mongoose from 'mongoose';
import { FoodZone } from '../../admin/models/zone.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { Seller } from '../../../quick-commerce/seller/models/seller.model.js';
import { QuickZone } from '../../../quick-commerce/models/quick_zone.model.js';
import { isPointInPolygon } from '../../../../utils/geo.js';

/** Rider fields needed by isRiderInZone. */
export const RIDER_ZONE_FIELDS = 'lastLat lastLng city state address';

const contains = (zone, lat, lng) => isPointInPolygon(lat, lng, zone.coordinates);

const toLatLng = (location) => {
  const [lng, lat] = location?.coordinates || [];
  if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
  if (Number.isFinite(location?.latitude) && Number.isFinite(location?.longitude)) {
    return { lat: location.latitude, lng: location.longitude };
  }
  return null;
};

export async function loadActiveZones() {
  const [food, quick] = await Promise.all([
    FoodZone.find({ isActive: true }).lean(),
    QuickZone.find({ isActive: true }).lean(),
  ]);
  return { food, quick };
}

/**
 * Zone of a restaurant or seller: its assigned zone, else the one its location falls in.
 * Null when no active zone matches; such a source is not restricted to a zone.
 */
export function resolveSourceZone(source, sourceType, zones) {
  if (!source) return null;
  // A seller's assigned zone may come from either collection (shopInfo.zoneSource).
  const candidates = sourceType === 'quick' ? [...zones.quick, ...zones.food] : zones.food;
  const zoneId = source.zoneId || source.shopInfo?.zoneId;
  const assigned = zoneId && candidates.find((z) => String(z._id) === String(zoneId));
  if (assigned) return assigned;

  const point = toLatLng(source.location);
  return (point && candidates.find((z) => contains(z, point.lat, point.lng))) || null;
}

/**
 * The last known GPS position decides. A rider who never shared one is matched by registered
 * city/address, the same way the admin panel derives a rider's zone.
 */
export function isRiderInZone(rider, zone) {
  if (!zone) return true;
  if (!rider) return false;
  if (Number.isFinite(rider.lastLat) && Number.isFinite(rider.lastLng)) {
    return contains(zone, rider.lastLat, rider.lastLng);
  }
  const registered = [rider.city, rider.state, rider.address].filter(Boolean).join(' ').toLowerCase();
  return [zone.name, zone.zoneName, zone.serviceLocation].some((name) => {
    const label = String(name || '').trim().toLowerCase();
    return label !== '' && registered.includes(label);
  });
}

export async function filterRidersInSourceZone(riders, source, sourceType = 'food') {
  const zone = resolveSourceZone(source, sourceType, await loadActiveZones());
  return zone ? riders.filter((rider) => isRiderInZone(rider, zone)) : riders;
}

/** Where a rider collects the order from; quick orders have a seller instead of a restaurant. */
export function getDispatchSource(order) {
  if (order?.orderType !== 'quick') {
    return { sourceType: 'food', sourceId: order?.restaurantId?._id || order?.restaurantId || null };
  }
  const sourceId =
    order.items?.find((item) => item?.type === 'quick' && item?.sourceId)?.sourceId ||
    order.pickupPoints?.find((point) => point?.pickupType === 'quick' && point?.sourceId)?.sourceId ||
    null;
  return { sourceType: 'quick', sourceId: mongoose.isValidObjectId(sourceId) ? sourceId : null };
}

/** Keeps the orders whose pickup zone contains the rider. */
export async function filterOrdersInRiderZone(orders, rider) {
  if (!orders.length) return orders;
  const sources = orders.map(getDispatchSource);
  const idsOf = (type) => [
    ...new Set(sources.filter((s) => s.sourceType === type && mongoose.isValidObjectId(s.sourceId)).map((s) => String(s.sourceId))),
  ];
  const [zones, restaurants, sellers] = await Promise.all([
    loadActiveZones(),
    FoodRestaurant.find({ _id: { $in: idsOf('food') } }).select('zoneId location').lean(),
    Seller.find({ _id: { $in: idsOf('quick') } }).select('shopInfo location').lean(),
  ]);
  const zoneBySource = new Map([
    ...restaurants.map((r) => [`food:${r._id}`, resolveSourceZone(r, 'food', zones)]),
    ...sellers.map((s) => [`quick:${s._id}`, resolveSourceZone(s, 'quick', zones)]),
  ]);
  return orders.filter((_, i) =>
    isRiderInZone(rider, zoneBySource.get(`${sources[i].sourceType}:${sources[i].sourceId}`)),
  );
}
