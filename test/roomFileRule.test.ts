import assert from "node:assert/strict";
import { test } from "node:test";
import { hashText } from "../src/sync/editorFence";
import { mergeBody, RoomFileRule } from "./roomFileRule";

// Daemon native/file_reopen/room_exit.rs. Each submitted Document
// carries the revision it was compared against. The fixture delivers its receipt separately.
function handoff(base: string, initial = base, header = "") {
  let record = initial, revision = 1, holds = 0;
  const captures: string[] = [];
  const rule = new RoomFileRule("note.md", header + base, base, () => record, (body, expected) => {
    assert.equal(expected, revision);
    captures.push(body);
  }, () => { holds++; }, () => revision);
  const confirm = (body: string) => { record = body; revision++; rule.confirmed(body); };
  const settle = (accepted: boolean) => {
    if (accepted) { record = captures.at(-1)!; revision++; }
    rule.settleCapture(accepted);
  };
  const clean = () => rule.reported([{ path: "note.md", dirty: false, buffer: hashText(rule.file) }]);
  return { rule, confirm, settle, clean, captures, get record() { return record; }, get holds() { return holds; } };
}

const base = "A\n\nB", first = "Ax\n\nB!", second = "A\n\nx\n\nB!", both = "Ax\n\nx\n\nB!";
for (const [record, file] of [[first, second], [second, first]]) {
  for (const retained of [true, false]) {
    test("independent paragraphs, record " + JSON.stringify(record) + ", retained claim " + retained, () => {
      const f = handoff(base);
      f.confirm("A\n\nB!"); f.confirm(record);
      f.rule.file = file;
      f.rule.left();
      if (retained) f.clean(); else f.rule.reported([]);
      f.rule.advance(14_999);
      assert.deepEqual(f.captures, []);
      f.rule.advance(1);
      assert.deepEqual(f.captures, [both]);
      assert.equal(f.rule.file, file);
      f.settle(true);
      assert.deepEqual([f.record, f.rule.file, f.holds], [both, both, 0]);
    });
  }
}

const cases = [
  { name: "peer paragraph deletion with a correction elsewhere", base: "first\n\nremove this paragraph\n\nunchanged\n\nwordd\n",
    record: "first\n\nunchanged\n\nwordd\n", file: "first\n\nremove this paragraph\n\nunchanged\n\nword\n", merged: "first\n\nunchanged\n\nword\n" },
  { name: "same chunk, incomparable edits", base: "a", record: "aP", file: "aU" },
  { name: "same chunk, contained insertion", base: "a", record: "axa", file: "ax", merged: "axa" },
  { name: "same chunk, peer deletion", base: "one old word", record: "one word", file: "one old word!" },
  { name: "contained independent insertions collapse", base: "", record: "a", file: "aa", merged: "aa" },
  { name: "file and record Unicode scalars cannot be assembled from surrogate halves", base: "", record: "😀🍃", file: "😃" },
];
for (const c of cases) test(c.name, () => {
  const f = handoff(c.base);
  f.confirm(c.record); f.rule.file = c.file; f.rule.reported([]);
  if (c.merged === c.record) assert.equal(f.rule.file, c.record, "behind file delivered immediately");
  f.rule.advance(15_000);
  if (c.merged === undefined) {
    assert.deepEqual([f.holds, f.record, f.rule.file, f.captures], [1, c.record, c.file, []]);
  } else {
    if (c.merged !== c.record) { assert.deepEqual(f.captures, [c.merged]); f.settle(true); }
    assert.deepEqual([f.holds, f.record, f.rule.file], [0, c.merged, c.merged]);
  }
});

test("a delayed intermediate save can remove restored text again", () => {
  const f = handoff("abc");
  f.confirm("a"); f.rule.left(); f.rule.file = "ab"; f.clean();
  f.confirm("abc"); f.rule.reported([]);
  assert.deepEqual(f.captures, []);
  f.rule.advance(15_000); assert.deepEqual(f.captures, ["ab"]);
  f.settle(true); assert.equal(f.rule.file, "ab");
});

test("a remembered confirmed body takes the record before the deadline", () => {
  const f = handoff("abc"); f.confirm("a"); f.confirm("abc");
  f.rule.file = "a"; f.rule.reported([]);
  assert.deepEqual([f.record, f.rule.file, f.captures, f.holds], ["abc", "abc", [], 0]);
});

for (const unit of ["a\n", "\n\n"]) {
  for (const restart of [false, true]) {
    for (const later of [false, true]) {
      test("capture ancestor " + JSON.stringify({unit, restart, later}), () => {
        const f = handoff(unit), file = unit.repeat(2), merged = "b\n" + file;
        f.confirm("b\n" + unit); f.rule.file = file; f.rule.reported([]); f.rule.advance(15_000);
        assert.deepEqual(f.captures, [merged]);
        if (later) f.rule.file = file + "more\n";
        if (restart) { f.rule.restart(); f.rule.advance(15_000); }
        assert.deepEqual(f.captures, [merged], "no second submit while the first is pending");
        f.settle(true);
        if (restart && later) {
          assert.deepEqual([f.holds, f.record, f.rule.file], [1, merged, file + "more\n"]);
        } else {
          if (later) {
            assert.deepEqual(f.captures, [merged, merged + "more\n"], "same deadline, second save merged from F");
            f.settle(true);
          }
          assert.deepEqual([f.holds, f.rule.file, f.record], [0, f.record, merged + (later ? "more\n" : "")]);
        }
      });
    }
  }
}

test("a refusal retries the current contents against the old agreement", () => {
  const f = handoff(base);
  f.confirm(first); f.rule.file = second; f.rule.reported([]); f.rule.advance(15_000);
  assert.deepEqual(f.captures, [both]);
  f.confirm("Axx\n\nB!"); f.rule.file = "A\n\nxy\n\nB!";
  assert.deepEqual(f.captures, [both]);
  f.settle(false);
  assert.deepEqual(f.captures, [both, "Axx\n\nxy\n\nB!"]);
  f.settle(true); assert.equal(f.rule.file, f.record);
});

test("a properties-only confirmation does not enter body history", () => {
  const f = handoff("AB"); f.rule.file = "A"; f.confirm("AB"); f.rule.reported([]); f.rule.advance(15_000);
  assert.deepEqual(f.captures, ["A"]);
});

test("ownership starts after the record has advanced beyond the last agreement", () => {
  const f = handoff("A", "AB"); f.rule.file = "ABC"; f.rule.reported([]); f.rule.advance(15_000);
  assert.deepEqual([f.holds, f.captures, f.record, f.rule.file], [1, [], "AB", "ABC"]);
});

test("combined header and merged body exceed the synced-record limit", () => {
  const header = "---\ntitle: large\n---\n", middle = "\nanchor\n", side = "a".repeat(524_279);
  const f = handoff("l" + middle + "r", undefined, header);
  f.confirm(side + middle + "r"); f.rule.file = header + "l" + middle + side;
  f.rule.reported([]); f.rule.advance(15_000);
  assert.deepEqual([f.holds, f.captures], [1, []]);
});

test("an insertion after the confirmed text continues on the file side", () => {
  const f = handoff("base"); f.confirm("base ab"); f.rule.file = "base abc"; f.rule.reported([]); f.rule.advance(15_000);
  assert.deepEqual(f.captures, ["base abc"]); f.settle(true); assert.equal(f.record, f.rule.file);
});

test("an insertion inside the confirmed change is offered as a choice", () => {
  const f = handoff("base"); f.confirm("base ac"); f.rule.file = "base abc"; f.rule.reported([]); f.rule.advance(15_000);
  assert.deepEqual([f.holds, f.captures, f.record, f.rule.file], [1, [], "base ac", "base abc"]);
});

// Daemon core/merge/body.rs, room_overlap_preserves_the_shorter_change_in_one_piece.
test("a chunk both sides changed takes the longer side only as one outside insertion", () => {
  for (const [base, short, long, merges] of [
    ["A note.", "A note", "A note. remote", false],
    ["A note.", "A note!", "A note!. remote", false],
    ["paragraph", "token00z paragraph", "token03z token06z paragraph", false],
    ["", "hel", "hello wor", true],
    ["a b", "a typed b", "a peer typed b", true],
    ["ab cd", "ab new cd", "ab new c:d", true],
    ["", "hello", "heLllo", false],
    ["ab", "aβb", "XaβbY", false],
    ["Ω🙂", "Ω猫🐾🙂", "Ω猫🐠🐾🙂", false],
    ["Ω🙂", "Ω猫🐾🙂", "Ω猫🐾🐠🙂", true],
  ] as const) {
    for (const [file, record] of [[short, long], [long, short]]) {
      assert.equal(mergeBody(base, file, record, false), merges ? long : undefined, JSON.stringify([base, file, record]));
    }
  }
});

test("reopening after confirmation keeps the new ancestor and reserves a fresh wait", () => {
  const f = handoff("left\nanchor\nright");
  f.confirm("left\nanchor\nt"); // Peer deletion and independent file insertion.
  f.rule.file = "left+\nanchor\nright"; f.rule.left(); f.clean(); f.rule.advance(15_000);
  assert.deepEqual(f.captures, ["left+\nanchor\nt"]);
  f.rule.reported([{ path: "note.md", dirty: true, buffer: hashText(f.rule.file) }]);
  f.settle(true);
  assert.equal(f.rule.file, "left+\nanchor\nright");
  f.rule.file = "left++\nanchor\nright";
  f.rule.restart(); f.rule.advance(14_999); assert.equal(f.captures.length, 1);
  f.rule.advance(1); assert.deepEqual(f.captures, ["left+\nanchor\nt", "left++\nanchor\nt"]);
  f.settle(true); assert.equal(f.record, f.rule.file);
});

test("changing line endings on the daemon's 32,768-line checklist exhausts alignment work", () => {
  const base = "- [ ] a checklist item\n".repeat(32_768);
  const f = handoff(base);
  f.confirm(base.replace("[ ]", "[x]"));
  f.rule.file = base.replace(/\n/g, "\r\n"); f.rule.reported([]); f.rule.advance(15_000);
  assert.deepEqual([f.holds, f.captures], [1, []]);
});

test("properties-only confirmations cannot evict a remembered body", () => {
  const f = handoff("abc");
  f.confirm("a"); f.confirm("xyz");
  for (let i = 0; i < 32; i++) f.confirm("xyz");
  f.rule.file = "a"; f.rule.reported([]);
  assert.deepEqual([f.rule.file, f.record, f.captures, f.holds], ["xyz", "xyz", [], 0]);
});

test("otherwise contained line insertions hold when the shared alignment budget is exhausted", () => {
  for (const length of [12, 1_200]) {
    const f = handoff("-\n=\n".repeat(length));
    f.confirm("-x\n=\n".repeat(length)); f.rule.file = "-xy\n=\n".repeat(length);
    f.rule.reported([]); f.rule.advance(15_000);
    assert.equal(f.rule.result, length === 12 ? "capture" : "hold");
  }
});
