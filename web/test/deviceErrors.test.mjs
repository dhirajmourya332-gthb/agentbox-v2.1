import { test } from "node:test";
import assert from "node:assert/strict";
import { explain, ipcMessage } from "../src/deviceErrors.ts";

test("explain: a down agentbox is a retry, a rejected token is not", () => {
  assert.equal(explain("connect ECONNREFUSED 10.0.0.1:443")?.retrying, true);
  assert.equal(explain("HTTP 401: token rejected")?.link, true);
  assert.equal(explain("something new"), null);
});
test("explain: port without a stray quote", () => {
  assert.match(explain("EACCES: permission denied, open '/dev/ttyUSB0'")?.text ?? "", /open \/dev\/ttyUSB0 On|open \/dev\/ttyUSB0\. /);
  assert.match(explain("EACCES COM3 permission denied")?.text ?? "", /open COM3\./);
});
test("ipcMessage strips Electron's prefix", () => {
  assert.equal(ipcMessage(new Error("Error invoking remote method 'x:y': Error: Not allowed")), "Not allowed");
  assert.equal(ipcMessage("plain"), "plain");
});
