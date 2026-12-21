import { describe, it, expect } from "vitest";
import { buildItemDescription, getTotalQuantity } from "@/lib/pathao/item-description";

describe("Pathao item description", () => {
  const items = [
    { title: "Winter Coat", variant_title: "L", quantity: 2, price: 3500 },
    { title: "Polo", variant_title: "Default Title", quantity: 1, price: 900 },
  ];

  it("includes name, quantity and price", () => {
    expect(buildItemDescription(items)).toBe("Winter Coat (L) - Qty: 2 @ 3500 Tk; Polo - Qty: 1 @ 900 Tk");
    expect(getTotalQuantity(items)).toBe(3);
  });

  it("shortens long names but keeps quantity and price", () => {
    const long = Array.from({ length: 4 }, () => ({ title: "X".repeat(120), quantity: 3, price: 1000 }));
    const text = buildItemDescription(long);
    expect(text.length).toBeLessThanOrEqual(250);
    expect(text.match(/Qty: 3 @ 1000 Tk/g)).toHaveLength(4);
  });
});
