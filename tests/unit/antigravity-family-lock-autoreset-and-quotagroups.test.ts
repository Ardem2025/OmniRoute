import test from "node:test";
import assert from "node:assert/strict";

// Load usage.ts up-front so proxyFetch initialization completes before fetch mocks.
await import("../../open-sse/services/usage.ts");

const { getAntigravityUsage } = await import("../../open-sse/services/usage/antigravity.ts");
const { availabilityScopes } = await import("../../src/lib/usage/availabilityScopes.ts");
const accountFallback = await import("../../open-sse/services/accountFallback.ts");
const { RateLimitReason } = await import("../../open-sse/config/constants.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const providerLimits = await import("../../src/lib/usage/providerLimits.ts");

const originalFetch = globalThis.fetch;

async function withMockedFetch(fetchImpl: typeof fetch, fn: () => Promise<void>) {
  const prev = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await fn();
  } finally {
    globalThis.fetch = prev;
  }
}

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  accountFallback.clearAllModelLockouts();
});

test("accountFallback shares modelLockouts and modelFailureState via globalThis", () => {
  const store = globalThis as typeof globalThis & {
    __omnirouteModelLockouts?: Map<string, unknown>;
    __omnirouteModelFailureState?: Map<string, unknown>;
  };
  assert.ok(store.__omnirouteModelLockouts instanceof Map);
  assert.ok(store.__omnirouteModelFailureState instanceof Map);

  accountFallback.clearAllModelLockouts();
  accountFallback.lockModel(
    "antigravity",
    "conn-global-test",
    "gemini-3-flash",
    RateLimitReason.QUOTA_EXHAUSTED,
    60_000
  );
  assert.ok(store.__omnirouteModelLockouts.size >= 1);
  assert.equal(
    accountFallback.isModelLocked("antigravity", "conn-global-test", "gemini-3-flash"),
    true
  );
  accountFallback.clearModelLock("antigravity", "conn-global-test", "gemini-3-flash");
  assert.equal(
    accountFallback.isModelLocked("antigravity", "conn-global-test", "gemini-3-flash"),
    false
  );
});

type QuotaGroupWindow = {
  quotaSource?: string;
  remainingPercentage?: number;
};

type QuotaGroupEntry = {
  id?: string;
  models?: string[];
  windows?: {
    weekly?: QuotaGroupWindow;
    session?: QuotaGroupWindow;
  };
};

type ProviderSpecificDataWithLocks = {
  antigravityFamilyRateLimitedUntil?: Record<string, string>;
};

test("getAntigravityUsage preserves gemini_4_argon and additively synthesizes missing quotaGroups", async () => {
  const resetTime = "2026-12-10T00:00:00Z";
  await withMockedFetch(
    (async (url) => {
      const urlStr = String(url);
      if (urlStr.includes("loadCodeAssist")) {
        return new Response(
          JSON.stringify({
            currentTier: { id: "g1-ultra-tier" },
            cloudaicompanionProject: "proj-argon-1",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (urlStr.includes("retrieveUserQuotaSummary")) {
        // Partial summary: only gemini_4_argon returned; gemini and claude_gpt missing.
        return new Response(
          JSON.stringify({
            groups: [
              {
                groupId: "gemini_4_argon",
                displayName: "Gemini 4 Argon",
                buckets: [
                  {
                    bucketId: "gemini-argon-wtu-weekly",
                    window: "weekly",
                    remaining: { remainingFraction: 0.65, resetTime },
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (urlStr.includes("fetchAvailableModels")) {
        return new Response(
          JSON.stringify({
            models: {
              "gemini-3-flash": { quotaInfo: { remainingFraction: 0.8, resetTime } },
              "claude-sonnet-4-5": { quotaInfo: { remainingFraction: 0.4, resetTime } },
              "gemini-4-argon-medium": { quotaInfo: { remainingFraction: 0.65, resetTime } },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (urlStr.includes("retrieveUserQuota")) {
        return new Response(JSON.stringify({ buckets: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
    async () => {
      const usage = await getAntigravityUsage(
        "antigravity",
        "tok-additive-partial-1",
        { projectId: "proj-argon-1" },
        "proj-argon-1",
        "conn-additive-partial-1",
        { forceRefresh: true }
      );
      assert.ok(Array.isArray(usage.quotaGroups));
      const groups = usage.quotaGroups as QuotaGroupEntry[];
      assert.equal(groups.length, 3);

      const argon = groups.find((g) => g.id === "gemini_4_argon");
      assert.ok(argon, "gemini_4_argon group must be preserved");
      assert.equal(argon.windows?.weekly?.quotaSource, "retrieveUserQuotaSummary");
      assert.equal(argon.windows?.weekly?.remainingPercentage, 65);
      assert.deepEqual(argon.models, ["gemini-4-argon-medium"]);

      const gemini = groups.find((g) => g.id === "gemini");
      assert.ok(gemini, "missing gemini group must be synthesized");
      assert.equal(gemini.windows?.session?.quotaSource, "synthesizedFromModels");
      assert.equal(gemini.windows?.session?.remainingPercentage, 80);
      assert.deepEqual(gemini.models, ["gemini-3-flash"]);

      const claude = groups.find((g) => g.id === "claude_gpt");
      assert.ok(claude, "missing claude_gpt group must be synthesized");
      assert.equal(claude.windows?.session?.quotaSource, "synthesizedFromModels");
      assert.equal(claude.windows?.session?.remainingPercentage, 40);
      assert.deepEqual(claude.models, ["claude-sonnet-4-5"]);
    }
  );
});

test("getAntigravityUsage synthesizes gemini_4_argon only when argon models exist in quotas", async () => {
  const resetTime = "2026-12-10T00:00:00Z";
  await withMockedFetch(
    (async (url) => {
      const urlStr = String(url);
      if (urlStr.includes("loadCodeAssist")) {
        return new Response(JSON.stringify({ currentTier: { id: "free-tier" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (urlStr.includes("retrieveUserQuotaSummary")) {
        return new Response(JSON.stringify({ groups: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (urlStr.includes("fetchAvailableModels")) {
        return new Response(
          JSON.stringify({
            models: {
              "gemini-3-flash": { quotaInfo: { remainingFraction: 0.9, resetTime } },
              "claude-sonnet-4-5": { quotaInfo: { remainingFraction: 0.5, resetTime } },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ buckets: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
    async () => {
      const usage = await getAntigravityUsage(
        "agy",
        "tok-no-argon-1",
        undefined,
        undefined,
        "conn-no-argon-1",
        { forceRefresh: true }
      );
      const groups = usage.quotaGroups as QuotaGroupEntry[];
      assert.deepEqual(
        groups.map((g) => g.id),
        ["gemini", "claude_gpt"]
      );
    }
  );
});

test("availabilityScopes maps gemini_4_argon to argon family and additively synthesizes missing groups", () => {
  const scopes = availabilityScopes("antigravity", {
    quotaGroups: [{ id: "gemini_4_argon", models: [] }],
    quotas: {
      gemini_4_argon_weekly: { remainingPercentage: 70 },
      argon_weekly: { remainingPercentage: 70 },
      "gemini-4-argon-medium": { remainingPercentage: 70 },
      "claude-sonnet-4-5": { remainingPercentage: 50 },
      claude_gpt_session: { remainingPercentage: 50 },
    },
  });

  const groupScopes = scopes.filter((s) => s.kind === "group");
  const argon = groupScopes.find((s) => s.id === "gemini_4_argon");
  assert.ok(argon, "gemini_4_argon group scope must exist");
  assert.ok(argon.models?.includes("gemini-4-argon-medium"));
  assert.deepEqual(argon.windows, ["gemini_4_argon_weekly", "argon_weekly"]);

  const claude = groupScopes.find((s) => s.id === "claude_gpt");
  assert.ok(claude, "missing claude_gpt group must be additively synthesized from quotas");
  assert.deepEqual(claude.models, ["claude-sonnet-4-5"]);
  assert.deepEqual(claude.windows, ["claude_gpt_session"]);
});

test("clearRecoveredAntigravityFamilyLocks clears recovered gemini/argon locks while keeping exhausted claude and non-quota locks", async () => {
  const future = new Date(Date.now() + 600_000).toISOString();
  const created = await providersDb.createProviderConnection({
    provider: "antigravity",
    authType: "oauth",
    accessToken: "ag-tok-reset",
    refreshToken: "ag-ref-reset",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {
      antigravityFamilyRateLimitedUntil: {
        gemini: future,
        claude: future,
        argon: future,
      },
    },
  });
  const id = String(created.id);

  try {
    accountFallback.lockModel("antigravity", id, "gemini-family-lock", RateLimitReason.QUOTA_EXHAUSTED, 600_000);
    accountFallback.lockModel("agy", id, "family:gemini", RateLimitReason.QUOTA_EXHAUSTED, 600_000);
    accountFallback.lockModel("antigravity", id, "gemini-3-flash", RateLimitReason.QUOTA_EXHAUSTED, 600_000);
    accountFallback.lockModel("antigravity", id, "claude-family-lock", RateLimitReason.QUOTA_EXHAUSTED, 600_000);
    accountFallback.lockModel("antigravity", id, "claude-sonnet-4-5", RateLimitReason.QUOTA_EXHAUSTED, 600_000);
    accountFallback.lockModel("antigravity", id, "argon-family-lock", RateLimitReason.QUOTA_EXHAUSTED, 600_000);
    accountFallback.lockModel("antigravity", id, "gemini-4-argon-medium", RateLimitReason.QUOTA_EXHAUSTED, 600_000);
    accountFallback.lockExactModel("antigravity", id, "gemini-3-pro", RateLimitReason.SERVER_ERROR, 600_000);

    const updated = await providerLimits.clearRecoveredAntigravityFamilyLocks(
      created as Parameters<typeof providerLimits.clearRecoveredAntigravityFamilyLocks>[0],
      {
        quotas: {
          "gemini-3-flash": { remainingPercentage: 80 },
          "claude-sonnet-4-5": { remainingPercentage: 0 },
          "gemini-4-argon-medium": { remainingPercentage: 50 },
        },
      }
    );

    const updatedLocks = (updated.providerSpecificData as ProviderSpecificDataWithLocks | undefined)
      ?.antigravityFamilyRateLimitedUntil;
    assert.deepEqual(updatedLocks, { claude: future });

    const persisted = (await providersDb.getProviderConnectionById(id)) as {
      providerSpecificData?: ProviderSpecificDataWithLocks;
    };
    assert.deepEqual(persisted.providerSpecificData?.antigravityFamilyRateLimitedUntil, {
      claude: future,
    });

    assert.equal(accountFallback.isModelLocked("antigravity", id, "gemini-family-lock"), false);
    assert.equal(accountFallback.isModelLocked("agy", id, "family:gemini"), false);
    assert.equal(accountFallback.isModelLocked("antigravity", id, "gemini-3-flash"), false);
    assert.equal(accountFallback.isModelLocked("antigravity", id, "argon-family-lock"), false);
    assert.equal(accountFallback.isModelLocked("antigravity", id, "gemini-4-argon-medium"), false);

    assert.equal(accountFallback.isModelLocked("antigravity", id, "claude-family-lock"), true);
    assert.equal(accountFallback.isModelLocked("antigravity", id, "claude-sonnet-4-5"), true);
    assert.equal(accountFallback.isModelLocked("antigravity", id, "gemini-3-pro"), true);
  } finally {
    await providersDb.deleteProviderConnection(id);
  }
});

test("fetchLiveProviderLimits forces forceRefresh when antigravityFamilyRateLimitedUntil is active and auto-resets recovered family", async () => {
  const future = new Date(Date.now() + 600_000).toISOString();
  const resetTime = new Date(Date.now() + 3_600_000).toISOString();
  const created = await providersDb.createProviderConnection({
    provider: "antigravity",
    authType: "oauth",
    accessToken: "ag-tok-live-force",
    refreshToken: "ag-ref-live-force",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    isActive: true,
    testStatus: "active",
    providerSpecificData: {
      projectId: "proj-live-force",
      antigravityFamilyRateLimitedUntil: { gemini: future },
    },
  });
  const id = String(created.id);

  try {
    accountFallback.lockModel("antigravity", id, "gemini-family-lock", RateLimitReason.QUOTA_EXHAUSTED, 600_000);
    accountFallback.lockModel("antigravity", id, "gemini-3-flash", RateLimitReason.QUOTA_EXHAUSTED, 600_000);

    // Seed stale 0% cache first with forceRefresh=false; active family lock must bypass cache.
    let callCount = 0;
    await withMockedFetch(
      (async (url) => {
        const urlStr = String(url);
        if (urlStr.includes("loadCodeAssist")) {
          return new Response(JSON.stringify({ currentTier: { id: "free-tier" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (urlStr.includes("retrieveUserQuotaSummary")) {
          return new Response(JSON.stringify({ groups: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (urlStr.includes("fetchAvailableModels")) {
          callCount += 1;
          return new Response(
            JSON.stringify({
              models: {
                "gemini-3-flash": {
                  quotaInfo: { remainingFraction: callCount === 1 ? 0 : 0.75, resetTime },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ buckets: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
      async () => {
        // First call populates the 60s cache with 0% (lock stays active).
        const first = await providerLimits.fetchLiveProviderLimits(id);
        assert.equal(
          (first.connection.providerSpecificData as ProviderSpecificDataWithLocks | undefined)
            ?.antigravityFamilyRateLimitedUntil?.gemini,
          future
        );

        // Second call (still within 60s cache TTL, forceRefresh=false) must forceRefresh because
        // antigravityFamilyRateLimitedUntil is active, observe 75%, and clear the lock.
        const second = await providerLimits.fetchLiveProviderLimits(id);
        assert.equal(callCount, 2, "active family lock must force live refresh bypassing 60s cache");
        assert.equal(
          (second.connection.providerSpecificData as ProviderSpecificDataWithLocks | undefined)
            ?.antigravityFamilyRateLimitedUntil,
          undefined
        );
        assert.equal(accountFallback.isModelLocked("antigravity", id, "gemini-family-lock"), false);
        assert.equal(accountFallback.isModelLocked("antigravity", id, "gemini-3-flash"), false);
      }
    );
  } finally {
    await providersDb.deleteProviderConnection(id);
  }
});
