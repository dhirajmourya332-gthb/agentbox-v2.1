import test from "node:test";
import assert from "node:assert/strict";
import { addHome, viewKey } from "../src/renderer/nav.mjs";

test("Back from the add forms goes to Welcome on first run, else to Add an agentbox", () => {
  assert.deepEqual(addHome("welcome"), { kind: "welcome" });
  assert.deepEqual(addHome("add"), { kind: "add" });
});

test("a view's key changes with the view, not with a re-render of it", () => {
  assert.equal(viewKey({ kind: "job", id: "a" }), viewKey({ kind: "job", id: "a" }));
  assert.notEqual(viewKey({ kind: "job", id: "a" }), viewKey({ kind: "job", id: "b" }));
  assert.notEqual(viewKey({ kind: "add-gcp", mode: "create" }), viewKey({ kind: "add-gcp", mode: "existing" }));
  assert.notEqual(viewKey({ kind: "welcome" }), viewKey({ kind: "add" }));
});
