// Labels the apps use when reverse geocoding has not produced a real city.
const PLACEHOLDER_CITIES = new Set(['current location', 'unknown city', 'select location']);

/**
 * City to filter restaurants by, or '' when city must not be used.
 * A zone already defines the serviceable area. The geocoded city name varies between
 * lookups, so combining it with a zone would randomly hide restaurants of that zone.
 */
export const resolveCityFilter = (city, hasZoneFilter = false) => {
    if (hasZoneFilter) return '';
    const value = String(city || '').trim().slice(0, 80);
    return PLACEHOLDER_CITIES.has(value.toLowerCase()) ? '' : value;
};
