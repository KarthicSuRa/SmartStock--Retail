import { assertEquals } from "jsr:@std/assert@^1"
import { indexMaterials, planOpeningStock } from "./plan.ts"

const mats = [
  { id: "m1", sku: "SKU1", erp_material_number: "100", base_uom: "EA" },
  { id: "m2", sku: "SKU2", erp_material_number: "200", base_uom: null },
  { id: "m3", sku: "SKU3", erp_material_number: null, base_uom: "KG" },
]
const lookup = indexMaterials(mats)

const row = (sku: string, qty: number, loc = "0001", stock_type?: string) => ({
  sku, store_id: "s", erp_plant: "1001", erp_storage_location: loc, quantity_unrestricted: qty,
  quantity_in_quality_inspection: 0, quantity_blocked: 0, atp_quantity: qty, last_updated: "", stock_type,
})

Deno.test("padded and unpadded SAP numbers match; storage locations are summed", () => {
  const plan = planOpeningStock(
    [row("000000000000000100", 10), row("100", 5, "0002"), row("SKU3", 2.5)],
    lookup, new Set(),
  )
  assertEquals(plan.open, [
    { material_id: "m1", sap_materials: ["000000000000000100", "100"], quantity: 15, uom: "EA" },
    { material_id: "m3", sap_materials: ["SKU3"], quantity: 2.5, uom: "KG" },
  ])
})

Deno.test("tracked items are never planned, whatever SAP holds", () => {
  const plan = planOpeningStock([row("100", 10), row("200", 4)], lookup, new Set(["m1"]))
  assertEquals(plan.already_tracked, 1)
  assertEquals(plan.open.map((l) => l.material_id), ["m2"])
  assertEquals(plan.open[0].uom, "PC")
})

Deno.test("only unrestricted stock counts; zero and negative are reported, not loaded", () => {
  const plan = planOpeningStock(
    [row("100", 9, "0001", "07"), row("200", 0), row("SKU3", -3)],
    lookup, new Set(),
  )
  assertEquals(plan.open, [])
  assertEquals(plan.zero_in_sap, 3)
})

Deno.test("unknown SAP materials are listed once, with their quantity", () => {
  const plan = planOpeningStock([row("0000999", 4), row("999", 6, "0002"), row("100", 1)], lookup, new Set())
  assertEquals(plan.unmapped, [{ sap_material: "0000999", sap_qty: 10 }])
  assertEquals(plan.open.length, 1)
})
