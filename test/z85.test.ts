import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { decodeZ85, encodeZ85, type PackedAsset } from "../src/sync/native/z85.mjs";

test("Z85 matches the RFC 32 vector", () => {
  const bytes = Uint8Array.from(Buffer.from("864fd26fb559f75b", "hex"));
  assert.deepEqual(encodeZ85(bytes), [8, "HelloWorld"]);
  assert.deepEqual(decodeZ85("/test", [8, "HelloWorld"]), bytes);
  assert.deepEqual(decodeZ85("/test", [4, "%nSc0"]), Uint8Array.of(255, 255, 255, 255));
});

test("Z85 preserves short frames, zero tails and random buffers", () => {
  for (const length of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 255, 1024, 65537]) {
    for (const bytes of [new Uint8Array(length), Uint8Array.from(randomBytes(length))]) {
      const packed = encodeZ85(bytes);
      assert.equal(packed[0], length);
      assert.equal(packed[1].length, Math.ceil(length / 4) * 5);
      assert.deepEqual(decodeZ85("/test", packed), bytes);
    }
  }
});

test("Z85 names the malformed asset in each validation error", () => {
  const invalid: [PackedAsset, RegExp][] = [
    [[4, "0000"], /group length/],
    [[4, "0000_"], /character/],
    [[4, "0000İ"], /character/],
    [[4, "%nSc1"], /overflows/],
    [[4, ""], /byte length/],
    [[5, "00000"], /byte length/],
    [[0, "00000"], /byte length/],
    [[-1, ""], /byte length/],
    [[1.5, "00000"], /byte length/],
    [[3, "00001"], /padding/],
  ];
  for (const [packed, reason] of invalid) {
    assert.throws(() => decodeZ85("/broken.wasm", packed), (error: Error) => {
      assert.match(error.message, reason);
      assert.match(error.message, /\/broken\.wasm/);
      return true;
    });
  }
});
