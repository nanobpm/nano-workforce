// Test-only preload for `app-recovery.gateway.ts`: sends the REAL app's GitHub calls to the test's own
// server (`NWF_E2E_GITHUB_URL`). Nothing else about the app changes.
const target = process.env.NWF_E2E_GITHUB_URL;
if (!target) throw new Error("NWF_E2E_GITHUB_URL must be set");
const realFetch = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== "api.github.com") return realFetch(input, init);
  return realFetch(`${target}${url.pathname}${url.search}`, init);
};
