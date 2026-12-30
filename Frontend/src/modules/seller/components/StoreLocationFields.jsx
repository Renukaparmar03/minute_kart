import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2, MapPin } from "lucide-react";
import { toast } from "sonner";
import { getGoogleMapsApiKey } from "@food/utils/googleMapsApiKey";

// Same script id as restaurant onboarding, so the Maps script is never added twice.
const MAPS_SCRIPT_ID = "restaurant-onboarding-maps-script";
const placesReady = () => Boolean(window.google?.maps?.places?.Autocomplete);

const loadGoogleMaps = async () => {
  if (placesReady()) return true;
  const apiKey = await getGoogleMapsApiKey();
  if (!apiKey) return false;

  if (!document.getElementById(MAPS_SCRIPT_ID)) {
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.id = MAPS_SCRIPT_ID;
      script.src = `https://maps.googleapis.com/maps/api/js?key=${apiKey}&libraries=places&v=weekly`;
      script.async = true;
      script.onload = resolve;
      script.onerror = () => {
        script.remove(); // lets the next attempt retry
        reject(new Error("Google Maps failed to load"));
      };
      document.head.appendChild(script);
    });
  }

  for (let i = 0; i < 50 && !placesReady(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return placesReady();
};

const parsePlace = (place) => {
  const components = Array.isArray(place?.address_components) ? place.address_components : [];
  const get = (types) =>
    components.find((c) => types.some((type) => c.types?.includes(type)))?.long_name || "";
  return {
    address: place?.formatted_address || "",
    area: get(["sublocality_level_1", "sublocality", "neighborhood"]) || get(["locality"]),
    city: get(["locality"]) || get(["administrative_area_level_2"]),
    state: get(["administrative_area_level_1"]),
    pincode: get(["postal_code"]),
  };
};

const inputClass =
  "w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 font-semibold outline-none focus:border-slate-900";
const autoFilledClass = `${inputClass} read-only:cursor-not-allowed read-only:bg-slate-100`;

export default function StoreLocationFields({
  form,
  setForm,
  zones,
  zonesLoading,
  findMatchingZone,
  isOutsideZones,
}) {
  const searchInputRef = useRef(null);
  const [isLocating, setIsLocating] = useState(false);
  // Fields Google supplied are read-only; ones it could not supply stay editable.
  const [autoFilled, setAutoFilled] = useState({});

  const updateField = (field, value) => setForm((prev) => ({ ...prev, [field]: value }));

  const applyPlace = (place, lat, lng) => {
    const parsed = parsePlace(place);
    // The zone itself is set by the parent, which matches it from lat/lng.
    setForm((prev) => ({
      ...prev,
      ...parsed,
      addressLine1: parsed.address,
      lat: Number(lat.toFixed(6)),
      lng: Number(lng.toFixed(6)),
    }));
    setAutoFilled({
      area: Boolean(parsed.area),
      city: Boolean(parsed.city),
      state: Boolean(parsed.state),
      pincode: Boolean(parsed.pincode),
    });
    if (zonesLoading) return;
    if (findMatchingZone(lat, lng, zones)) {
      toast.success("Zone auto-selected based on address!");
    } else {
      toast.warning("Selected address is outside Minutekart service zones.");
    }
  };

  // The Google listener is attached once, so it reads the latest handler from here.
  const applyPlaceRef = useRef(applyPlace);
  useEffect(() => {
    applyPlaceRef.current = applyPlace;
  });

  useEffect(() => {
    let cancelled = false;
    let listener;

    loadGoogleMaps()
      .catch(() => false)
      .then((loaded) => {
        if (cancelled || !searchInputRef.current) return;
        if (!loaded) {
          toast.error("Google location search could not be loaded. Please refresh the page.");
          return;
        }
        const autocomplete = new window.google.maps.places.Autocomplete(searchInputRef.current, {
          fields: ["formatted_address", "address_components", "geometry"],
          componentRestrictions: { country: "in" },
        });
        listener = autocomplete.addListener("place_changed", () => {
          const place = autocomplete.getPlace();
          const location = place?.geometry?.location;
          if (!location) {
            toast.error("Please select an address from the suggestions.");
            return;
          }
          applyPlaceRef.current(place, location.lat(), location.lng());
        });
      });

    return () => {
      cancelled = true;
      listener?.remove();
    };
  }, []);

  const handleUseCurrentLocation = () => {
    if (!navigator.geolocation) {
      toast.error("Geolocation is not supported by your browser.");
      return;
    }

    setIsLocating(true);
    navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        try {
          if (!(await loadGoogleMaps())) throw new Error("Google Maps failed to load");
          const { results } = await new window.google.maps.Geocoder().geocode({
            location: { lat: coords.latitude, lng: coords.longitude },
          });
          if (!results?.[0]) throw new Error("No address found");
          if (searchInputRef.current) {
            searchInputRef.current.value = results[0].formatted_address || "";
          }
          applyPlaceRef.current(results[0], coords.latitude, coords.longitude);
        } catch {
          toast.error("Failed to determine address for this location.");
        } finally {
          setIsLocating(false);
        }
      },
      (error) => {
        toast.error(
          error.code === error.PERMISSION_DENIED
            ? "Permission denied. Please enable location services in your browser settings."
            : "Failed to get current location.",
        );
        setIsLocating(false);
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  };

  return (
    <div className="space-y-4 rounded-[24px] border border-slate-200 bg-slate-50/70 p-4 md:col-span-2">
      <div className="space-y-1">
        <p className="text-sm font-black text-slate-900">Store location</p>
        <p className="text-xs font-medium text-slate-500">
          Add your store's location for order pick-up.
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="store-zone" className="text-xs font-bold text-slate-500">
          Service zone <span className="text-red-500">*</span>
        </label>
        <select
          id="store-zone"
          className={inputClass}
          value={`${form.zoneSource}:${form.zoneId}`}
          onChange={(e) => {
            const [zoneSource, zoneId] = e.target.value.split(":");
            setForm((prev) => ({ ...prev, zoneSource: zoneSource || "", zoneId: zoneId || "" }));
          }}
          disabled={zonesLoading}
        >
          <option value=":">{zonesLoading ? "Loading zones..." : "Select a service zone"}</option>
          {zones.map((zone) => {
            const value = `${zone?.source || ""}:${zone?._id || zone?.id || ""}`;
            return (
              <option key={value} value={value}>
                {zone.label}
              </option>
            );
          })}
        </select>
        <p className="text-[11px] font-medium text-slate-500">
          Choose the service zone where your store will be available.
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="store-search" className="text-xs font-bold text-slate-500">
            Search location <span className="text-red-500">*</span>
          </label>
          <button
            type="button"
            onClick={handleUseCurrentLocation}
            disabled={isLocating}
            className="flex items-center gap-1 text-xs font-bold text-blue-600 hover:text-blue-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isLocating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <MapPin className="h-3.5 w-3.5" />
            )}
            {isLocating ? "Fetching location..." : "Use current location"}
          </button>
        </div>
        <input
          id="store-search"
          ref={searchInputRef}
          type="text"
          className={inputClass}
          defaultValue={form.address || ""}
          placeholder="Start typing your store address..."
          disabled={isLocating}
          onKeyDown={(e) => {
            // Enter picks a suggestion; it must not submit the whole form.
            if (e.key === "Enter") e.preventDefault();
          }}
        />
        <p className="text-[11px] font-medium text-slate-500">
          Select a suggestion to auto-fill area/city/state/pincode and coordinates.
        </p>
      </div>

      <input
        className={inputClass}
        value={form.addressLine1}
        onChange={(e) => updateField("addressLine1", e.target.value)}
        placeholder="Shop no. / building / street address*"
      />
      <input
        className={inputClass}
        value={form.addressLine2}
        onChange={(e) => updateField("addressLine2", e.target.value)}
        placeholder="Floor / tower (optional)"
      />
      <input
        className={inputClass}
        value={form.landmark}
        onChange={(e) => updateField("landmark", e.target.value)}
        placeholder="Nearby landmark (optional)"
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <input
          className={autoFilledClass}
          value={form.area}
          onChange={(e) => updateField("area", e.target.value)}
          placeholder="Area / Sector / Locality*"
          readOnly={!form.lat || autoFilled.area}
        />
        <input
          className={autoFilledClass}
          value={form.city}
          onChange={(e) => updateField("city", e.target.value.replace(/[^A-Za-z ]/g, ""))}
          placeholder="City*"
          readOnly={!form.lat || autoFilled.city}
        />
        <input
          className={autoFilledClass}
          value={form.state}
          onChange={(e) => updateField("state", e.target.value.replace(/[^A-Za-z ]/g, ""))}
          placeholder="State"
          readOnly={!form.lat || autoFilled.state}
        />
        <input
          className={autoFilledClass}
          inputMode="numeric"
          value={form.pincode}
          onChange={(e) => updateField("pincode", e.target.value.replace(/\D/g, "").slice(0, 6))}
          placeholder="Pincode*"
          readOnly={!form.lat || autoFilled.pincode}
        />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="store-radius" className="text-xs font-bold text-slate-500">
          Delivery coverage (km)
        </label>
        <input
          id="store-radius"
          type="number"
          min="1"
          max="100"
          className={inputClass}
          value={form.radius ?? ""}
          onChange={(e) => updateField("radius", e.target.value)}
        />
      </div>

      {isOutsideZones && (
        <div className="flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 p-4 text-xs font-semibold text-red-700">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <p>
            Outside service area: We don't serve in this location yet. Please select another address
            within our service zones.
          </p>
        </div>
      )}
    </div>
  );
}
