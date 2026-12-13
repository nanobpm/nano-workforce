// Guard for the app's network posture (nano.app.json), issue #1206. The app has no authentication of
// its own, so its HTTP port must NOT listen on every interface by default: the manifest leaves
// `network.bind` at Urban's loopback default. Remote workers reach the capability hooks
// (`/app/api/hooks/{id}`) through the gateway's app-view proxy (`NANO_WORKFORCE_BASE_URL=…/console/
// app-view/Workforce`), which exempts webhook ingress — so the wide bind #224 needed is gone.
// Operators who really want a direct LAN bind opt in with `URBAN_BIND=all`.
import { test } from "node:test";
import { assert } from "#test-assert";
import { readFileSync } from "node:fs";

test("nano.app.json binds to loopback by default (no wide bind for an unauthenticated app)", () => {
  const manifest = JSON.parse(readFileSync(new URL("../nano.app.json", import.meta.url), "utf8"));
  const bind = manifest.network?.bind;
  assert(
    bind === undefined || bind === "loopback",
    `network.bind must stay loopback (got ${JSON.stringify(bind)}): a wide bind exposes transcripts and actions`,
  );
});
