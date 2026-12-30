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
import {
  InMemorySpanExporter,
  NodeTracerProvider,
} from "@opentelemetry/sdk-trace-node";
import { createSpanProcessor } from "../src/lib/tracing/span-processor";
import { dependencies } from "../package.json";

const exportedSpanCount = (tracerName: string): number => {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({
    spanProcessors: [createSpanProcessor({ exporter, disableBatch: true })],
  });
  provider.getTracer(tracerName).startSpan("test").end();
  return exporter.getFinishedSpans().length;
};

describe("createSpanProcessor", () => {
  // Every instrumentation the SDK depends on, so a new one that isn't in the
  // allowlist fails here. instrumentation-utils only has shared helpers.
  const packages = Object.keys(dependencies).filter(
    (name) =>
      name.startsWith("@traceloop/instrumentation-") &&
      name !== "@traceloop/instrumentation-utils",
  );

  for (const name of packages) {
    it(`should export spans created by ${name}`, async () => {
      const instrumentations = Object.entries<any>(await import(name))
        .filter(([key]) => key.endsWith("Instrumentation"))
        .map(([, value]) => value);
      assert.ok(instrumentations.length > 0);

      for (const Instrumentation of instrumentations) {
        // Spans carry the instrumentation's own name, which can differ from
        // the package name.
        const { instrumentationName } = new Instrumentation({ enabled: false });
        assert.strictEqual(
          exportedSpanCount(instrumentationName),
          1,
          `spans from ${instrumentationName} are dropped`,
        );
      }
    });
  }

  it("should drop spans created by other libraries", () => {
    assert.strictEqual(exportedSpanCount("some-other-library"), 0);
  });
});
