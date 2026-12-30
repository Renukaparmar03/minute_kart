import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { 
  GoogleMap, 
  useJsApiLoader, 
  Marker, 
  OverlayView, 
  DirectionsService, 
  DirectionsRenderer,
  Polyline
} from '@react-google-maps/api';
import io from 'socket.io-client';
import { API_BASE_URL } from '@food/api/config';
import bikeLogo from '@food/assets/bikelogo.png';
import deliveryIcon from '@/assets/deliveryIcon.png';
import { subscribeOrderTracking } from '@food/realtimeTracking';
import {
  buildVisibleRouteFromRiderPosition,
  getRouteHeading,
  interpolateBearing,
  simplifyLivePolyline,
  trimPolylineFromDistanceAlongRoute,
} from '@food/utils/liveTrackingPolyline';
import { motion, AnimatePresence } from 'framer-motion';
import { Play, Navigation, Info, Circle, Utensils, Home, Store } from 'lucide-react';
import { useLocation } from 'react-router-dom';

const LIBRARIES = ['geometry', 'places'];

const RIDER_BIKE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 60 60">
  <circle cx="30" cy="30" r="28" fill="white" stroke="#ff8100" stroke-width="4" />
  <g transform="translate(15, 15) scale(1.2)">
    <path d="M19 7c0-1.1-.9-2-2-2h-3v2h3v2.65l-2.13 1.52c-.31.22-.5.57-.5.95V13h-4.4a2 2 0 00-1.92 1.45L6 20H2v2h4.5c1.07 0 1.97-.85 1.97-1.97V20l.4-1.2h3.13l.4 1.2c.4 1.2 1.5 2 2.77 2h.3c1.07 0 1.97-.85 1.97-1.97V20l-.4-1.2H14.1l-.33-1H18v-2h-2.17l-.67-2H18c1.1 0 2-.9 2-2V7h-1zM7 18h-.5C5.67 18 5 17.33 5 16.5S5.67 15 6.5 15H7v3zm8.5 0h-.5V15h.5c.83 0 1.5.67 1.5 1.5s-.67 1.5-1.5 1.5z" fill="#ff8100" />
  </g>
</svg>`;

const RESTAURANT_PIN_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="#FF6B35">
  <path d="M12 2C8.13 2 5 5.13 5 9c0 4.17 4.42 9.92 6.24 12.11.4.48 1.08.48 1.52 0C14.58 18.92 19 13.17 19 9c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5S10.62 6.5 12 6.5 14.5 7.62 14.5 9 13.38 11.5 12 11.5z"/>
  <circle cx="12" cy="9" r="3" fill="#FFFFFF"/>
</svg>`;

const CUSTOMER_PIN_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="#10B981">
  <path d="M12 2C8.13 2 5 5.13 5 9c0 4.17 4.42 9.92 6.24 12.11.4.48 1.08.48 1.52 0C14.58 18.92 19 13.17 19 9c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5S10.62 6.5 12 6.5 14.5 7.62 14.5 9 13.38 11.5 12 11.5z"/>
  <circle cx="12" cy="9" r="3" fill="#FFFFFF"/>
</svg>`;

function generateCurvedAirPath(p1, p2, numPoints = 50) {
  if (!p1 || !p2 || !Number.isFinite(p1.lat) || !Number.isFinite(p1.lng) || !Number.isFinite(p2.lat) || !Number.isFinite(p2.lng)) {
    return [];
  }
  const dLat = p2.lat - p1.lat;
  const dLng = p2.lng - p1.lng;
  
  const curvature = 0.25;
  const midLat = (p1.lat + p2.lat) / 2;
  const midLng = (p1.lng + p2.lng) / 2;

  const ctrlLat = midLat - dLng * curvature;
  const ctrlLng = midLng + dLat * curvature;

  const points = [];
  for (let i = 0; i <= numPoints; i++) {
    const t = i / numPoints;
    const invT = 1 - t;
    const lat = invT * invT * p1.lat + 2 * invT * t * ctrlLat + t * t * p2.lat;
    const lng = invT * invT * p1.lng + 2 * invT * t * ctrlLng + t * t * p2.lng;
    points.push({ lat, lng });
  }
  return points;
}

const debugLog = (...args) => console.log('[DeliveryTrackingMap]', ...args);

const getStoreImage = (order) =>
  order?.restaurantImage ||
  order?.restaurantLogo ||
  order?.restaurantId?.profileImage ||
  order?.restaurantId?.logo ||
  '';

// Restaurant (food) / seller (quick) profile pic, falling back to the given icon/svg when missing or broken
const StoreAvatar = ({ src, fallback }) => {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);

  if (!src || failed) return fallback;
  return (
    <img
      src={src}
      alt="Store"
      className="w-full h-full object-cover rounded-full bg-gray-50"
      onError={() => setFailed(true)}
    />
  );
};

// Kept outside the component so the map is not reconfigured on every render.
const MAP_OPTIONS = {
  disableDefaultUI: false,
  zoomControl: true,
  mapTypeControl: false,
  scaleControl: true,
  streetViewControl: false,
  rotateControl: false,
  fullscreenControl: false,
  gestureHandling: 'greedy',
  styles: [
    { featureType: 'poi', stylers: [{ visibility: 'off' }] },
    { featureType: 'transit', stylers: [{ visibility: 'off' }] }
  ]
};

const DeliveryTrackingMap = ({
  orderId,
  orderTrackingIds = [],
  restaurantCoords,
  customerCoords,
  order = null,
  onEtaUpdate = null
}) => {
  const isQuickOrder = useLocation().pathname.startsWith('/quick');
  const [map, setMap] = useState(null);
  const [riderLocation, setRiderLocation] = useState(null);
  const [directions, setDirections] = useState(null);
  const [baselineDirections, setBaselineDirections] = useState(null);
  const [lastDirectionsAt, setLastDirectionsAt] = useState(0);
  const [currentEta, setCurrentEta] = useState(null);
  const [cloudPolyline, setCloudPolyline] = useState(null);
  const [smoothLocation, setSmoothLocation] = useState(null);
  const socketRef = useRef(null);
  const interpStateRef = useRef({ lastPos: null, nextPos: null, startTime: 0 });
  const riderLocationRef = useRef(null);
  const latestDisplayLocationRef = useRef(null);
  const routeProgressDistanceRef = useRef(0);
  const routeProgressSignatureRef = useRef('');

  const { isLoaded } = useJsApiLoader({
    googleMapsApiKey: import.meta.env.VITE_GOOGLE_MAPS_API_KEY,
    libraries: LIBRARIES,
  });

  const trackingIds = useMemo(() => {
    const ids = [orderId, ...(Array.isArray(orderTrackingIds) ? orderTrackingIds : [])]
      .map(id => String(id || '').trim())
      .filter(Boolean);
    return [...new Set(ids)];
  }, [orderId, orderTrackingIds]);

  const backendUrl = useMemo(() => {
    return (
      (import.meta.env?.VITE_SOCKET_URL || '').replace(/\/$/, '') ||
      (API_BASE_URL || '').replace(/\/api\/v1\/?$/i, '').replace(/\/api\/?$/i, '')
    );
  }, []);

  const beginRiderTransition = useCallback((nextPos) => {
    if (!nextPos || !Number.isFinite(nextPos.lat) || !Number.isFinite(nextPos.lng)) return;
    const previousPos = latestDisplayLocationRef.current || riderLocationRef.current || nextPos;
    interpStateRef.current = {
      lastPos: previousPos,
      nextPos,
      startTime: Date.now(),
    };
    latestDisplayLocationRef.current = previousPos;
    riderLocationRef.current = nextPos;
    setRiderLocation(nextPos);
  }, []);

  // 1. Initial State from Order Payload
  useEffect(() => {
    const loc = order?.deliveryState?.currentLocation;
    if (loc && !riderLocation) {
      const lat = typeof loc.lat === 'number' ? loc.lat : (Array.isArray(loc.coordinates) ? Number(loc.coordinates[1]) : null);
      const lng = typeof loc.lng === 'number' ? loc.lng : (Array.isArray(loc.coordinates) ? Number(loc.coordinates[0]) : null);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        const initialLocation = { lat, lng, heading: loc.bearing || loc.heading || 0 };
        riderLocationRef.current = initialLocation;
        latestDisplayLocationRef.current = initialLocation;
        setRiderLocation(initialLocation);
      }
    }
  }, [order, riderLocation]);

  // 2. Core Data Sync (Socket + Firebase)
  useEffect(() => {
    if (!trackingIds.length) return;

    // A. FIREBASE FALLBACK
    const unsubs = trackingIds.map(id => subscribeOrderTracking(id, (data) => {
      const lat = Number(data?.lat ?? data?.boy_lat);
      const lng = Number(data?.lng ?? data?.boy_lng);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        beginRiderTransition({
          lat,
          lng,
          heading: Number(data?.heading ?? data?.bearing ?? latestDisplayLocationRef.current?.heading ?? 0)
        });
      }

      // Sync Cloud Polyline and ETA to eliminate Directions API usage on user side
      if (data?.polyline) {
        debugLog('?? Received Cloud Polyline for live path');
        setCloudPolyline(data.polyline);
      }
      if (data?.eta) {
        debugLog('?? Received real-time ETA:', data.eta);
        setCurrentEta(data.eta);
        if (onEtaUpdate) onEtaUpdate(data.eta);
      }
    }));

    // B. SOCKET.IO REALTIME
    const token = localStorage.getItem('user_accessToken') || localStorage.getItem('accessToken') || '';
    socketRef.current = io(backendUrl, {
      transports: ['websocket'],
      auth: { token }
    });

    socketRef.current.on('connect', () => {
      trackingIds.forEach(id => socketRef.current.emit('join-tracking', id));
    });

    socketRef.current.on('location-update', (data) => {
      // Ensure data belongs to one of our tracked orders
      const matchedId = trackingIds.find(id => String(id) === String(data.orderId));
      if (data && matchedId && typeof data.lat === 'number') {
        const nextPos = {
          lat: data.lat,
          lng: data.lng,
          heading: data.heading || data.bearing || 0
        };

        beginRiderTransition(nextPos);

        if (data.polyline) {
          setCloudPolyline(data.polyline);
        }

        if (data.eta) {
          setCurrentEta(data.eta);
          if (onEtaUpdate) onEtaUpdate(data.eta);
        }
      }
    });

    return () => {
      unsubs.forEach(u => u?.());
      socketRef.current?.disconnect();
    };
  }, [trackingIds, backendUrl, beginRiderTransition, onEtaUpdate]);

  // 3. Smooth Animation Loop (60 FPS Glide)
  useEffect(() => {
    let frame;
    const update = () => {
      const { lastPos, nextPos, startTime } = interpStateRef.current;
      if (lastPos && nextPos) {
        const duration = 5000; // Expected update interval (match rider app throttle)
        const elapsed = Date.now() - startTime;
        const progress = Math.min(elapsed / duration, 1);
        
        // Linear Interpolation (LERP)
        const lat = lastPos.lat + (nextPos.lat - lastPos.lat) * progress;
        const lng = lastPos.lng + (nextPos.lng - lastPos.lng) * progress;
        
        // Heading interpolation (shortest path)
        let lastHead = lastPos.heading || 0;
        let nextHead = nextPos.heading || 0;
        if (Math.abs(nextHead - lastHead) > 180) {
          if (nextHead > lastHead) lastHead += 360;
          else nextHead += 360;
        }
        const heading = interpolateBearing(lastHead, nextHead, progress);
        const nextSmoothLocation = { lat, lng, heading };
        latestDisplayLocationRef.current = nextSmoothLocation;
        setSmoothLocation(nextSmoothLocation);
        // Rider has arrived at the latest point: stop re-rendering until the next update.
        if (progress >= 1) interpStateRef.current = {};
      }
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, []);

  // Use smooth location for sync if available
  const displayRiderLocation = smoothLocation || riderLocation;

  const tripStatus = String(order?.status || order?.orderStatus || 'pending').toLowerCase();

  // Strict check: Rider/Delivery boy has accepted the order
  const isAccepted = Boolean(
    order?.deliveryPartnerId ||
    order?.deliveryState?.driverId ||
    order?.deliveryState?.deliveryPartnerId ||
    ['accepted', 'assigned', 'arrived', 'picked_up', 'out_for_delivery', 'in_transit', 'arrived_at_pickup'].includes(
      String(order?.deliveryState?.status || order?.deliveryStatus || '').toLowerCase()
    ) ||
    ['picked_up', 'out_for_delivery'].includes(tripStatus)
  );

  const isOrderPickedUp = ['picked_up', 'out_for_delivery', 'delivered'].includes(tripStatus);

  const airCurvedPath = useMemo(() => {
    if (isAccepted || !customerCoords || !restaurantCoords) return [];
    return generateCurvedAirPath(customerCoords, restaurantCoords);
  }, [isAccepted, customerCoords, restaurantCoords]);

  // 2. Pro Camera: Intelligent Frame Management (Throttled)
  const lastCameraUpdateRef = useRef({ time: 0, status: null });
  
  useEffect(() => {
    if (!map || !restaurantCoords || !customerCoords || !isLoaded) return;

    if (!isAccepted) {
      const bounds = new window.google.maps.LatLngBounds();
      bounds.extend(restaurantCoords);
      bounds.extend(customerCoords);
      map.fitBounds(bounds, { 
        top: 80, 
        bottom: 120, 
        left: 60, 
        right: 60 
      });
      return;
    }
    
    const now = Date.now();
    const statusChanged = lastCameraUpdateRef.current.status !== isOrderPickedUp;
    const timeSinceLastUpdate = now - lastCameraUpdateRef.current.time;

    // Only fitBounds if status changed OR every 15 seconds to avoid flickering
    if (!statusChanged && timeSinceLastUpdate < 15000) return;

    lastCameraUpdateRef.current = { time: now, status: isOrderPickedUp };

    const bounds = new window.google.maps.LatLngBounds();
    
    if (isOrderPickedUp) {
      if (riderLocation) bounds.extend(riderLocation);
      bounds.extend(customerCoords);
    } else {
      if (riderLocation) bounds.extend(riderLocation);
      bounds.extend(restaurantCoords);
    }

    map.fitBounds(bounds, { 
      top: 100, 
      bottom: 120, 
      left: 60, 
      right: 60 
    });
    
    debugLog(`[Camera] Focusing on ${isOrderPickedUp ? 'Delivery' : 'Pickup'} leg`);
    // Depend on the numbers, not the objects: each order refresh creates new objects.
  }, [map, riderLocation, restaurantCoords?.lat, restaurantCoords?.lng, customerCoords?.lat, customerCoords?.lng, isOrderPickedUp, isAccepted, isLoaded]);

  // 3. Directions Management
  const directionsCallback = useCallback((result, status) => {
    if (status === 'OK' && result) {
      setDirections(result);
      setLastDirectionsAt(Date.now());
      
      // Extract ETA from directions
      const durationText = result?.routes?.[0]?.legs?.[0]?.duration?.text;
      if (durationText) {
        setCurrentEta(durationText);
        if (onEtaUpdate) {
          onEtaUpdate(durationText);
        }
      }
    }
  }, [onEtaUpdate]);

  const shouldUpdateRoute = useMemo(() => {
    if (!directions) return true;
    return Date.now() - lastDirectionsAt > 15000;
  }, [directions, lastDirectionsAt]);

  const directionsServiceOptions = useMemo(() => {
    if (!isAccepted || !riderLocation) return null;
    const dest = isOrderPickedUp ? customerCoords : restaurantCoords;
    if (!dest) return null;
    return {
      origin: riderLocation,
      destination: dest,
      travelMode: 'DRIVING'
    };
  }, [isAccepted, riderLocation?.lat, riderLocation?.lng, isOrderPickedUp, restaurantCoords?.lat, restaurantCoords?.lng, customerCoords?.lat, customerCoords?.lng]);

  const center = useMemo(() => {
    if (!isAccepted && customerCoords && restaurantCoords) {
      return {
        lat: (customerCoords.lat + restaurantCoords.lat) / 2,
        lng: (customerCoords.lng + restaurantCoords.lng) / 2
      };
    }
    if (isOrderPickedUp) return customerCoords || { lat: 0, lng: 0 };
    return restaurantCoords || { lat: 0, lng: 0 };
  }, [isAccepted, isOrderPickedUp, restaurantCoords, customerCoords]);

  // Set the center only once; afterwards the camera effect owns the view.
  const [initialCenter] = useState(() => center);

  const zoom = useMemo(() => (isAccepted ? 15 : 12), [isAccepted]);

  const visibleCloudPolylinePath = useMemo(() => {
    if (!isAccepted || !cloudPolyline || !window.google?.maps?.geometry?.encoding) return null;

    try {
      const encodedPolyline = typeof cloudPolyline === 'string'
        ? cloudPolyline
        : (cloudPolyline.points || '');

      if (!encodedPolyline) return null;

      const decoded = window.google.maps.geometry.encoding.decodePath(encodedPolyline);
      const decodedPoints = decoded.map((point) => ({
        lat: typeof point.lat === 'function' ? point.lat() : point.lat,
        lng: typeof point.lng === 'function' ? point.lng() : point.lng,
      }));

      const routeSignature = [
        trackingIds[0] || '',
        isOrderPickedUp ? 'drop' : 'pickup',
        decodedPoints.length,
        decodedPoints[0]?.lat,
        decodedPoints[0]?.lng,
        decodedPoints[decodedPoints.length - 1]?.lat,
        decodedPoints[decodedPoints.length - 1]?.lng,
      ].join(':');

      if (routeProgressSignatureRef.current !== routeSignature) {
        routeProgressSignatureRef.current = routeSignature;
        routeProgressDistanceRef.current = 0;
      }

      let visiblePolyline = decodedPoints;
      if (displayRiderLocation) {
        const visibleRoute = buildVisibleRouteFromRiderPosition(decodedPoints, displayRiderLocation, {
          offRouteThresholdMeters: 35,
        });
        const forwardOnlyDistance = Math.max(
          routeProgressDistanceRef.current || 0,
          Number(visibleRoute?.distanceAlongRoute || 0),
        );
        routeProgressDistanceRef.current = forwardOnlyDistance;
        const clampedRoute = trimPolylineFromDistanceAlongRoute(decodedPoints, forwardOnlyDistance);
        visiblePolyline = visibleRoute?.isOffRoute
          ? [displayRiderLocation, ...clampedRoute.trimmedPolyline]
          : clampedRoute.trimmedPolyline;
      }

      const reducedPolyline = simplifyLivePolyline(visiblePolyline, {
        toleranceMeters: visiblePolyline?.length > 80 ? 6 : 4,
        highestQuality: false,
      });

      debugLog(
        `Visible Cloud Polyline prepared (${reducedPolyline?.length || 0}/${decodedPoints.length} points)`,
      );

      return reducedPolyline;
    } catch (err) {
      console.error('[DeliveryTrackingMap] Error decoding/trimming cloud polyline:', err);
      return null;
    }
  }, [isAccepted, cloudPolyline, displayRiderLocation, isOrderPickedUp, trackingIds]);

  const fallbackDirectionsPath = useMemo(() => {
    const overviewPath = directions?.routes?.[0]?.overview_path;
    if (!Array.isArray(overviewPath)) return [];
    return overviewPath.map((point) => ({
      lat: typeof point.lat === 'function' ? point.lat() : point.lat,
      lng: typeof point.lng === 'function' ? point.lng() : point.lng,
    }));
  }, [directions]);

  const activeHeadingPath = visibleCloudPolylinePath?.length > 1
    ? visibleCloudPolylinePath
    : fallbackDirectionsPath;

  const markerRiderLocation = isAccepted && displayRiderLocation
    ? {
        ...displayRiderLocation,
        heading: getRouteHeading(activeHeadingPath, displayRiderLocation, displayRiderLocation.heading),
      }
    : null;

  const baselineDirectionsServiceOptions = useMemo(() => {
    if (!isAccepted || !restaurantCoords || !customerCoords) return null;
    return {
      origin: restaurantCoords,
      destination: customerCoords,
      travelMode: 'DRIVING'
    };
  }, [isAccepted, restaurantCoords?.lat, restaurantCoords?.lng, customerCoords?.lat, customerCoords?.lng]);

  if (!isLoaded) return <div className="w-full h-full bg-gray-100 animate-pulse" />;

  return (
    <div className="relative w-full h-full overflow-hidden rounded-2xl shadow-inner border border-gray-100">
      <GoogleMap
        mapContainerStyle={{ width: '100%', height: '100%' }}
        center={initialCenter}
        zoom={zoom}
        onLoad={setMap}
        options={MAP_OPTIONS}
      >
        {/* BEFORE ORDER ACCEPTANCE: AIR CURVED DASHED LINE */}
        {!isAccepted && airCurvedPath.length > 0 && (
          <Polyline
            path={airCurvedPath}
            options={{
              strokeColor: '#000000',
              strokeOpacity: 0,
              strokeWeight: 4,
              zIndex: 15,
              icons: [{
                icon: {
                  path: 'M 0,-1 0,1',
                  strokeOpacity: 1,
                  scale: 3,
                  strokeWeight: 4,
                  strokeColor: '#000000'
                },
                offset: '0',
                repeat: '15px'
              }]
            }}
          />
        )}

        {/* 1. PERSISTENT BASELINE (Full journey: Restaurant -> Customer) */}
        {isAccepted && !baselineDirections && baselineDirectionsServiceOptions && (
           <DirectionsService
             options={baselineDirectionsServiceOptions}
             callback={(r, s) => { 
                debugLog('?? Baseline Directions Status:', s);

                if (s === 'OK' && r) {
                    const points = r.routes[0]?.overview_path?.length || 0;
                    debugLog(`? Baseline directions SET with ${points} points`);
                    setBaselineDirections(r); 
                } else if (s !== 'OK') {
                  console.error('[DeliveryTrackingMap] DirectionsService failed:', s);
                }
             }}
           />
        )}

        {/* 1. PERSISTENT BASELINE (Full journey: Restaurant -> Customer) */}
        {isAccepted && baselineDirections && (
          <Polyline
            path={baselineDirections.routes[0].overview_path}
            options={{
              strokeColor: '#94a3b8', 
              strokeOpacity: 0, // Dotted
              strokeWeight: 4,
              zIndex: 5,
              icons: [{
                icon: { 
                  path: 'M 0,-1 0,1', 
                  strokeOpacity: 0.5, 
                  scale: 3, 
                  strokeWeight: 4,
                  strokeColor: '#64748b'
                },
                offset: '0',
                repeat: '15px'
              }]
            }}
          />
        )}

        {/* 2. LIVE RIDER LEG (From Rider's App: Current Rider Pos -> Target) */}
        {isAccepted && visibleCloudPolylinePath?.length > 0 && (
          <Polyline
            path={visibleCloudPolylinePath}
            options={{
              strokeColor: isOrderPickedUp ? '#3b82f6' : '#22c55e',
              strokeWeight: 6,
              strokeOpacity: 1,
              zIndex: 10
            }}
          />
        )}

        {/* 2. LIVE RIDER LEG (Rider -> Target) */}
        {isAccepted && !visibleCloudPolylinePath?.length && directionsServiceOptions && (
          <DirectionsService
            options={directionsServiceOptions}
            callback={shouldUpdateRoute ? directionsCallback : undefined}
          />
        )}

        {isAccepted && directions && !visibleCloudPolylinePath?.length && (
          <DirectionsRenderer
            directions={directions}
            options={{
              suppressMarkers: true,
              preserveViewport: true,
              polylineOptions: {
                strokeColor: isOrderPickedUp ? '#3b82f6' : '#22c55e',
                strokeWeight: 6,
                strokeOpacity: 0.8,
                zIndex: 10
              }
            }}
          />
        )}

        {/* RESTAURANT PIN */}
        <OverlayView
          position={restaurantCoords}
          mapPaneName={OverlayView.MARKER_LAYER}
        >
          {!isAccepted ? (
            <div className="relative -translate-x-1/2 -translate-y-1/2 group z-20">
              <div className="w-10 h-10 rounded-full bg-black flex items-center justify-center shadow-2xl border-2 border-white overflow-hidden">
                {isQuickOrder ? (
                  <Store className="w-5 h-5 text-white" />
                ) : (
                  <StoreAvatar
                    src={getStoreImage(order)}
                    fallback={<Utensils className="w-5 h-5 text-white" />}
                  />
                )}
              </div>
            </div>
          ) : (
            <div className="relative -translate-x-1/2 -translate-y-full mb-1 group">
               {/* Pulsing ring if this is the active destination */}
               {!isOrderPickedUp && (
                 <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2">
                   <motion.div 
                     animate={{ scale: [1, 2], opacity: [0.5, 0] }}
                     transition={{ duration: 2, repeat: Infinity }}
                     className="w-16 h-16 rounded-full border-4 border-orange-500/50"
                   />
                 </div>
               )}
               <div className="relative w-11 h-11 rounded-full p-1 bg-white shadow-xl border-2 border-orange-500 overflow-hidden group-hover:scale-110 transition-transform">
                  <StoreAvatar
                    src={getStoreImage(order)}
                    fallback={
                      <img
                        src={`data:image/svg+xml;charset=UTF-8,${encodeURIComponent(RESTAURANT_PIN_SVG)}`}
                        alt="Restaurant"
                        className="w-full h-full object-contain rounded-full bg-gray-50"
                      />
                    }
                  />
               </div>
               {/* Pin Tip */}
               <div className="absolute top-[100%] left-1/2 -translate-x-1/2 w-3 h-3 bg-orange-500 clip-triangle rotate-180 -mt-1 shadow-sm" style={{ clipPath: 'polygon(50% 100%, 0 0, 100% 0)' }} />
            </div>
          )}
        </OverlayView>

        {/* CUSTOMER PIN */}
        <OverlayView
          position={customerCoords}
          mapPaneName={OverlayView.MARKER_LAYER}
        >
          {!isAccepted ? (
            <div className="relative -translate-x-1/2 -translate-y-1/2 group z-20">
              <div className="w-10 h-10 rounded-full bg-black flex items-center justify-center shadow-2xl border-2 border-white">
                <Home className="w-5 h-5 text-white" />
              </div>
            </div>
          ) : (
            <div className="relative -translate-x-1/2 -translate-y-full mb-1 group">
               {/* Pulsing ring if this is the active destination */}
               {isOrderPickedUp && (
                 <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2">
                   <motion.div 
                     animate={{ scale: [1, 2], opacity: [0.5, 0] }}
                     transition={{ duration: 2, repeat: Infinity }}
                     className="w-16 h-16 rounded-full border-4 border-green-500/50"
                   />
                 </div>
               )}
               <div className="relative w-11 h-11 rounded-full p-1 bg-white shadow-xl border-2 border-green-500 overflow-hidden group-hover:scale-110 transition-transform">
                  <img 
                    src={order?.customerImage || order?.userId?.profileImage || order?.userId?.avatar || `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(CUSTOMER_PIN_SVG)}`}
                    alt="Me"
                    className="w-full h-full object-contain rounded-full bg-gray-50"
                    onError={(e) => { e.target.src = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(CUSTOMER_PIN_SVG)}`; }}
                  />
               </div>
               {/* Pin Tip */}
               <div className="absolute top-[100%] left-1/2 -translate-x-1/2 w-3 h-3 bg-green-500 clip-triangle rotate-180 -mt-1 shadow-sm" style={{ clipPath: 'polygon(50% 100%, 0 0, 100% 0)' }} />
            </div>
          )}
        </OverlayView>

        {/* PRO RIDER (OVERLAY VIEW FOR SMOOTH ROTATION / GLIDE) */}
        {markerRiderLocation && (
          <OverlayView
            position={markerRiderLocation}
            mapPaneName={OverlayView.MARKER_LAYER}
          >
            <div 
              style={{
                transform: `translate(-50%, -50%) rotate(${markerRiderLocation.heading || 0}deg)`,
                transition: 'transform 0.18s linear',
              }}
              className="relative w-16 h-16"
            >
              <img 
                src={deliveryIcon || "/MapRider.png"} 
                alt="Rider" 
                className="w-full h-full object-contain drop-shadow-2xl"
                onError={(e) => {
                  e.target.src = deliveryIcon || bikeLogo;
                }}
              />
            </div>
          </OverlayView>
        )}
      </GoogleMap>

      {/* 4. LIVE ARRIVAL BADGE (Pro Orange) */}
      <AnimatePresence>
        {riderLocation && currentEta && (
          <motion.div 
            initial={{ x: -20, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            className="absolute top-4 left-4 z-[150] pointer-events-none"
          >
            <div className="bg-orange-500/95 backdrop-blur-xl rounded-2xl p-3 shadow-[0_10px_30px_rgba(249,115,22,0.4)] border border-orange-400/50 flex flex-col min-w-[90px] group overflow-hidden relative">
              <div className="absolute inset-0 bg-gradient-to-br from-white/20 to-transparent pointer-events-none" />
              <div className="flex flex-col z-10">
                <span className="text-[9px] text-white/80 font-black uppercase tracking-[0.2em] mb-0.5">Arrival</span>
                <div className="flex items-center gap-2">
                  <span className="text-xl font-black text-white leading-none tracking-tighter">
                    {currentEta}
                  </span>
                  <div className="flex items-center gap-1.5 opacity-80">
                     <div className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                     <Navigation className="w-3 h-3 text-white rotate-45" />
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default DeliveryTrackingMap;
