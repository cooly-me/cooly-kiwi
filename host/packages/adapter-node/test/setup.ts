// The Node entry enables CIMD by making outbound fetch strictly public (useStrictlyPublicFetch);
// tests stub the OAuth library's fetch instead, so they only set the flag it checks.
(globalThis as { Cloudflare?: unknown }).Cloudflare = {
  compatibilityFlags: { global_fetch_strictly_public: true },
};
