import { assertEquals } from "jsr:@std/assert@^1";
import { eventWasRecorded } from "./held-events.ts";

Deno.test("a refused event is not reported as recorded", () => {
  assertEquals(eventWasRecorded({ status: "ACCEPTED" }), true);
  assertEquals(eventWasRecorded({ status: "DUPLICATE" }), true);
  assertEquals(eventWasRecorded({ status: "ACCEPTED", quarantined: true }), false);
  assertEquals(eventWasRecorded({ status: "INVALID" }), false);
  assertEquals(eventWasRecorded({ status: "REJECTED" }), false);
  assertEquals(eventWasRecorded(null), false);
});
