import { FoodZone } from '../../admin/models/zone.model.js';
import { isPointInPolygon } from '../../landing/controllers/zonePublic.controller.js';

const toLatLng = (location) => {
  const coords = location?.coordinates;
  if (!Array.isArray(coords) || coords.length !== 2) return null;
  const lng = Number(coords[0]);
  const lat = Number(coords[1]);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
};

const contains = (zone, point) => isPointInPolygon(point.lat, point.lng, zone.coordinates);

/**
 * The delivery address must lie in the same zone as every pickup source in the order.
 * A source's zone is its assigned zone, else the zone its own location falls in.
 * Sources for which no active zone can be resolved are not restricted.
 */
export async function checkDeliveryZone(sourceMap, address) {
  const zones = await FoodZone.find({ isActive: true }).lean();
  const deliveryPoint = toLatLng(address?.location);

  for (const source of sourceMap.values()) {
    const sourcePoint = toLatLng(source.location);
    const zone =
      zones.find((z) => String(z._id) === String(source.zoneId)) ||
      (sourcePoint && zones.find((z) => contains(z, sourcePoint)));
    if (!zone) continue;
    if (deliveryPoint && contains(zone, deliveryPoint)) continue;

    const zoneName = zone.name || zone.zoneName || zone.serviceLocation || 'the same';
    return {
      deliverable: false,
      zoneName,
      message: `${source.sourceName} delivers only within the ${zoneName} zone. Please select a delivery address inside this zone.`,
    };
  }

  return { deliverable: true };
}
