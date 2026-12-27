// Shared test helper: read the top-level control flow of a compiled delivery-graph BPMN (issues #1579,
// #1582). One implementation for every intent test that asserts compiled merge gating.

/** Top-level control flow: for each generated node, the set of generated nodes that DIRECTLY precede
 * it through gateways only (Start is reported as "Start"). Element `n<i>` is the i-th node id in
 * code-unit order (the compiler's deterministic element scheme). */
export function controlPredecessors(bpmn: string, nodeIds: string[]): Map<string, Set<string>> {
  const sorted = [...nodeIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const byElement = new Map(sorted.map((id, i) => [`n${i}`, id]));
  const top = /^(Start|n\d+|gw[a-z]+[A-Za-z0-9_]*)$/;
  const incoming = new Map<string, string[]>();
  for (const m of bpmn.matchAll(/<bpmn:sequenceFlow id="[^"]+"(?: name="[^"]*")? sourceRef="([^"]+)" targetRef="([^"]+)"/g)) {
    const [, s, t] = m;
    if (!top.test(s) || !top.test(t)) continue;
    incoming.set(t, [...(incoming.get(t) ?? []), s]);
  }
  const resolve = (el: string, seen = new Set<string>()): string[] => {
    if (seen.has(el)) return [];
    seen.add(el);
    return (incoming.get(el) ?? []).flatMap((s) => {
      if (s === "Start") return ["Start"];
      const node = byElement.get(s);
      return node !== undefined ? [node] : resolve(s, seen);
    });
  };
  const out = new Map<string, Set<string>>();
  for (const [el, id] of byElement) out.set(id, new Set(resolve(el)));
  return out;
}

/** The BPMN element kind of each top-level element that DIRECTLY feeds node `id` (e.g.
 * `parallelGateway`, `exclusiveGateway`, `startEvent`, `serviceTask`). Lets a test assert a
 * multi-predecessor entry is reached through a parallel AND-join, not an exclusive merge. */
export function directJoinKinds(bpmn: string, nodeIds: string[], id: string): string[] {
  const sorted = [...nodeIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const el = `n${sorted.indexOf(id)}`;
  const kinds = new Map<string, string>();
  for (const m of bpmn.matchAll(/<bpmn:([A-Za-z]+) id="([^"]+)"/g)) kinds.set(m[2], m[1]);
  const out: string[] = [];
  for (const m of bpmn.matchAll(/<bpmn:sequenceFlow id="[^"]+"(?: name="[^"]*")? sourceRef="([^"]+)" targetRef="([^"]+)"/g)) {
    if (m[2] === el) out.push(kinds.get(m[1]) ?? "unknown");
  }
  return out;
}

/** The BPMN element kind of every TOP-LEVEL control-flow gateway (`gw…` ids — the compiler's fan-out
 * `gwf*` and join `gwj*` gateways), keyed by id. Lets an all-AND fixture assert both its fan-outs and
 * its joins are parallel: an exclusive fan-out would activate only one successor. */
export function topLevelGatewayKinds(bpmn: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of bpmn.matchAll(/<bpmn:([A-Za-z]*Gateway) id="(gw[a-z]+[A-Za-z0-9_]*)"/g)) out.set(m[2], m[1]);
  return out;
}
