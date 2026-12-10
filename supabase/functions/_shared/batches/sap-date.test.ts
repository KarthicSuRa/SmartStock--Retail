import { assertEquals } from "jsr:@std/assert@^1";
import { parseSapDate } from "./sap-date.ts";

Deno.test("OData v2 /Date(ms)/ becomes a calendar date", () => {
  assertEquals(parseSapDate("/Date(1798675200000)/"), "2026-12-31");
  assertEquals(parseSapDate("/Date(1798675200000+0000)/"), "2026-12-31");
});

Deno.test("ISO and compact dates are accepted", () => {
  assertEquals(parseSapDate("2027-03-01T00:00:00"), "2027-03-01");
  assertEquals(parseSapDate("20270301"), "2027-03-01");
});

Deno.test("empty, invalid and SAP 'no date' values give null", () => {
  assertEquals(parseSapDate(null), null);
  assertEquals(parseSapDate(""), null);
  assertEquals(parseSapDate("not a date"), null);
  assertEquals(parseSapDate("0000-00-00"), null);
  assertEquals(parseSapDate("9999-12-31"), null);
  assertEquals(parseSapDate("/Date(253402214400000)/"), null);
});
