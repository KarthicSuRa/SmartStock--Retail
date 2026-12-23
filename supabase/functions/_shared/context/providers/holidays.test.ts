import { assertEquals } from "jsr:@std/assert@^1";
import { parseDutchSchoolHolidays } from "./holidays.ts";
import { regionMatches } from "../scope.ts";

const feed = [{ content: [{ vacations: [
  { type: "\n   Herfstvakantie  \n", regions: [
    { region: "noord", startdate: "2026-10-17T00:00:00.000Z", enddate: "2026-10-25T22:59:00.000Z" },
    { region: "zuid", startdate: "2026-10-24T00:00:00.000Z", enddate: "2026-11-01T22:59:00.000Z" },
  ] },
  { type: "Kerstvakantie", regions: [
    { region: "heel Nederland", startdate: "2026-12-19T00:00:00.000Z", enddate: "2027-01-03T22:59:00.000Z" },
  ] },
] }] }];

Deno.test("official Dutch school holidays are read by region", () => {
  const rows = parseDutchSchoolHolidays(feed, "2026-01-01", "2027-12-31");
  assertEquals(rows.map((r) => [r.scopeId, r.eventName, r.startDate, r.endDate]), [
    ["NL-NOORD", "Herfstvakantie", "2026-10-17", "2026-10-25"],
    ["NL-ZUID", "Herfstvakantie", "2026-10-24", "2026-11-01"],
    ["NL", "Kerstvakantie", "2026-12-19", "2027-01-03"],
  ]);
  assertEquals(regionMatches(rows[0].scopeId, "noord"), true);
  assertEquals(regionMatches(rows[0].scopeId, "zuid"), false);
});

Deno.test("periods outside the window and unreadable replies give nothing", () => {
  assertEquals(parseDutchSchoolHolidays(feed, "2028-01-01", "2028-12-31"), []);
  assertEquals(parseDutchSchoolHolidays({ error: "x" }, "2026-01-01", "2026-12-31"), []);
});
