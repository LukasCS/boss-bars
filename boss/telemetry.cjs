// Loaded before the program (node --require): every HTTP call in and out becomes a span, sent to the collector.
// The program itself has no tracing code in it.
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');

const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(), // address from OTEL_EXPORTER_OTLP_ENDPOINT
  instrumentations: [
    new HttpInstrumentation({
      // Only the real work is traced. Health checks and the chaos switch would bend the numbers.
      ignoreIncomingRequestHook: (request) => request.url !== '/work',
      // Who was called: the collector counts calls by this name, so a boss's health is what its callers see.
      requestHook: (span, request) => {
        const peer = typeof request.getHeader === 'function' && request.getHeader('x-boss');
        if (peer) span.setAttribute('peer.service', String(peer));
      },
    }),
  ],
});
sdk.start();

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => sdk.shutdown().catch(() => {}).finally(() => process.exit(0)));
}
