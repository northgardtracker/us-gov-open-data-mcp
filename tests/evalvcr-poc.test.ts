/**
 * Proof-of-concept offline replay test for us-gov-open-data-mcp using published evalvcr@0.6.0.
 *
 * Demonstrates real end-to-end offline replay without changing any production code:
 *   1. Records real keyless Treasury Fiscal Data tool call via createVCRFetch(), clears
 *      us-gov-open-data-mcp's disk+memory cache, then replays the exact same tool call
 *      strictly offline with a failing fetch stub (0 live network requests).
 *   2. Verifies pre-disk secret redaction when an API key query param / Authorization header
 *      is sent through createVCRFetch().
 *   3. Records & strictly replays real built stdio MCP server tool + resource calls via
 *      wrapMCPClient() against a dead client stub, and catches argument drift.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CassetteDriftError,
  type MCPClientLike,
  VCREngine,
  createVCRFetch,
  validateCassetteV1,
  wrapMCPClient,
} from "evalvcr";
import { clearCache as clearTreasuryCache } from "../src/apis/treasury/sdk.js";
import { callTool, records } from "./smoke/helpers.js";
import { connectStdio } from "./e2e/helpers.js";

const cassetteDir = mkdtempSync(join(tmpdir(), "usgov-evalvcr-poc-"));

afterAll(() => {
  rmSync(cassetteDir, { recursive: true, force: true });
});

describe("evalvcr offline replay PoC for us-gov-open-data-mcp", () => {
  it("records live Treasury tool call once, clears disk+memory cache, and replays the exact tool strictly offline", async () => {
    const cassettePath = join(cassetteDir, "treasury-debt-to-penny.cassette.json");
    const originalFetch = globalThis.fetch;

    // 1. Record once against the live keyless Treasury Fiscal Data API
    clearTreasuryCache();
    const recVcr = new VCREngine({
      name: "treasury-debt-to-penny",
      cassettePath,
      mode: "record",
    });
    let liveResult: Awaited<ReturnType<typeof callTool>>;
    try {
      globalThis.fetch = createVCRFetch(recVcr, originalFetch);
      liveResult = await callTool("treasury", "treasury_query_fiscal_data", {
        endpoint: "/v2/accounting/od/debt_to_penny",
        sort: "-record_date",
        page_size: 2,
      });
      await recVcr.close();
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(liveResult.summary).toMatch(/debt_to_penny/);
    expect(records(liveResult).length).toBe(2);

    const rawCassette = JSON.parse(readFileSync(cassettePath, "utf8"));
    expect(validateCassetteV1(rawCassette).valid).toBe(true);
    expect(rawCassette.interactions.length).toBe(1);

    // 2. Wipe Treasury's cache so callTool MUST hit globalThis.fetch, then replay strictly offline
    clearTreasuryCache();
    const deadFetch: typeof fetch = async () => {
      throw new Error("OFFLINE_REPLAY_VIOLATION: live network fetch must not run during replay");
    };
    const replayVcr = new VCREngine({
      name: "treasury-debt-to-penny",
      cassettePath,
      mode: "strict",
    });
    let replayedResult: Awaited<ReturnType<typeof callTool>>;
    try {
      globalThis.fetch = createVCRFetch(replayVcr, deadFetch);
      replayedResult = await callTool("treasury", "treasury_query_fiscal_data", {
        endpoint: "/v2/accounting/od/debt_to_penny",
        sort: "-record_date",
        page_size: 2,
      });
      await replayVcr.close();
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(replayedResult).toEqual(liveResult);
  }, 60_000);

  it("redacts synthetic query/header API keys before writing cassettes to disk", async () => {
    const cassettePath = join(cassetteDir, "keyed-redaction.cassette.json");
    const fakeFredKey = "fred_synthetic_test_token_9876543210abcdef";
    const mockBaseFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, series_id: "GDP" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const recVcr = new VCREngine({
      name: "keyed-redaction",
      cassettePath,
      mode: "record",
    });
    const vcrFetch = createVCRFetch(recVcr, mockBaseFetch);
    const resp = await vcrFetch(
      `https://api.stlouisfed.org/fred/series?series_id=GDP&api_key=${fakeFredKey}&file_type=json`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${fakeFredKey}` },
      },
    );
    expect(resp.status).toBe(200);
    await recVcr.close();

    const diskText = readFileSync(cassettePath, "utf8");
    expect(diskText).not.toContain(fakeFredKey);
    expect(diskText).toContain("[REDACTED");
  });

  it("records built stdio MCP server tool & resource calls once, replays offline against dead client, and catches argument drift", async () => {
    const cassettePath = join(cassetteDir, "stdio-mcp-tools.cassette.json");

    const session = await connectStdio();
    const recVcr = new VCREngine({
      name: "stdio-mcp-tools",
      cassettePath,
      mode: "record",
    });
    let recordedToolResult: unknown;
    let recordedResourceResult: unknown;
    try {
      const wrapped = wrapMCPClient(session.client as unknown as MCPClientLike, recVcr, {
        provider: "us-gov-open-data-mcp",
        target: "dist/server.js",
        transport: "stdio",
      });
      recordedToolResult = await wrapped.callTool?.({
        name: "treasury_search_datasets",
        arguments: { query: "debt" },
      });
      recordedResourceResult = await wrapped.readResource?.({
        uri: "govdata://congress/reference",
      });
      await recVcr.close();
    } finally {
      await session.close();
    }

    const deadClient: MCPClientLike = {
      callTool: async (_params) => {
        throw new Error("OFFLINE_REPLAY_VIOLATION: live callTool invoked");
      },
      readResource: async (_params) => {
        throw new Error("OFFLINE_REPLAY_VIOLATION: live readResource invoked");
      },
    };
    const replayVcr = new VCREngine({
      name: "stdio-mcp-tools",
      cassettePath,
      mode: "strict",
    });
    const replayedClient = wrapMCPClient(deadClient, replayVcr, {
      provider: "us-gov-open-data-mcp",
      target: "dist/server.js",
      transport: "stdio",
    });
    expect(
      await replayedClient.callTool?.({
        name: "treasury_search_datasets",
        arguments: { query: "debt" },
      }),
    ).toEqual(recordedToolResult);
    expect(
      await replayedClient.readResource?.({
        uri: "govdata://congress/reference",
      }),
    ).toEqual(recordedResourceResult);
    await replayVcr.close();

    const driftVcr = new VCREngine({
      name: "stdio-mcp-tools",
      cassettePath,
      mode: "strict",
    });
    const driftClient = wrapMCPClient(deadClient, driftVcr, {
      provider: "us-gov-open-data-mcp",
      target: "dist/server.js",
      transport: "stdio",
    });
    await expect(
      driftClient.callTool?.({
        name: "treasury_search_datasets",
        arguments: { query: "inflation" },
      }),
    ).rejects.toThrow(CassetteDriftError);
  }, 60_000);
});
