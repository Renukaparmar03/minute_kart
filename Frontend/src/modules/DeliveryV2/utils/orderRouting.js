const formatCoordinateAddress = (location) => {
  if (!location) return "";
  const lat = Number(location.lat);
  const lng = Number(location.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return "";
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
};

export const normalizeLocationPoint = (value) => {
  if (!value || typeof value !== "object") return null;

  if (Array.isArray(value.coordinates) && value.coordinates.length >= 2) {
    const lng = Number(value.coordinates[0]);
    const lat = Number(value.coordinates[1]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
  }

  if (value.location && typeof value.location === "object") {
    const nested = normalizeLocationPoint(value.location);
    if (nested) return nested;
  }

  const lat = Number(value.lat ?? value.latitude);
  const lng = Number(value.lng ?? value.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
  return null;
};

export const normalizePickupPoints = (order) => {
  const raw = Array.isArray(order?.pickupPoints) ? order.pickupPoints : [];
  const explicitOrderType = String(
    order?.orderType || order?.serviceType || order?.type || "",
  )
    .trim()
    .toLowerCase();
  const normalized = raw
    .map((point, index) => {
      const location = normalizeLocationPoint(point?.location);
      if (!location) return null;
      const pickupType = point?.pickupType === "quick" ? "quick" : "food";
      const sourceName = String(
        point?.sourceName ||
          point?.name ||
          (pickupType === "quick" ? "Seller store" : "Restaurant"),
      ).trim();
      const address = String(
        point?.address ||
          point?.formattedAddress ||
          point?.location?.address ||
          point?.location?.formattedAddress ||
          "",
      ).trim();
      return {
        id: point?.legId || `${pickupType || "pickup"}:${point?.sourceId || index}`,
        pickupType,
        sourceId: String(point?.sourceId || ""),
        sourceName,
        address: address || formatCoordinateAddress(location),
        phone: String(point?.phone || point?.contactPhone || "").trim(),
        location,
        image: point?.profileImage || point?.image || point?.logo || "",
        profileImage: point?.profileImage || point?.image || point?.logo || "",
      };
    })
    .filter(Boolean);

  if (normalized.length > 0) return normalized;

  const dispatchLegLocation = normalizeLocationPoint(
    order?.dispatchLeg?.location ||
      order?.pickupLocation ||
      order?.restaurantLocation ||
      order?.restaurantId,
  );
  const dispatchLegId = String(order?.dispatchLeg?.legId || "").trim();
  if (dispatchLegLocation && dispatchLegId) {
    const pickupType = order?.dispatchLeg?.pickupType === "quick" ? "quick" : "food";
    const sourceName = String(
      order?.dispatchLeg?.sourceName ||
        (pickupType === "quick"
          ? order?.storeName || order?.sellerName || "Seller store"
          : order?.restaurantName || order?.restaurantId?.restaurantName || "Restaurant"),
    ).trim();
    const address = String(
      order?.dispatchLeg?.address ||
        order?.pickupAddress ||
        (pickupType === "quick"
          ? order?.storeAddress || order?.sellerAddress
          : order?.restaurantAddress || order?.restaurantLocation?.address) ||
        "",
    ).trim();

    return [
      {
        id: dispatchLegId,
        pickupType,
        sourceId: String(order?.dispatchLeg?.sourceId || ""),
        sourceName,
        address: address || formatCoordinateAddress(dispatchLegLocation),
        phone: String(
          order?.dispatchLeg?.phone ||
            (pickupType === "quick"
              ? order?.storePhone || order?.sellerPhone
              : order?.restaurantPhone || order?.restaurantId?.phone || order?.restaurantId?.ownerPhone) ||
            "",
        ).trim(),
        location: dispatchLegLocation,
        image: order?.storeImage || order?.restaurantImage || order?.seller?.profileImage || order?.restaurantId?.profileImage || "",
        profileImage: order?.storeImage || order?.restaurantImage || order?.seller?.profileImage || order?.restaurantId?.profileImage || "",
      },
    ];
  }

  const restaurantLocation = normalizeLocationPoint(
    order?.restaurantLocation || order?.restaurantId || order?.storeLocation || order?.sellerLocation,
  );
  if (!restaurantLocation) return [];
  const fallbackPickupType = explicitOrderType === "quick" ? "quick" : "food";
  const fallbackSourceName = String(
    fallbackPickupType === "quick"
      ? order?.storeName ||
          order?.sellerName ||
          order?.seller?.shopName ||
          order?.seller?.name ||
          "Seller store"
      : order?.restaurantName || order?.restaurantId?.restaurantName || order?.restaurantId?.name || "Restaurant",
  ).trim();
  const fallbackAddress = String(
    fallbackPickupType === "quick"
      ? order?.storeAddress ||
          order?.sellerAddress ||
          order?.seller?.location?.address ||
          order?.seller?.location?.formattedAddress ||
          ""
      : order?.restaurantAddress || order?.restaurantLocation?.address || ""
  ).trim();
  const fallbackPhone = String(
    fallbackPickupType === "quick"
      ? order?.storePhone || order?.sellerPhone || order?.seller?.phone || ""
      : order?.restaurantPhone || order?.restaurantId?.phone || order?.restaurantId?.ownerPhone || ""
  ).trim();

  return [
    {
      id: `${fallbackPickupType}:primary`,
      pickupType: fallbackPickupType,
      sourceId: String(
        fallbackPickupType === "quick"
          ? order?.storeId || order?.sellerId || order?.seller?._id || ""
          : order?.restaurantId?._id || order?.restaurantId || "",
      ),
      sourceName: fallbackSourceName,
      address: fallbackAddress || formatCoordinateAddress(restaurantLocation),
      phone: fallbackPhone,
      location: restaurantLocation,
      image: fallbackPickupType === "quick"
        ? (order?.storeImage || order?.sellerImage || order?.seller?.profileImage || "")
        : (order?.restaurantImage || order?.restaurantId?.profileImage || order?.restaurantId?.logo || ""),
      profileImage: fallbackPickupType === "quick"
        ? (order?.storeImage || order?.sellerImage || order?.seller?.profileImage || "")
        : (order?.restaurantImage || order?.restaurantId?.profileImage || order?.restaurantId?.logo || ""),
    },
  ];
};

/** Customer name, phone, address and Google Maps directions link for the drop leg. */
export const getCustomerDrop = (order) => {
  const address = order?.deliveryAddress || {};
  const addressText =
    [
      address.street || address.addressLine1,
      address.additionalDetails,
      address.landmark,
      address.city,
      address.state,
      address.zipCode,
    ]
      .map((part) => String(part || "").trim())
      .filter(Boolean)
      .join(", ") ||
    address.formattedAddress ||
    order?.customerAddress ||
    "";
  const location =
    normalizeLocationPoint(order?.customerLocation) || normalizeLocationPoint(address);
  const destination = location ? `${location.lat},${location.lng}` : addressText;

  return {
    name:
      order?.customerName || address.fullName || address.name || order?.userId?.name || "Customer",
    phone: String(
      order?.customerPhone || address.phone || order?.userId?.phone || order?.userPhone || "",
    ).trim(),
    address: addressText || formatCoordinateAddress(location),
    mapsUrl: destination
      ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}`
      : "",
  };
};

export const getPrimaryPickupLocation = (order) => {
  const pickupPoints = normalizePickupPoints(order);
  return pickupPoints[0]?.location || null;
};

export const isMixedOrder = (order) => {
  const explicitType = String(
    order?.orderType || order?.serviceType || order?.type || "",
  )
    .trim()
    .toLowerCase();

  if (explicitType === "mixed") return true;

  const pickupPoints = normalizePickupPoints(order);
  if (pickupPoints.length <= 1) return false;

  const pickupTypes = new Set(
    pickupPoints.map((point) => String(point?.pickupType || "food").toLowerCase()),
  );

  return pickupTypes.size > 1;
};
