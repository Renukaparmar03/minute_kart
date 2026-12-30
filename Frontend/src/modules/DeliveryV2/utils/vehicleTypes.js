export const VEHICLE_TYPES = [
  { value: "bicycle/ev", label: "Bicycle / Electric Vehicle (EV)" },
  { value: "scooter", label: "Scooter" },
  { value: "bike", label: "Bike" },
];

/** Bicycles and EVs need no vehicle name, vehicle number or driving license. */
export const isUnregisteredVehicle = (type) =>
  /bicycle|electric|\bev\b/i.test(String(type || ""));

/** Maps older saved values ("Bicycle", "Motorcycle"...) to a current option; unknown ones (e.g. "car") are kept. */
export const normalizeVehicleType = (type) => {
  const value = String(type || "").trim().toLowerCase();
  if (!value) return "bike";
  if (isUnregisteredVehicle(value)) return "bicycle/ev";
  if (value === "motorcycle") return "bike";
  return value;
};

export const getVehicleTypeLabel = (type) => {
  const value = normalizeVehicleType(type);
  return VEHICLE_TYPES.find((option) => option.value === value)?.label || type;
};
