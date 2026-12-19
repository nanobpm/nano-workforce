import assert from "node:assert/strict";
import { test } from "node:test";
import { type LockEntry, lockBlockers, planGrants, releaseLock, requestLock } from "./repoLock.ts";

const q = (runKey: string, mode: LockEntry["mode"], t: string, dependents: readonly string[] = []): LockEntry => ({
  runKey,
  mode,
  state: "queued",
  requestedAt: t,
  dependents,
});
const h = (runKey: string, mode: LockEntry["mode"], t: string, dependents?: string[]): LockEntry => ({
  ...q(runKey, mode, t, dependents),
  state: "held",
});

test("shared requests are concurrent", () => {
  assert.deepEqual(planGrants([h("a", "shared", "1"), q("b", "shared", "2"), q("c", "shared", "3")]), ["b", "c"]);
});
test("an exclusive request waits for shared holders", () => {
  assert.deepEqual(planGrants([h("a", "shared", "1"), q("x", "exclusive", "2")]), []);
  assert.deepEqual(planGrants([q("x", "exclusive", "2")]), ["x"]);
});
test("shared requests after a queued exclusive wait", () => {
  assert.deepEqual(planGrants([h("a", "shared", "1"), q("x", "exclusive", "2"), q("b", "shared", "3")]), []);
});
test("FIFO among exclusives", () => {
  assert.deepEqual(planGrants([q("y", "exclusive", "3"), q("x", "exclusive", "2")]), ["x"]);
  assert.deepEqual(planGrants([h("x", "exclusive", "2"), q("y", "exclusive", "3")]), []);
});
test("an exempt dependency bypasses writer priority", () => {
  assert.deepEqual(planGrants([q("x", "exclusive", "2"), q("dep", "shared", "3", ["x"]), h("a", "shared", "1")]), ["dep"]);
});
test("on an idle repo a queued exempt dependency is granted before the exclusive", () => {
  assert.deepEqual(planGrants([q("x", "exclusive", "2"), q("dep", "shared", "3", ["x"])]), ["dep"]);
  assert.deepEqual(planGrants([h("dep", "shared", "3"), q("x", "exclusive", "2")]), []);
  assert.deepEqual(planGrants([q("x", "exclusive", "2")]), ["x"]);
});
test("implicit legacy holders block an exclusive grant, counted once", () => {
  assert.deepEqual(planGrants([q("x", "exclusive", "2")], ["legacy-run"]), []);
  assert.deepEqual(planGrants([q("x", "exclusive", "2")], ["x"]), ["x"]);
});
test("acquire and release are idempotent", () => {
  const once = requestLock([], { runKey: "a", mode: "shared", requestedAt: "1" });
  assert.equal(requestLock(once, { runKey: "a", mode: "shared", requestedAt: "2" }).length, 1);
  assert.deepEqual(releaseLock(releaseLock(once, "a"), "a"), []);
});

test("an exempt dependency queued after its exclusive dependent is held is still granted", () => {
  assert.deepEqual(planGrants([h("x", "exclusive", "2"), q("dep", "shared", "3", ["x"])]), ["dep"]);
});

test("a non-exempt shared request stays queued while an exclusive is held", () => {
  assert.deepEqual(planGrants([h("x", "exclusive", "2"), q("s", "shared", "3")]), []);
});

test("an exempt exclusive dependency is scheduled before its queued exclusive dependent", () => {
  // Idle repo: X queued first, its exempt exclusive prerequisite D queued after → D first.
  assert.deepEqual(planGrants([q("x", "exclusive", "2"), q("d", "exclusive", "3", ["x"])]), ["d"]);
  // While D holds, X (and everything else) waits: mutual exclusion is preserved.
  const dHeld: LockEntry = { ...h("d", "exclusive", "3"), dependents: ["x"] };
  assert.deepEqual(planGrants([dHeld, q("x", "exclusive", "2"), q("s", "shared", "4")]), []);
});
test("an exempt exclusive dependency is granted while its exclusive dependent is held", () => {
  assert.deepEqual(planGrants([h("x", "exclusive", "2"), q("d", "exclusive", "3", ["x"])]), ["d"]);
});
test("exempt exclusive dependencies stay mutually exclusive with each other and with exempt shared ones", () => {
  assert.deepEqual(planGrants([h("x", "exclusive", "1"), q("d1", "exclusive", "2", ["x"]), q("d2", "exclusive", "3", ["x"])]), ["d1"]);
  const sHeld: LockEntry = { ...h("s", "shared", "2"), dependents: ["x"] };
  assert.deepEqual(planGrants([h("x", "exclusive", "1"), sHeld, q("d", "exclusive", "3", ["x"])]), []);
  assert.deepEqual(planGrants([h("x", "exclusive", "1"), q("d", "exclusive", "2", ["x"]), q("s", "shared", "3", ["x"])]), ["d"]);
});
test("an exempt exclusive dependency still waits for non-dependent shared and legacy holders", () => {
  assert.deepEqual(planGrants([h("a", "shared", "1"), q("d", "exclusive", "2", ["x"])]), []);
  assert.deepEqual(planGrants([q("d", "exclusive", "2", ["x"])], ["legacy"]), []);
});
test("a prerequisite does not bypass an unrelated exclusive holder (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    assert.deepEqual(planGrants([h("y", "exclusive", "1"), q("x", "exclusive", "2"), q("d", mode, "3", ["x"])]), []);
  }
});
test("a prerequisite does not bypass an unrelated queued exclusive ahead of it (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    assert.deepEqual(planGrants([h("a", "shared", "1"), q("y", "exclusive", "2"), q("x", "exclusive", "3"), q("d", mode, "4", ["x"])]), []);
  }
});
test("a queued exempt exclusive keeps writer priority over later readers", () => {
  assert.deepEqual(planGrants([h("a", "shared", "1"), q("d", "exclusive", "2", ["x"]), q("s", "shared", "3"), q("x", "exclusive", "4")]), []);
});
test("a prerequisite inherits its dependent's queue position: no deadlock behind an exclusive queued after the dependent (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    assert.deepEqual(planGrants([q("x", "exclusive", "1"), q("y", "exclusive", "2"), q("d", mode, "3", ["x"])]), ["d"]);
  }
});
test("inherited position keeps the run-key tie-break: no deadlock on a timestamp collision (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    assert.deepEqual(planGrants([q("x", "exclusive", "1"), q("y", "exclusive", "1"), q("d", mode, "2", ["x"])]), ["d"]);
  }
});
test("a multi-level prerequisite chain grants its deepest prerequisite under every input permutation", () => {
  const xs = [q("x", "exclusive", "1"), q("y", "exclusive", "2", ["x"]), q("z", "exclusive", "3", ["y"]), q("u", "exclusive", "2")];
  const perms = (a: LockEntry[]): LockEntry[][] =>
    a.length <= 1 ? [a] : a.flatMap((e, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [e, ...p]));
  for (const p of perms(xs)) assert.deepEqual(planGrants(p), ["z"]);
});
test("a held dependent anchors its queued prerequisite ahead of an unrelated queued exclusive (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    assert.deepEqual(planGrants([h("x", "exclusive", "1"), q("y", "exclusive", "2"), q("d", mode, "3", ["x"])]), ["d"]);
  }
});
test("exemptions propagate through a held ancestor's chain without bypassing unrelated holders (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    const chain = [h("x", "exclusive", "1"), q("y", "exclusive", "2", ["x"]), q("z", mode, "3", ["y"])];
    assert.deepEqual(planGrants(chain), ["z"]);
    assert.deepEqual(planGrants([h("w", "exclusive", "0"), ...chain]), []);
  }
});
test("a held prerequisite's queued prerequisite drains before its held dependent's other prerequisite (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    const xs = [h("x", "exclusive", "1"), h("y", "exclusive", "2", ["x"]), q("d", "exclusive", "3", ["x"]), q("z", mode, "4", ["y"])];
    assert.deepEqual(planGrants(xs), ["z"]);
    assert.deepEqual(planGrants([...xs].reverse()), ["z"]);
  }
});
test("a prerequisite chain alternating held/queued runs drains its deepest queued link (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    const xs = [
      h("x", "exclusive", "1"),
      q("y", "exclusive", "2", ["x"]),
      h("z", "exclusive", "3", ["y"]),
      q("d", "exclusive", "4", ["x"]),
      q("w", mode, "5", ["z"]),
    ];
    assert.deepEqual(planGrants(xs), ["w"]);
    assert.deepEqual(planGrants([...xs].reverse()), ["w"]);
  }
});
test("a held prerequisite's branch drains before a queued-only sibling on a timestamp tie (either mode)", () => {
  for (const mode of ["shared", "exclusive"] as const) {
    const xs = [h("x", "exclusive", "1"), h("y", "exclusive", "2", ["x"]), q("a", "exclusive", "2", ["x"]), q("z", mode, "3", ["y"])];
    assert.deepEqual(planGrants(xs), ["z"]);
    assert.deepEqual(planGrants([...xs].reverse()), ["z"]);
  }
});

test("lockBlockers: mode-aware — a shared waiter is blocked by the exclusive queued ahead, not the shared holder", () => {
  const b = lockBlockers([h("a", "shared", "1"), q("b", "exclusive", "2"), q("c", "shared", "3")]);
  assert.deepEqual([...b], [["b", ["a"]], ["c", ["b"]]]);
});

test("lockBlockers: implicit holders block an exclusive waiter only; a prerequisite ignores its dependent", () => {
  assert.deepEqual([...lockBlockers([q("x", "exclusive", "1"), q("s", "shared", "2")], ["legacy"])], [["x", ["legacy"]], ["s", ["x"]]]);
  const pre: LockEntry = { ...q("p", "exclusive", "3"), dependents: ["x"] };
  assert.deepEqual(lockBlockers([h("x", "exclusive", "1"), pre]).get("p"), []);
});

test("lockBlockers: walks the prerequisite-aware grant order, not raw FIFO", () => {
  const d: LockEntry = { ...q("d", "shared", "3"), dependents: ["x"] };
  const entries = [q("x", "exclusive", "1"), q("y", "exclusive", "2"), d];
  assert.deepEqual(planGrants(entries), ["d"]);
  const b = lockBlockers(entries);
  assert.deepEqual(b.get("d"), []);
  assert.deepEqual(b.get("x"), ["d"]);
  assert.deepEqual(b.get("y"), ["d", "x"]);
});
