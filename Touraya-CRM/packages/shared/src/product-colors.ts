/**
 * A color per product, shown as a dot next to the offer everywhere (orders,
 * shipping, returns) to tell "Pants" from "Pants 02" at a glance.
 * New products take the first color not used yet.
 */
export const PRODUCT_COLORS = ['#2563eb', '#db2777', '#16a34a', '#ea580c', '#7c3aed', '#0891b2', '#ca8a04', '#dc2626', '#4f46e5', '#0d9488', '#9333ea', '#65a30d'] as const;

export function nextProductColor(used: string[]): string {
  const taken = new Set(used.map((c) => c.toLowerCase()));
  return PRODUCT_COLORS.find((c) => !taken.has(c)) ?? PRODUCT_COLORS[used.length % PRODUCT_COLORS.length]!;
}
