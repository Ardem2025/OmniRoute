import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// #20092 + Variant C: post-tool continuations arm the flush empty-turn retry only
// when opted in via `FLUSH_EMPTY_RETRY_ON_TOOL_CALLS=true` (or global
// `FLUSH_EMPTY_RETRY_ENABLED=true`). Default off preserves incremental streaming
// (including reasoning/thought chunks) on post-tool turns.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-post-tool-empty-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.REQUIRE_API_KEY = "false";
process.env.DASHBOARD_PASSWORD = "";
process.env.INITIAL_PASSWORD = "";
delete process.env.JWT_SECRET;
if (!process.env.API_KEY_SECRET) {
  process.env.API_KEY_SECRET = `test-post-tool-empty-${Date.now()}`;
}
process.env.STREAM_READINESS_TIMEOUT_MS = "1000";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");
const { handleChat } = await import("../../src/sse/handlers/chat.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { clearInflight } = await import("../../open-sse/services/requestDedup.ts");
const { resetAllCircuitBreakers } = await import("../../src/shared/utils/circuitBreaker.ts");
const { runEmptyTurnRetryLoop } =
  await import("../../open-sse/handlers/chatCore/emptyTurnRetryLoop.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { requestFollowsToolCalls } = await import("../../open-sse/utils/emptyTurnRetry.ts");

const originalFetch = globalThis.fetch;

const FLAG = "FLUSH_EMPTY_RETRY_ENABLED";
const TOOL_CALLS_FLAG = "FLUSH_EMPTY_RETRY_ON_TOOL_CALLS";
const ORIGINAL_FLAG = process.env[FLAG];
const ORIGINAL_TOOL_CALLS_FLAG = process.env[TOOL_CALLS_FLAG];

function setFlag(enabled: boolean) {
  if (enabled) process.env[FLAG] = "true";
  else delete process.env[FLAG];
}

function setToolCallsFlag(enabled: boolean) {
  if (enabled) process.env[TOOL_CALLS_FLAG] = "true";
  else delete process.env[TOOL_CALLS_FLAG];
}

async function resetStorage() {
  clearInflight();
  await callLogs.waitForCallLogSaves(20_000);
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  resetAllCircuitBreakers();
  initTranslators();
}

async function seedGroq(name: string, apiKey: string) {
  const row = (await providersDb.createProviderConnection({
    provider: "groq",
    authType: "apikey",
    name,
    apiKey,
    isActive: true,
    testStatus: "active",
  })) as { id: string };
  return { id: row.id, apiKey };
}

// Direct openai→openai turn that ends with no usable content: a finish frame
// and nothing else — the mute post-tool continuation shape.
function muteTurnStreamResponse(): Response {
  return new Response(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n` + `data: [DONE]\n\n`,
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

function contentStreamResponse(text: string): Response {
  return new Response(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { role: "assistant", content: text } }],
    })}\n\n` +
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n` +
      `data: [DONE]\n\n`,
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

// A post-tool continuation: the client resubmits the conversation with the
// tool result appended after the assistant's tool_calls turn.
function postToolStreamRequest() {
  const nonce = `post-tool-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({
      model: "groq/openai/gpt-oss-20b",
      messages: [
        { role: "user", content: `What is the weather? ${nonce}` },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
      ],
      max_tokens: 64,
      stream: true,
      temperature: 0,
    }),
  });
}

function stubFetch(dispatches: string[], handler: (auth: string, callIndex: number) => Response) {
  globalThis.fetch = (async (_url: unknown, init: { headers?: unknown }) => {
    const headers = new Headers((init?.headers ?? {}) as HeadersInit);
    const auth = headers.get("authorization") ?? "";
    const callIndex = dispatches.length;
    dispatches.push(auth);
    return handler(auth, callIndex);
  }) as typeof fetch;
}

test.beforeEach(async () => {
  globalThis.fetch = originalFetch;
  setFlag(false);
  setToolCallsFlag(false);
  await resetStorage();
});

test.afterEach(async () => {
  await new Promise((r) => setTimeout(r, 50));
  globalThis.fetch = originalFetch;
  if (ORIGINAL_FLAG === undefined) delete process.env[FLAG];
  else process.env[FLAG] = ORIGINAL_FLAG;
  if (ORIGINAL_TOOL_CALLS_FLAG === undefined) delete process.env[TOOL_CALLS_FLAG];
  else process.env[TOOL_CALLS_FLAG] = ORIGINAL_TOOL_CALLS_FLAG;
  await resetStorage();
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  await callLogs.closeCallLogSaves();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("requestFollowsToolCalls detects tool results across client formats", () => {
  assert.equal(requestFollowsToolCalls(null), false);
  assert.equal(requestFollowsToolCalls({}), false);
  assert.equal(requestFollowsToolCalls({ messages: [{ role: "user", content: "hi" }] }), false);
  assert.equal(
    requestFollowsToolCalls({
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "c1" }] },
        { role: "user", content: "not a result" },
      ],
    }),
    false,
    "issued tool_calls without submitted results is not a post-tool turn"
  );
  // OpenAI: role tool (and legacy function)
  assert.equal(requestFollowsToolCalls({ messages: [{ role: "tool", content: "x" }] }), true);
  assert.equal(
    requestFollowsToolCalls({ messages: [{ role: "function", name: "f", content: "x" }] }),
    true
  );
  // Claude: tool_result content block
  assert.equal(
    requestFollowsToolCalls({
      messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "u1" }] }],
    }),
    true
  );
  // Responses: function_call_output input item
  assert.equal(
    requestFollowsToolCalls({ input: [{ type: "function_call_output", call_id: "c1" }] }),
    true
  );
  // Gemini: functionResponse part
  assert.equal(
    requestFollowsToolCalls({
      contents: [{ role: "user", parts: [{ functionResponse: { name: "f" } }] }],
    }),
    true
  );
});

test("requestFollowsToolCalls only counts tool results after the latest assistant turn", () => {
  // A completed tool exchange followed by the assistant's answer and a new user
  // turn is an ordinary follow-up: it must keep incremental streaming.
  assert.equal(
    requestFollowsToolCalls({
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1" }] },
        { role: "tool", tool_call_id: "c1", content: "sunny" },
        { role: "assistant", content: "It is sunny." },
        { role: "user", content: "thanks, and tomorrow?" },
      ],
    }),
    false,
    "OpenAI: an earlier tool exchange must not arm a later turn"
  );
  assert.equal(
    requestFollowsToolCalls({
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "w", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "sunny" }] },
        { role: "assistant", content: [{ type: "text", text: "It is sunny." }] },
        { role: "user", content: "and tomorrow?" },
      ],
    }),
    false,
    "Claude: an earlier tool exchange must not arm a later turn"
  );
  assert.equal(
    requestFollowsToolCalls({
      input: [
        { role: "user", content: "weather?" },
        { type: "function_call", call_id: "c1", name: "w", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "sunny" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Sunny." }] },
        { role: "user", content: "and tomorrow?" },
      ],
    }),
    false,
    "Responses: an earlier tool exchange must not arm a later turn"
  );
  assert.equal(
    requestFollowsToolCalls({
      contents: [
        { role: "user", parts: [{ text: "weather?" }] },
        { role: "model", parts: [{ functionCall: { name: "w", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "w", response: {} } }] },
        { role: "model", parts: [{ text: "Sunny." }] },
        { role: "user", parts: [{ text: "and tomorrow?" }] },
      ],
    }),
    false,
    "Gemini: an earlier tool exchange must not arm a later turn"
  );
  // A continuation may append a user/system message after the tool results; it
  // is still a post-tool turn.
  assert.equal(
    requestFollowsToolCalls({
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1" }] },
        { role: "tool", tool_call_id: "c1", content: "sunny" },
        { role: "user", content: "keep going" },
      ],
    }),
    true,
    "OpenAI: tool results followed by an appended message still arm the retry"
  );
  assert.equal(
    requestFollowsToolCalls({
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "w", input: {} }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "u1", content: "sunny" },
            { type: "text", text: "keep going" },
          ],
        },
      ],
    }),
    true,
    "Claude: a tool_result after the latest assistant turn arms the retry"
  );
  assert.equal(
    requestFollowsToolCalls({
      input: [
        { type: "function_call", call_id: "c1", name: "w", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "sunny" },
        { role: "system", content: "be brief" },
      ],
    }),
    true,
    "Responses: tool output followed by an appended message still arms the retry"
  );
  assert.equal(
    requestFollowsToolCalls({
      contents: [
        { role: "model", parts: [{ functionCall: { name: "w", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "w", response: {} } }] },
        { role: "user", parts: [{ text: "keep going" }] },
      ],
    }),
    true,
    "Gemini: functionResponse after the latest model turn arms the retry"
  );
});

function nonToolStreamRequest() {
  const nonce = `non-tool-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({
      model: "groq/openai/gpt-oss-20b",
      messages: [{ role: "user", content: `Hello ${nonce}` }],
      max_tokens: 64,
      stream: true,
      temperature: 0,
    }),
  });
}

test("default off: a post-tool continuation does not retry a mute turn and streams incrementally", async () => {
  await seedGroq("post-tool-default-a", "sk-post-tool-default-a");
  await seedGroq("post-tool-default-b", "sk-post-tool-default-b");
  const dispatches: string[] = [];
  stubFetch(dispatches, (_auth, callIndex) =>
    callIndex === 0 ? muteTurnStreamResponse() : contentStreamResponse("should-not-retry")
  );
  const response = await handleChat(postToolStreamRequest());
  const bodyText = await response.text().catch(() => "");
  assert.equal(
    dispatches.length,
    1,
    `default off must not retry post-tool continuation, got ${dispatches.length}`
  );
  assert.doesNotMatch(bodyText, /should-not-retry/);

  // Incremental streaming check: first reasoning chunk arrives before delayed tail.
  const encoder = new TextEncoder();
  let releaseTail!: () => void;
  const tailGate = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  const delayedStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "step-1" } }],
          })}\n\n`
        )
      );
      await tailGate;
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: "final-answer" } }],
          })}\n\n` +
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n` +
            `data: [DONE]\n\n`
        )
      );
      controller.close();
    },
  });
  const streamDispatches: string[] = [];
  stubFetch(
    streamDispatches,
    () => new Response(delayedStream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  );
  const streamResp = await handleChat(postToolStreamRequest());
  const reader = streamResp.body!.getReader();
  const firstRead = await Promise.race([
    reader.read(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for incremental reasoning chunk")), 1000)
    ),
  ]);
  const firstText = new TextDecoder().decode(firstRead.value);
  assert.match(firstText, /step-1/, "first reasoning chunk must stream before tail completes");
  releaseTail();
  let rest = firstText;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    rest += new TextDecoder().decode(next.value);
  }
  assert.match(rest, /final-answer/);
  assert.equal(streamDispatches.length, 1);
});

test("opt-in FLUSH_EMPTY_RETRY_ON_TOOL_CALLS=true: retries mute post-tool turn only", async () => {
  setToolCallsFlag(true);
  await seedGroq("post-tool-optin-a", "sk-post-tool-optin-a");
  await seedGroq("post-tool-optin-b", "sk-post-tool-optin-b");

  const postToolDispatches: string[] = [];
  stubFetch(postToolDispatches, (_auth, callIndex) =>
    callIndex === 0 ? muteTurnStreamResponse() : contentStreamResponse("served-after-retry")
  );
  const postToolResp = await handleChat(postToolStreamRequest());
  const postToolText = await postToolResp.text().catch(() => "");
  assert.equal(
    postToolDispatches.length,
    2,
    `opt-in post-tool continuation must retry the mute turn, got ${postToolDispatches.length}`
  );
  assert.match(postToolText, /served-after-retry/, "client must receive the retry content");

  const nonToolDispatches: string[] = [];
  stubFetch(nonToolDispatches, (_auth, callIndex) =>
    callIndex === 0 ? muteTurnStreamResponse() : contentStreamResponse("should-not-retry")
  );
  const nonToolResp = await handleChat(nonToolStreamRequest());
  const nonToolText = await nonToolResp.text().catch(() => "");
  assert.equal(
    nonToolDispatches.length,
    1,
    `non-post-tool turn must not retry when only FLUSH_EMPTY_RETRY_ON_TOOL_CALLS=true, got ${nonToolDispatches.length}`
  );
  assert.doesNotMatch(nonToolText, /should-not-retry/);
});

test("runEmptyTurnRetryLoop early-pass works across openai, claude, and openai-responses client formats", async () => {
  const encoder = new TextEncoder();
  for (const clientResponseFormat of [
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    FORMATS.OPENAI_RESPONSES,
  ] as const) {
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    const upstreamStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ text: "thinking...", thought: true }] } }],
            })}\n\n`
          )
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ text: "FirstToken " }] } }],
            })}\n\n`
          )
        );
        await tailGate;
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ text: "TailAfterPause" }] }, finishReason: "STOP" }],
            })}\n\ndata: [DONE]\n\n`
          )
        );
        controller.close();
      },
    });
    const logs: Array<{ level: string; tag: string; line: string }> = [];
    let retries = 0;
    const result = await Promise.race([
      runEmptyTurnRetryLoop({
        providerResponse: new Response(upstreamStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
        credentials: { connectionId: "conn-1" },
        provider: "antigravity",
        currentModel: "gemini-2.5-pro",
        model: "gemini-2.5-pro",
        targetFormat: FORMATS.ANTIGRAVITY,
        clientResponseFormat,
        isAborted: () => false,
        timeoutMs: 2000,
        maxTimeoutMs: 5000,
        maxRetries: 1,
        translatedBody: {},
        finalBody: {},
        providerUrl: "https://example.test",
        providerHeaders: {},
        correlationId: "corr-1",
        traceId: "trace-1",
        log: {
          info: (tag: string, line: string) => logs.push({ level: "info", tag, line }),
          warn: (tag: string, line: string) => logs.push({ level: "warn", tag, line }),
        },
        getProviderCredentials: async () => ({ connectionId: "conn-2" }),
        executeProviderRequest: async () => {
          retries += 1;
          return { response: new Response("", { status: 500 }) };
        },
        noteOutcome: () => {},
        logTargetRequest: () => {},
        captureBody: (b: unknown) => b,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`early-pass timed out for ${clientResponseFormat}`)), 1000)
      ),
    ]);
    releaseTail();
    assert.equal(result.adopted, false, `${clientResponseFormat}: early-pass must not retry`);
    assert.equal(retries, 0, `${clientResponseFormat}: zero retries on early-pass`);
    assert.ok(
      logs.some(
        (entry) =>
          entry.tag === "FLUSH_EMPTY_RETRY" &&
          entry.line.includes("verdict=pass") &&
          entry.line.includes("turn already carries usable content")
      ),
      `${clientResponseFormat}: expected early-pass verdict log`
    );
    await result.providerResponse.body?.cancel().catch(() => {});
  }
});

test("runEmptyTurnRetryLoop retries thought-only empty 200 turn (openai) and zero-chunk empty 200 turn (claude)", async () => {
  const thoughtOnly =
    `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: "only thinking", thought: true }] } }],
    })}\n\n` +
    `data: ${JSON.stringify({
      candidates: [{ finishReason: "STOP" }],
    })}\n\ndata: [DONE]\n\n`;
  const zeroChunk =
    `data: ${JSON.stringify({ candidates: [] })}\n\n` +
    `data: ${JSON.stringify({ candidates: [] })}\n\ndata: [DONE]\n\n`;
  const validReply =
    `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: "recovered-answer" }] }, finishReason: "STOP" }],
    })}\n\ndata: [DONE]\n\n`;

  const cases = [
    { clientResponseFormat: FORMATS.OPENAI, emptyBody: thoughtOnly },
    { clientResponseFormat: FORMATS.CLAUDE, emptyBody: zeroChunk },
  ] as const;

  for (const { clientResponseFormat, emptyBody } of cases) {
    let retries = 0;
    const result = await runEmptyTurnRetryLoop({
      providerResponse: new Response(emptyBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
      credentials: { connectionId: "conn-1" },
      provider: "antigravity",
      currentModel: "gemini-2.5-pro",
      model: "gemini-2.5-pro",
      targetFormat: FORMATS.ANTIGRAVITY,
      clientResponseFormat,
      isAborted: () => false,
      timeoutMs: 0,
      maxTimeoutMs: 0,
      maxRetries: 1,
      translatedBody: {},
      finalBody: {},
      providerUrl: "https://example.test",
      providerHeaders: {},
      correlationId: "corr-2",
      traceId: "trace-2",
      log: null,
      getProviderCredentials: async () => ({ connectionId: "conn-2" }),
      executeProviderRequest: async () => {
        retries += 1;
        return {
          response: new Response(validReply, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        };
      },
      noteOutcome: () => {},
      logTargetRequest: () => {},
      captureBody: (b: unknown) => b,
    });
    assert.equal(retries, 1, `${clientResponseFormat}: expected 1 retry`);
    assert.equal(result.adopted, true, `${clientResponseFormat}: expected adopted retry`);
    const text = await result.providerResponse.text();
    assert.match(text, /recovered-answer/);
  }
});
