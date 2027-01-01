/*
 * Copyright Traceloop
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from "assert";

import { context, SpanStatusCode } from "@opentelemetry/api";
import { AsyncHooksContextManager } from "@opentelemetry/context-async-hooks";
import {
  NodeTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";

import type * as TogetherAIModule from "together-ai";

import { TogetherInstrumentation } from "../src/instrumentation";

import { Polly, setupMocha as setupPolly } from "@pollyjs/core";
import NodeHttpAdapter from "@pollyjs/adapter-node-http";
import FSPersister from "@pollyjs/persister-fs";
import { SpanAttributes } from "@traceloop/ai-semantic-conventions";
import { ATTR_ERROR_TYPE } from "@opentelemetry/semantic-conventions";
import {
  ATTR_GEN_AI_COMPLETION,
  ATTR_GEN_AI_PROMPT,
  ATTR_GEN_AI_USAGE_COMPLETION_TOKENS,
  ATTR_GEN_AI_USAGE_PROMPT_TOKENS,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
} from "@opentelemetry/semantic-conventions/incubating";

const memoryExporter = new InMemorySpanExporter();

Polly.register(NodeHttpAdapter);
Polly.register(FSPersister);

describe("Test Together instrumentation", async function () {
  const provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(memoryExporter)],
  });
  let instrumentation: TogetherInstrumentation;
  let contextManager: AsyncHooksContextManager;
  let together: TogetherAIModule.Together;

  setupPolly({
    adapters: ["node-http"],
    persister: "fs",
    recordIfMissing: process.env.RECORD_MODE === "NEW",
    recordFailedRequests: true,
    matchRequestsBy: {
      headers: false,
    },
  });

  before(async () => {
    if (process.env.RECORD_MODE !== "NEW") {
      process.env.TOGETHER_API_KEY = "test";
    }
    // span processor is already set up during provider initialization
    instrumentation = new TogetherInstrumentation({ enrichTokens: true });
    instrumentation.setTracerProvider(provider);

    const togetherModule: typeof TogetherAIModule = await import("together-ai");
    together = new togetherModule.Together();
  });

  beforeEach(function () {
    contextManager = new AsyncHooksContextManager().enable();
    context.setGlobalContextManager(contextManager);

    const { server } = this.polly as Polly;
    server.any().on("beforePersist", (_req, recording) => {
      recording.request.headers = recording.request.headers.filter(
        ({ name }: { name: string }) => name !== "authorization",
      );
      recording.response.headers = recording.response.headers.filter(
        ({ name }: { name: string }) => name !== "set-cookie",
      );
      recording.response.cookies = [];
    });
  });

  afterEach(async () => {
    memoryExporter.reset();
    context.disable();
  });

  it("should set attributes in span for function calling", async () => {
    const result = await together.chat.completions.create({
      model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
      messages: [
        { role: "user", content: "What's the weather like in Boston?" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_current_weather",
            description: "Get the current weather in a given location",
            parameters: {
              type: "object",
              properties: {
                location: {
                  type: "string",
                  description: "The city and state, e.g. San Francisco, CA",
                },
                unit: {
                  type: "string",
                  enum: ["celsius", "fahrenheit"],
                },
              },
              required: ["location"],
            },
          },
        },
      ],
      function_call: "auto",
    });

    const spans = memoryExporter.getFinishedSpans();

    const completionSpan = spans.find((span) => span.name === "together.chat");

    assert.ok(result);
    assert.ok(completionSpan);
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.role`],
      "user",
    );
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.content`],
      "What's the weather like in Boston?",
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${SpanAttributes.LLM_REQUEST_FUNCTIONS}.0.name`
      ],
      "get_current_weather",
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${SpanAttributes.LLM_REQUEST_FUNCTIONS}.0.description`
      ],
      "Get the current weather in a given location",
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${SpanAttributes.LLM_REQUEST_FUNCTIONS}.0.arguments`
      ],
      JSON.stringify({
        type: "object",
        properties: {
          location: {
            type: "string",
            description: "The city and state, e.g. San Francisco, CA",
          },
          unit: { type: "string", enum: ["celsius", "fahrenheit"] },
        },
        required: ["location"],
      }),
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${ATTR_GEN_AI_COMPLETION}.0.function_call.name`
      ],
      "get_current_weather",
    );
    assert.deepEqual(
      JSON.parse(
        completionSpan.attributes[
          `${ATTR_GEN_AI_COMPLETION}.0.function_call.arguments`
        ]! as string,
      ),
      { location: "Boston, MA" },
    );
    assert.ok(
      completionSpan.attributes[`${SpanAttributes.LLM_USAGE_TOTAL_TOKENS}`],
    );
    assert.equal(
      completionSpan.attributes[`${ATTR_GEN_AI_USAGE_PROMPT_TOKENS}`],
      333,
    );
    assert.ok(
      +completionSpan.attributes[`${ATTR_GEN_AI_USAGE_COMPLETION_TOKENS}`]! > 0,
    );
  });

  it("should set attributes in span for chat", async () => {
    try {
      const result = await together.chat.completions.create({
        messages: [
          { role: "user", content: "Tell me a joke about OpenTelemetry" },
        ],
        model: "Qwen/Qwen2.5-72B-Instruct-Turbo",
      });

      const spans = memoryExporter.getFinishedSpans();

      const completionSpan = spans.find(
        (span) => span.name === "together.chat",
      );

      assert.ok(result);
      assert.ok(completionSpan);
      assert.strictEqual(completionSpan.status.code, SpanStatusCode.OK);
      assert.strictEqual(
        completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.role`],
        "user",
      );
      assert.strictEqual(
        completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.content`],
        "Tell me a joke about OpenTelemetry",
      );
      assert.ok(
        completionSpan.attributes[`${SpanAttributes.LLM_USAGE_TOTAL_TOKENS}`],
      );
      assert.equal(
        completionSpan.attributes[`${ATTR_GEN_AI_USAGE_PROMPT_TOKENS}`],
        37,
      );
      assert.ok(
        +completionSpan.attributes[`${ATTR_GEN_AI_USAGE_COMPLETION_TOKENS}`]! >
          0,
      );
    } catch (error) {
      console.error("Error in test:", error);
      throw error;
    }
  });

  it("should set attributes in span for streaming chat", async () => {
    try {
      const stream = await together.chat.completions.create({
        messages: [
          { role: "user", content: "Tell me a joke about OpenTelemetry" },
        ],
        model: "Qwen/Qwen2.5-72B-Instruct-Turbo",
        stream: true,
      });

      let result = "";

      for await (const chunk of stream) {
        result += chunk.choices[0]?.delta?.content || "";
      }

      const spans = memoryExporter.getFinishedSpans();

      const completionSpan = spans.find(
        (span) => span.name === "together.chat",
      );

      assert.ok(result);
      assert.ok(completionSpan);
      assert.strictEqual(
        completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.role`],
        "user",
      );
      assert.strictEqual(
        completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.content`],
        "Tell me a joke about OpenTelemetry",
      );
      assert.strictEqual(
        completionSpan.attributes[`${ATTR_GEN_AI_COMPLETION}.0.content`],
        result,
      );
      assert.ok(
        completionSpan.attributes[`${SpanAttributes.LLM_USAGE_TOTAL_TOKENS}`],
      );
      assert.equal(
        completionSpan.attributes[`${ATTR_GEN_AI_USAGE_PROMPT_TOKENS}`],
        37,
      );
      assert.ok(
        +completionSpan.attributes[`${ATTR_GEN_AI_USAGE_COMPLETION_TOKENS}`]! >
          0,
      );
    } catch (error) {
      console.error("Error in streaming test:", error);
      throw error;
    }
  });

  it("should set attributes in span for completion", async () => {
    const result = await together.completions.create({
      prompt: "Tell me a joke about OpenTelemetry",
      model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
    });

    const spans = memoryExporter.getFinishedSpans();

    const completionSpan = spans.find(
      (span) => span.name === "together.completion",
    );

    assert.ok(result);
    assert.ok(completionSpan);
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.role`],
      "user",
    );
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.content`],
      "Tell me a joke about OpenTelemetry",
    );
    assert.ok(
      completionSpan.attributes[`${SpanAttributes.LLM_USAGE_TOTAL_TOKENS}`],
    );
    assert.ok(
      +completionSpan.attributes[`${ATTR_GEN_AI_USAGE_COMPLETION_TOKENS}`]! > 0,
    );
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_COMPLETION}.0.role`],
      "assistant",
    );
    assert.ok(
      typeof completionSpan.attributes[
        `${ATTR_GEN_AI_COMPLETION}.0.content`
      ] === "string" &&
        (
          completionSpan.attributes[
            `${ATTR_GEN_AI_COMPLETION}.0.content`
          ] as string
        ).length > 0,
    );
  });

  it("should set attributes in span for streaming completion", async () => {
    const stream = await together.completions.create({
      prompt: "Tell me a joke about OpenTelemetry",
      model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
      stream: true,
    });

    let result = "";
    let chunkCount = 0;

    for await (const chunk of stream) {
      chunkCount++;

      result += chunk.choices[0]?.text || "";
    }

    const spans = memoryExporter.getFinishedSpans();

    const completionSpan = spans.find(
      (span) => span.name === "together.completion",
    );

    assert.ok(result, "Result should not be empty");
    assert.ok(completionSpan, "Completion span should exist");
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.role`],
      "user",
      "Prompt role should be 'user'",
    );
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.content`],
      "Tell me a joke about OpenTelemetry",
      "Prompt content should match input",
    );
    assert.ok(
      completionSpan.attributes[`${SpanAttributes.LLM_USAGE_TOTAL_TOKENS}`],
      "Total tokens should be set",
    );
    assert.ok(
      +completionSpan.attributes[`${ATTR_GEN_AI_USAGE_COMPLETION_TOKENS}`]! > 0,
      "Completion tokens should be greater than 0",
    );
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_COMPLETION}.0.role`],
      "assistant",
      "Completion role should be 'assistant'",
    );
    assert.ok(
      typeof completionSpan.attributes[
        `${ATTR_GEN_AI_COMPLETION}.0.content`
      ] === "string" &&
        (
          completionSpan.attributes[
            `${ATTR_GEN_AI_COMPLETION}.0.content`
          ] as string
        ).length > 0,
      "Completion content should not be empty",
    );
  });

  it("should set attributes in span for tool calling", async () => {
    const result = await together.chat.completions.create({
      model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
      messages: [
        { role: "user", content: "What's the weather like in Boston?" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_current_weather",
            description: "Get the current weather in a given location",
            parameters: {
              type: "object",
              properties: {
                location: {
                  type: "string",
                  description: "The city and state, e.g. San Francisco, CA",
                },
                unit: {
                  type: "string",
                  enum: ["celsius", "fahrenheit"],
                },
              },
              required: ["location"],
            },
          },
        },
      ],
    });

    const spans = memoryExporter.getFinishedSpans();
    const completionSpan = spans.find((span) => span.name === "together.chat");

    assert.ok(result);
    assert.ok(completionSpan);
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.role`],
      "user",
    );
    assert.strictEqual(
      completionSpan.attributes[`${ATTR_GEN_AI_PROMPT}.0.content`],
      "What's the weather like in Boston?",
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${SpanAttributes.LLM_REQUEST_FUNCTIONS}.0.name`
      ],
      "get_current_weather",
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${SpanAttributes.LLM_REQUEST_FUNCTIONS}.0.description`
      ],
      "Get the current weather in a given location",
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${SpanAttributes.LLM_REQUEST_FUNCTIONS}.0.arguments`
      ],
      JSON.stringify({
        type: "object",
        properties: {
          location: {
            type: "string",
            description: "The city and state, e.g. San Francisco, CA",
          },
          unit: { type: "string", enum: ["celsius", "fahrenheit"] },
        },
        required: ["location"],
      }),
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${ATTR_GEN_AI_COMPLETION}.0.function_call.name`
      ],
      "get_current_weather",
    );
    assert.deepEqual(
      JSON.parse(
        completionSpan.attributes[
          `${ATTR_GEN_AI_COMPLETION}.0.function_call.arguments`
        ]! as string,
      ),
      { location: "Boston, MA" },
    );
    assert.ok(
      completionSpan.attributes[`${SpanAttributes.LLM_USAGE_TOTAL_TOKENS}`],
    );
    assert.equal(
      completionSpan.attributes[`${ATTR_GEN_AI_USAGE_PROMPT_TOKENS}`],
      333,
    );
    assert.ok(
      +completionSpan.attributes[`${ATTR_GEN_AI_USAGE_COMPLETION_TOKENS}`]! > 0,
    );
  });

  it("should set function_call attributes in span for stream completion when multiple tools called", async () => {
    const stream = await together.chat.completions.create({
      model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
      messages: [
        {
          role: "user",
          content:
            "What's the weather today in Boston and what will the weather be tomorrow in Chicago?",
        },
      ],
      stream: true,
      tools: [
        {
          type: "function",
          function: {
            name: "get_current_weather",
            description: "Get the current weather in a given location",
            parameters: {
              type: "object",
              properties: {
                location: {
                  type: "string",
                  description: "The city and state, e.g. San Francisco, CA",
                },
                unit: {
                  type: "string",
                  enum: ["celsius", "fahrenheit"],
                },
              },
              required: ["location"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "get_tomorrow_weather",
            description: "Get tomorrow's weather in a given location",
            parameters: {
              type: "object",
              properties: {
                location: {
                  type: "string",
                  description: "The city and state, e.g. San Francisco, CA",
                },
                unit: {
                  type: "string",
                  enum: ["celsius", "fahrenheit"],
                },
              },
              required: ["location"],
            },
          },
        },
      ],
    });

    let result = "";
    for await (const chunk of stream) {
      result += chunk.choices[0]?.delta?.content || "";
    }

    const spans = memoryExporter.getFinishedSpans();
    const completionSpan = spans.find((span) => span.name === "together.chat");

    assert.strictEqual(result, "");
    assert.ok(completionSpan);
    assert.strictEqual(
      completionSpan.attributes[
        `${ATTR_GEN_AI_COMPLETION}.0.tool_calls.0.name`
      ],
      "get_current_weather",
    );
    assert.deepEqual(
      JSON.parse(
        completionSpan.attributes[
          `${ATTR_GEN_AI_COMPLETION}.0.tool_calls.0.arguments`
        ]! as string,
      ),
      { location: "Boston, MA", unit: "fahrenheit" },
    );
    assert.strictEqual(
      completionSpan.attributes[
        `${ATTR_GEN_AI_COMPLETION}.0.tool_calls.1.name`
      ],
      "get_tomorrow_weather",
    );
    assert.deepEqual(
      JSON.parse(
        completionSpan.attributes[
          `${ATTR_GEN_AI_COMPLETION}.0.tool_calls.1.arguments`
        ]! as string,
      ),
      { location: "Chicago, IL", unit: "fahrenheit" },
    );
  });

  it("should set cache read input tokens in span when cached_tokens is present", async function () {
    const { server } = this.polly as Polly;
    server
      .post("https://api.together.xyz/v1/chat/completions")
      .intercept((_req, res) => {
        res.status(200).json({
          id: "together-cache-test-001",
          object: "chat.completion",
          created: 1700000000,
          model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "North, South, East, West.",
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 8,
            total_tokens: 28,
            cached_tokens: 12,
          },
        });
      });

    await together.chat.completions.create({
      model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
      messages: [
        { role: "user", content: "What are the 4 cardinal directions?" },
      ],
    });

    const spans = memoryExporter.getFinishedSpans();
    const span = spans.find((s) => s.name === "together.chat");

    assert.ok(span);
    assert.strictEqual(span.attributes[ATTR_GEN_AI_USAGE_PROMPT_TOKENS], 20);
    assert.strictEqual(span.attributes[ATTR_GEN_AI_USAGE_COMPLETION_TOKENS], 8);
    assert.strictEqual(
      span.attributes[ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS],
      12,
    );
  });

  describe("API errors", () => {
    let failingClient: TogetherAIModule.Together;

    beforeEach(async () => {
      const togetherModule: typeof TogetherAIModule = await import(
        "together-ai"
      );
      failingClient = new togetherModule.Together({
        apiKey: "sk-invalid-key-for-recordings",
        maxRetries: 0,
      });
    });

    const assertErrorSpan = (name: string) => {
      const spans = memoryExporter.getFinishedSpans();
      assert.strictEqual(spans.length, 1);
      const span = spans[0];
      assert.strictEqual(span.name, name);
      assert.strictEqual(span.status.code, SpanStatusCode.ERROR);
      assert.ok(span.status.message);
      assert.strictEqual(
        span.attributes[ATTR_ERROR_TYPE],
        "AuthenticationError",
      );
      assert.ok(span.events.some((e) => e.name === "exception"));
    };

    const withUnhandledRejections = async (run: () => Promise<void>) => {
      const seen: unknown[] = [];
      const saved = process.listeners("unhandledRejection");
      process.removeAllListeners("unhandledRejection");
      process.on("unhandledRejection", (reason) => seen.push(reason));
      try {
        await run();
        for (let i = 0; i < 50 && seen.length === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        process.removeAllListeners("unhandledRejection");
        saved.forEach((listener) => process.on("unhandledRejection", listener));
      }
      return seen;
    };

    it("should end a chat span with error status when the request fails", async () => {
      await assert.rejects(
        failingClient.chat.completions.create({
          model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
          messages: [{ role: "user", content: "Hello" }],
        }),
        (e: { status?: number }) => e.status === 401,
      );

      assertErrorSpan("together.chat");
    });

    it("should end a completion span with error status when the request fails", async () => {
      await assert.rejects(
        failingClient.completions.create({
          model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
          prompt: "Hello",
        }),
        (e: { status?: number }) => e.status === 401,
      );

      assertErrorSpan("together.completion");
    });

    it("should end a streaming chat span with error status when the request fails", async () => {
      await assert.rejects(
        (async () => {
          const stream = await failingClient.chat.completions.create({
            model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
            messages: [{ role: "user", content: "Hello" }],
            stream: true,
          });
          const chunks = [];
          for await (const chunk of stream) {
            chunks.push(chunk);
          }
        })(),
        (e: { status?: number }) => e.status === 401,
      );

      assertErrorSpan("together.chat");
    });

    it("should end a streaming completion span with error status when the request fails", async () => {
      await assert.rejects(
        (async () => {
          const stream = await failingClient.completions.create({
            model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
            prompt: "Hello",
            stream: true,
          });
          const chunks = [];
          for await (const chunk of stream) {
            chunks.push(chunk);
          }
        })(),
        (e: { status?: number }) => e.status === 401,
      );

      assertErrorSpan("together.completion");
    });

    it("should raise an unhandled rejection when a failing call is never awaited", async () => {
      const seen = await withUnhandledRejections(async () => {
        failingClient.chat.completions.create({
          model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
          messages: [{ role: "user", content: "Hello unhandled" }],
        });
      });

      assert.strictEqual(seen.length, 1);
    });

    it("should not raise an unhandled rejection when the caller handles the failure", async () => {
      const seen = await withUnhandledRejections(async () => {
        await failingClient.chat.completions
          .create({
            model: "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
            messages: [{ role: "user", content: "Hello handled" }],
          })
          .catch(() => undefined);
      });

      assert.strictEqual(seen.length, 0);
      assertErrorSpan("together.chat");
    });
  });
});
