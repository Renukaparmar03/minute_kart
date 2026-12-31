import React from 'react';

/** Same order ID the restaurant sees, so the rider can match the parcel at pickup. */
export const OrderIdBadge = ({ order, className = '' }) => {
  const orderId = String(order?.orderId || order?.order_id || '').trim();
  // A raw database id means nothing to the restaurant, so it is not worth showing.
  if (!orderId || /^[0-9a-f]{24}$/i.test(orderId)) return null;

  return (
    <div className={`w-full flex items-center justify-between gap-3 rounded-xl border-2 border-dashed border-[#86bf24] bg-[#f3f9e8] px-3 py-2 ${className}`}>
      <span className="text-[10px] font-bold uppercase tracking-wider text-gray-600 shrink-0">Order ID</span>
      <span className="text-base font-extrabold tracking-wide text-gray-950 break-all text-right select-text">#{orderId}</span>
    </div>
  );
};
