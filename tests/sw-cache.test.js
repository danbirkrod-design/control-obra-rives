import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sw = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");

describe("service worker", () => {
  it("usa network-first para el shell y cache v6", () => {
    assert.match(sw, /control-obra-shell-v6/);
    assert.match(sw, /NETWORK_FIRST/);
    assert.match(sw, /\/app\.js/);
    assert.match(sw, /\/compra-capture\.js/);
    assert.match(sw, /\/styles\.css/);
    assert.match(sw, /function networkFirst/);
    assert.match(sw, /request\.mode === "navigate" \|\| NETWORK_FIRST\.has\(url\.pathname\)/);
    assert.match(sw, /event\.respondWith\(networkFirst\(request\)\)/);
  });
});
