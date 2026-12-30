// Shared rules for which quick-commerce products can be sold and at which variant.
export const approvedProductFilter = {
  $or: [
    { isActive: true },
    { isActive: { $exists: false } },
    { status: 'active' },
  ],
  $and: [
    {
      $or: [
        { approvalStatus: { $exists: false } },
        { approvalStatus: 'approved' },
      ],
    },
  ],
};

// Cart line ids carry variant._id, id, sku or name (see VariantSelectorSheet), so match on any of them.
// Falls back to the variant name/weight the client sent (cart names look like "Product (50ml)").
export const findVariant = (product, variantKey, hints = {}) => {
  if (!Array.isArray(product?.variants) || product.variants.length === 0) return null;
  if (variantKey) {
    const key = String(variantKey);
    const byKey = product.variants.find(
      (v) => String(v.sku || '') === key || String(v._id || '') === key || String(v.id || '') === key || String(v.name || '') === key
    );
    if (byKey) return byKey;
  }
  const label = String(hints.weight || '').trim().toLowerCase();
  const name = String(hints.name || '').trim().toLowerCase();
  return (
    product.variants.find((v) => {
      const vName = String(v.name || '').trim().toLowerCase();
      return vName && ((label && label === vName) || (name && name.endsWith(`(${vName})`)));
    }) || null
  );
};
