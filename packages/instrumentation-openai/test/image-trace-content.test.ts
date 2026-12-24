import * as assert from "assert";

import { context } from "@opentelemetry/api";
import { AsyncHooksContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import { CONTEXT_KEY_ALLOW_TRACE_CONTENT } from "@traceloop/ai-semantic-conventions";
import OpenAI, { toFile } from "openai";

import { OpenAIInstrumentation } from "../src/instrumentation";

describe("Image API content tracing", () => {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const uploads: string[] = [];
  let instrumentation: OpenAIInstrumentation;
  let contextManager: AsyncHooksContextManager;
  let openai: OpenAI;

  const instrument = (traceContent?: boolean, manually = true) => {
    instrumentation = new OpenAIInstrumentation({
      traceContent,
      enrichTokens: true,
      uploadBase64Image: async (_traceId, _spanId, filename) => {
        uploads.push(filename);
        return "https://example.test/SECRET-upload.png";
      },
    });
    instrumentation.setTracerProvider(provider);
    if (manually) {
      instrumentation.manuallyInstrument(OpenAI);
    } else {
      // What the module hook calls when openai is loaded.
      (instrumentation as any).patch({ OpenAI });
    }
  };

  const callAll = async () => {
    const image = await toFile(Buffer.from("x"), "a.png", {
      type: "image/png",
    });
    await openai.images.generate({
      model: "dall-e-3",
      prompt: "SECRET prompt",
    });
    await openai.images.edit({
      model: "gpt-image-1",
      image,
      prompt: "SECRET prompt",
    });
    await openai.images.createVariation({ model: "dall-e-2", image });
    return exporter.getFinishedSpans();
  };

  beforeEach(() => {
    contextManager = new AsyncHooksContextManager().enable();
    context.setGlobalContextManager(contextManager);
    openai = new OpenAI({
      apiKey: "test",
      fetch: async () =>
        new Response(
          JSON.stringify({
            created: 0,
            data: [{ b64_json: "eA==", revised_prompt: "SECRET revised" }],
          }),
          { headers: { "content-type": "application/json" } },
        ),
    });
  });

  afterEach(() => {
    instrumentation.disable();
    context.disable();
    exporter.reset();
    uploads.length = 0;
  });

  for (const manually of [true, false]) {
    it(`should not record or upload content when traceContent is false (${manually ? "manual" : "automatic"} instrumentation)`, async () => {
      instrument(false, manually);

      const spans = await callAll();

      assert.strictEqual(spans.length, 3);
      for (const span of spans) {
        assert.ok(
          !JSON.stringify(span.attributes).includes("SECRET"),
          `${span.name}: ${JSON.stringify(span.attributes)}`,
        );
        // Metadata that is not content is still there.
        assert.ok(span.attributes["gen_ai.request.model"]);
        assert.ok(span.attributes["gen_ai.usage.output_tokens"]);
      }
      assert.deepStrictEqual(uploads, []);
    });
  }

  it("should let the context override traceContent", async () => {
    instrument(true);

    const spans = await context.with(
      context.active().setValue(CONTEXT_KEY_ALLOW_TRACE_CONTENT, false),
      callAll,
    );

    assert.strictEqual(spans.length, 3);
    for (const span of spans) {
      assert.ok(!JSON.stringify(span.attributes).includes("SECRET"));
    }
    assert.deepStrictEqual(uploads, []);
  });

  it("should record and upload content by default", async () => {
    instrument();

    const spans = await callAll();

    assert.strictEqual(spans.length, 3);
    for (const span of spans) {
      assert.ok(JSON.stringify(span.attributes).includes("SECRET"));
    }
    assert.strictEqual(uploads.length, 3); // the image each call returned
  });
});
