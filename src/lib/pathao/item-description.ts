/** Builds Pathao's item_description with name, variant, quantity and unit price per line. */
const MAX_LENGTH = 250;

const qtyOf = (item: any): number => Number(item?.current_quantity ?? item?.quantity ?? 1) || 0;
const activeItems = (lineItems: any): any[] =>
  (Array.isArray(lineItems) ? lineItems : []).filter((i) => qtyOf(i) > 0);

export function getTotalQuantity(lineItems: any): number {
  return activeItems(lineItems).reduce((sum, i) => sum + qtyOf(i), 0) || 1;
}

export function buildItemDescription(lineItems: any): string {
  const items = activeItems(lineItems);
  const parts = items.map((i) => {
    const variant = i.variant_title && i.variant_title !== "Default Title" ? ` (${i.variant_title})` : "";
    const price = Number(i.price);
    const priceText = i.price != null && Number.isFinite(price) ? ` @ ${price} Tk` : "";
    return { name: `${i.title || "Item"}${variant}`, tail: ` - Qty: ${qtyOf(i)}${priceText}` };
  });
  const join = (nameLimit: number) =>
    parts.map((p) => `${p.name.slice(0, nameLimit).trim()}${p.tail}`).join("; ");

  // Too long: shorten product names first, so quantity and price survive.
  let nameLimit = 200;
  while (join(nameLimit).length > MAX_LENGTH && nameLimit > 12) nameLimit -= 4;
  return join(nameLimit).slice(0, MAX_LENGTH);
}
