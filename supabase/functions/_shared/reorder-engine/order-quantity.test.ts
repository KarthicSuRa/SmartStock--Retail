import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { packQuantity, wholeUnits } from "./order-quantity.ts";

Deno.test("counted items are suggested in whole pieces", () => {
  assertEquals(wholeUnits(3.26, "EA"), 4);
  assertEquals(wholeUnits(75.98, "pc"), 76);
  assertEquals(wholeUnits(6, "EA"), 6);
  assertEquals(wholeUnits(0, "EA"), 0);
});

Deno.test("measured items keep their decimals", () => {
  assertEquals(wholeUnits(43.7612, "KG"), 43.762);
});

Deno.test("orders follow the supplier's pack and minimum", () => {
  assertEquals(packQuantity(3.26, 6, 6), 6);
  assertEquals(packQuantity(72.66, 6, 6), 78);
  assertEquals(packQuantity(2, 6, 10), 12);
  assertEquals(packQuantity(1.2, 0.5, 0), 1.5);
  assertEquals(packQuantity(4.3, 0, 0), 5);
  assertEquals(packQuantity(0, 6, 24), 0);
});
