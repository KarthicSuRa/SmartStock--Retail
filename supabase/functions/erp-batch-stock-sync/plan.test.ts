import { assertEquals } from "jsr:@std/assert@^1"
import { planBatchSync } from "./plan.ts"

const row = (sku: string, batch: string, type: string, qty: number, loc = "0001") => ({
  sku, erp_plant: "1001", erp_storage_location: loc, batch_number: batch, stock_type: type, quantity: qty, uom: "EA",
})

Deno.test("unrestricted quantity is summed over storage locations and joined with expiry", () => {
  const plan = planBatchSync(
    [row("M1", "B1", "01", 40), row("M1", "B1", "01", 8, "0002"), row("M1", "B1", "07", 5)],
    [{ sku: "M1", batch_number: "B1", erp_plant: "1001", shelf_life_expiration_date: "2030-01-31", manufacture_date: "2029-12-01" }],
  )
  assertEquals(plan.candidates, [
    { sku: "M1", batch_number: "B1", quantity: 48, uom: "EA", expiry_date: "2030-01-31", manufacture_date: "2029-12-01" },
  ])
  assertEquals(plan.held, [{ sku: "M1", batch_number: "B1" }])
  assertEquals(plan.no_expiry, 0)
})

Deno.test("a batch without a usable expiry is counted, not invented", () => {
  const plan = planBatchSync(
    [row("M1", "B1", "01", 3), row("M2", "B2", "01", 4)],
    [
      { sku: "M1", batch_number: "B1", erp_plant: "", shelf_life_expiration_date: "9999-12-31" },
      { sku: "M2", batch_number: "B2", erp_plant: "" },
    ],
  )
  assertEquals(plan.candidates, [])
  assertEquals(plan.no_expiry, 2)
  assertEquals(plan.held.length, 2)
})

Deno.test("blocked-only batches are held but not created; zero stock is not held", () => {
  const plan = planBatchSync(
    [row("M1", "B1", "07", 5), row("M1", "B2", "01", 0)],
    [{ sku: "M1", batch_number: "B1", erp_plant: "", shelf_life_expiration_date: "2030-01-31" }],
  )
  assertEquals(plan.candidates, [])
  assertEquals(plan.held, [{ sku: "M1", batch_number: "B1" }])
  assertEquals(plan.no_expiry, 0)
})

Deno.test("a plant-level row without expiry does not hide a client-level row with one", () => {
  const plan = planBatchSync(
    [row("M1", "B1", "01", 2)],
    [
      { sku: "M1", batch_number: "B1", erp_plant: "1001" },
      { sku: "M1", batch_number: "B1", erp_plant: "", shelf_life_expiration_date: "/Date(1798675200000)/" },
    ],
  )
  assertEquals(plan.candidates.length, 1)
  assertEquals(plan.candidates[0].expiry_date, "2026-12-31")
})
