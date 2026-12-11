/**
 * localStorage budget, quota recovery and retention for the execution storage layer.
 *
 * Arena's "[MCPStorage] Failed to write execution claim ... QuotaExceededError" came from claims that
 * kept every tool result and argument forever, in a quota shared with the host site. These tests pin the
 * behaviour that replaced it: bounded payloads, an overall budget, one reclaim-and-retry when the quota
 * is hit, and age/count retention. The fail-closed guarantees stay covered by storage.test.ts.
 *
 * Run: bun test chrome-extension/source/pages/content/src/render_prescript/src/mcpexecute/storage.quota.test.ts
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { ExecutionClaim } from "./storage";

// ─── Browser shims ───────────────────────────────────────────────────────────
// Installed in beforeAll and restored in afterAll: other test files in the same Bun process install
// their own localStorage/window, so nothing here may leak out or be assumed to still be in place.

const CLAIMS_KEY = "openmcp_execution_claims_v2";
const LEGACY_KEY = "mcp_url_based_function_history";
const KEY_MAP_KEY = "mcp_execution_key_map";
const DAY_MS = 24 * 60 * 60 * 1000;

const quotaError = (): Error =>
  Object.assign(new Error("The quota has been exceeded."), {
    name: "QuotaExceededError",
    code: 22,
  });

let mem: Record<string, string> = {};
/** Total characters (keys + values) the fake origin may hold; null = unlimited. */
let quotaChars: number | null = null;
/** Forced quota failures per key, to drive one specific write path. */
let quotaFailures: Record<string, number> = {};
/** The next setItem throws this (any key). */
let failNextWriteWith: Error | null = null;

const usedChars = (except: string): number =>
  Object.entries(mem).reduce(
    (sum, [key, value]) =>
      key === except ? sum : sum + key.length + value.length,
    0,
  );

const fakeLocalStorage = {
  getItem: (key: string): string | null => mem[key] ?? null,
  setItem: (key: string, value: string): void => {
    if (failNextWriteWith) {
      const error = failNextWriteWith;
      failNextWriteWith = null;
      throw error;
    }
    if ((quotaFailures[key] ?? 0) > 0) {
      quotaFailures[key] = (quotaFailures[key] ?? 0) - 1;
      throw quotaError();
    }
    if (
      quotaChars !== null &&
      usedChars(key) + key.length + value.length > quotaChars
    )
      throw quotaError();
    mem[key] = value;
  },
  removeItem: (key: string): void => {
    delete mem[key];
  },
};

const LOC = {
  hostname: "arena.ai",
  pathname: "/c/quota-test",
  search: "",
  href: "https://arena.ai/c/quota-test",
};
const sessionData: Record<string, string> = {};
const fakeSessionStorage = {
  getItem: (key: string): string | null => sessionData[key] ?? null,
  setItem: (key: string, value: string): void => {
    sessionData[key] = value;
  },
};
const fakeNavigator = {
  locks: {
    async request(_name: string, _options: unknown, callback: () => unknown) {
      return await callback();
    },
  },
};

const SHIMMED_GLOBALS = [
  "localStorage",
  "sessionStorage",
  "window",
  "navigator",
] as const;
const savedGlobals = new Map<string, { had: boolean; value: unknown }>();
let S: typeof import("./storage");

beforeAll(async () => {
  const g = globalThis as any;
  for (const name of SHIMMED_GLOBALS)
    savedGlobals.set(name, { had: name in g, value: g[name] });
  g.localStorage = fakeLocalStorage;
  g.sessionStorage = fakeSessionStorage;
  g.window = { location: LOC };
  g.navigator = fakeNavigator;
  S = await import("./storage.ts");
});

afterAll(() => {
  const g = globalThis as any;
  for (const [name, { had, value }] of savedGlobals) {
    if (had) g[name] = value;
    else Reflect.deleteProperty(g, name);
  }
});

beforeEach(() => {
  mem = {};
  quotaChars = null;
  quotaFailures = {};
  failNextWriteWith = null;
  LOC.hostname = "arena.ai";
  LOC.pathname = "/c/quota-test";
  LOC.search = "";
  LOC.href = "https://arena.ai/c/quota-test";
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

const claim = (
  key: string,
  overrides: Partial<ExecutionClaim> = {},
): ExecutionClaim => ({
  logicalCallKey: key,
  scopeKey: "arena:c:quota-test",
  functionName: "Read",
  callId: key,
  contentSignature: `sig-${key}`,
  status: "success",
  timestamp: Date.now(),
  ...overrides,
});

const storedClaims = (): Record<string, ExecutionClaim> =>
  JSON.parse(mem[CLAIMS_KEY] ?? "{}");

const seedClaims = (claims: ExecutionClaim[]): void => {
  mem[CLAIMS_KEY] = JSON.stringify(
    Object.fromEntries(claims.map((c) => [c.logicalCallKey, c])),
  );
};

const mappingKey = (c: ExecutionClaim): string =>
  `${c.scopeKey}::${c.callId}:${c.contentSignature}`;

// ─── Per-record bounds ───────────────────────────────────────────────────────

describe("payloads are bounded before they are stored", () => {
  test("a huge string result is truncated and the claim record stays intact", async () => {
    expect(
      await S.writeExecutionClaim(
        "big",
        claim("big", { result: "x".repeat(300_000) }),
      ),
    ).toBe(true);
    const stored = storedClaims().big;
    expect(stored?.status).toBe("success");
    expect(typeof stored?.result).toBe("string");
    expect((stored?.result as string).length).toBeLessThan(60_000);
    expect(stored?.result as string).toContain("truncado");
  });

  test("an MCP content-array result keeps its shape when truncated", async () => {
    await S.writeExecutionClaim(
      "mcp",
      claim("mcp", {
        result: { content: [{ type: "text", text: "y".repeat(200_000) }] },
      }),
    );
    const result = storedClaims().mcp?.result as {
      content: { type: string; text: string }[];
    };
    expect(result.content).toHaveLength(1);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text.length).toBeLessThan(60_000);
  });

  test("a small result and small params are stored untouched", async () => {
    const result = { content: [{ type: "text", text: "ok" }] };
    await S.writeExecutionClaim(
      "small",
      claim("small", { result, params: { path: "a.txt" } }),
    );
    const stored = storedClaims().small;
    expect(stored?.result).toEqual(result);
    expect(stored?.params).toEqual({ path: "a.txt" });
    expect(stored?.paramsOmitted).toBeUndefined();
  });

  test("oversized params are dropped and flagged, never truncated", async () => {
    await S.writeExecutionClaim(
      "params",
      claim("params", {
        params: { path: "a.txt", content: "z".repeat(100_000) },
      }),
    );
    const stored = storedClaims().params;
    expect(stored?.params).toBeUndefined();
    expect(stored?.paramsOmitted).toBe(true);
  });

  test("getPreviousExecution reports omitted params so Re-execute can refuse to replay them", async () => {
    const params = { path: "a.txt", content: "z".repeat(100_000) };
    const signature = S.generateContentSignature("Write", params);
    await S.storeExecutedFunction(
      "Write",
      "call-1",
      params,
      signature,
      "success",
    );
    const previous = S.getPreviousExecution("Write", "call-1", signature);
    expect(previous?.paramsOmitted).toBe(true);
    expect(previous?.params).toEqual({});
  });
});

// ─── Budget ──────────────────────────────────────────────────────────────────

describe("the claims blob stays within its budget", () => {
  test("payloads of the oldest terminal claims are shed first; the newest keeps its result", async () => {
    const base = Date.now() - 60_000;
    for (let i = 0; i < 40; i++) {
      await S.writeExecutionClaim(
        `k-${i}`,
        claim(`k-${i}`, {
          timestamp: base + i,
          params: { i },
          result: "r".repeat(45_000),
        }),
      );
    }
    expect((mem[CLAIMS_KEY] ?? "").length).toBeLessThanOrEqual(1_200_000);

    const claims = storedClaims();
    expect(claims["k-39"]?.result).toBe("r".repeat(45_000));
    expect(claims["k-39"]?.paramsOmitted).toBeUndefined();
    // The oldest is either gone or reduced to its record.
    const oldest = claims["k-0"];
    if (oldest) {
      expect(oldest.paramsOmitted).toBe(true);
      expect(oldest.result).not.toBe("r".repeat(45_000));
    }
  });

  test("in-flight claims are never evicted to make room", async () => {
    const base = Date.now() - 60_000;
    await S.writeExecutionClaim(
      "running",
      claim("running", {
        status: "running",
        timestamp: base - 1_000,
        params: { keep: true },
      }),
    );
    for (let i = 0; i < 40; i++) {
      await S.writeExecutionClaim(
        `k-${i}`,
        claim(`k-${i}`, { timestamp: base + i, result: "r".repeat(45_000) }),
      );
    }
    const running = storedClaims().running;
    expect(running?.status).toBe("running");
    expect(running?.params).toEqual({ keep: true });
    expect(running?.paramsOmitted).toBeUndefined();
  });
});

// ─── Quota recovery ──────────────────────────────────────────────────────────

describe("quota recovery", () => {
  test("a full origin drops the advisory legacy history and the claim is still persisted", async () => {
    quotaChars = 300_000;
    mem[LEGACY_KEY] = JSON.stringify({
      "https://arena.ai/c/old": {
        "Read:1:sig": {
          functionName: "Read",
          callId: "1",
          contentSignature: "sig",
          executedAt: Date.now(),
          params: { pad: "p".repeat(285_000) },
        },
      },
    });

    expect(
      await S.writeExecutionClaim(
        "q1",
        claim("q1", { result: "q".repeat(30_000) }),
      ),
    ).toBe(true);

    expect(mem[LEGACY_KEY]).toBeUndefined();
    expect(storedClaims().q1?.status).toBe("success");
  });

  test("a claim that still cannot fit fails closed instead of being granted", async () => {
    quotaChars = 50;
    const result = await S.claimExecutionAtomic("q2", {
      scopeKey: "arena:c:quota-test",
      functionName: "Read",
      callId: "2",
      contentSignature: "x",
    });
    expect(result.granted).toBe(false);
    expect(result.reason).toBe("claim_conflict");
    expect(mem[CLAIMS_KEY]).toBeUndefined();
  });

  test("a write error that is not a quota error leaves the legacy history alone", async () => {
    mem[LEGACY_KEY] = "{}";
    failNextWriteWith = new Error("SecurityError: storage is disabled");
    expect(await S.writeExecutionClaim("q3", claim("q3"))).toBe(false);
    expect(mem[LEGACY_KEY]).toBe("{}");
  });

  test("storeExecutedFunction reclaims space and retries when the legacy history hits the quota", async () => {
    quotaFailures[LEGACY_KEY] = 1;
    const params = { path: "a.txt" };
    const signature = S.generateContentSignature("Read", params);

    await S.storeExecutedFunction(
      "Read",
      "call-9",
      params,
      signature,
      "success",
    );

    const history = JSON.parse(mem[LEGACY_KEY] ?? "{}");
    const records = Object.values(history).flatMap((byKey) =>
      Object.values(byKey as Record<string, { callId: string }>),
    );
    expect(records.map((record) => record.callId)).toContain("call-9");
  });

  test("storeExecutionKeyMapping reclaims space and retries once the quota is hit", async () => {
    quotaFailures[KEY_MAP_KEY] = 1;
    S.storeExecutionKeyMapping("call-7", "sig-7", "exec-7");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(S.getExecutionKeyMapping("call-7", "sig-7")).toBe("exec-7");
  });
});

// ─── Retention ───────────────────────────────────────────────────────────────

describe("retention", () => {
  test("old terminal claims go; recent and in-flight ones stay", async () => {
    const now = Date.now();
    seedClaims([
      claim("old-1", { timestamp: now - 10 * DAY_MS }),
      claim("old-2", { status: "error", timestamp: now - 9 * DAY_MS }),
      claim("recent", { timestamp: now - DAY_MS }),
      claim("running-old", { status: "running", timestamp: now - 30 * DAY_MS }),
      claim("unknown-old", { status: "unknown", timestamp: now - 30 * DAY_MS }),
    ]);

    expect(await S.pruneExecutionStorage(now)).toBe(2);
    expect(Object.keys(storedClaims()).sort()).toEqual([
      "recent",
      "running-old",
      "unknown-old",
    ]);
  });

  test("the claim cap keeps the newest terminal claims", async () => {
    const now = Date.now();
    seedClaims(
      Array.from({ length: 505 }, (_, i) =>
        claim(`c-${i}`, { timestamp: now - 505 + i }),
      ),
    );

    expect(await S.pruneExecutionStorage(now)).toBe(5);

    const kept = storedClaims();
    expect(Object.keys(kept)).toHaveLength(500);
    expect(kept["c-0"]).toBeUndefined();
    expect(kept["c-504"]).toBeDefined();
  });

  test("key mappings that no longer back a claim are removed", async () => {
    const now = Date.now();
    const keep = claim("keep", { timestamp: now });
    const drop = claim("drop", { timestamp: now - 10 * DAY_MS });
    seedClaims([keep, drop]);
    mem[KEY_MAP_KEY] = JSON.stringify({
      [mappingKey(keep)]: "exec-keep",
      [mappingKey(drop)]: "exec-drop",
    });

    await S.pruneExecutionStorage(now);

    expect(JSON.parse(mem[KEY_MAP_KEY] ?? "{}")).toEqual({
      [mappingKey(keep)]: "exec-keep",
    });
  });

  test("legacy history older than the retention window is trimmed", async () => {
    const now = Date.now();
    const record = (callId: string, executedAt: number) => ({
      functionName: "Read",
      callId,
      contentSignature: "s",
      executedAt,
      params: {},
    });
    mem[LEGACY_KEY] = JSON.stringify({
      "https://arena.ai/c/a": {
        "Read:old:s": record("old", now - 10 * DAY_MS),
        "Read:new:s": record("new", now - 1_000),
      },
    });

    await S.pruneExecutionStorage(now);

    expect(
      Object.keys(JSON.parse(mem[LEGACY_KEY] ?? "{}")["https://arena.ai/c/a"]),
    ).toEqual(["Read:new:s"]);
  });

  test("a corrupt claims blob is left exactly as it is while the other stores are still reclaimed", async () => {
    const now = Date.now();
    mem[CLAIMS_KEY] = "{BROKEN";
    mem[LEGACY_KEY] = JSON.stringify({
      "https://arena.ai/c/a": {
        "Read:old:s": {
          functionName: "Read",
          callId: "old",
          contentSignature: "s",
          executedAt: now - 10 * DAY_MS,
          params: {},
        },
      },
    });

    expect(await S.pruneExecutionStorage(now)).toBe(0);

    // Resetting the blob to {} would make every claim check fail open.
    expect(mem[CLAIMS_KEY]).toBe("{BROKEN");
    expect(JSON.parse(mem[LEGACY_KEY] ?? "{}")).toEqual({});
  });

  test("aggressive mode holds the claims to the emergency budget and drops the legacy history", async () => {
    const now = Date.now();
    seedClaims([
      claim("running", { status: "running", timestamp: now - 20_000 }),
      ...Array.from({ length: 12 }, (_, i) =>
        claim(`t-${i}`, {
          timestamp: now - 10_000 + i,
          result: "r".repeat(45_000),
        }),
      ),
    ]);
    mem[LEGACY_KEY] = JSON.stringify({ "https://arena.ai/c/a": {} });

    await S.pruneExecutionStorage(now, { aggressive: true });

    expect((mem[CLAIMS_KEY] ?? "").length).toBeLessThanOrEqual(250_000);
    expect(storedClaims().running?.status).toBe("running");
    expect(mem[LEGACY_KEY]).toBeUndefined();
  });
});
