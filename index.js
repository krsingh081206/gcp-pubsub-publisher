// Load environment variables from .env file for local development
//require('dotenv').config();

// --- OpenTelemetry bootstrap ---
// Must run before the Pub/Sub client is constructed so the global TracerProvider
// and W3C propagator are registered. Configuration comes from OTEL_* env vars.
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-grpc');
const { Resource } = require('@opentelemetry/resources');
const { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } = require('@opentelemetry/semantic-conventions');
const APP_VERSION = require('./package.json').version;

function initTelemetry() {
  if (process.env.OTEL_SDK_DISABLED === 'true') return null;
  try {
    const sdk = new NodeSDK({
      resource: new Resource({
        [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || 'order-publisher',
        [ATTR_SERVICE_VERSION]: APP_VERSION,
      }),
      // Endpoint defaults to http://localhost:4317 and is read from OTEL_EXPORTER_OTLP_ENDPOINT.
      traceExporter: new OTLPTraceExporter(),
    });
    sdk.start();
    return sdk;
  } catch (err) {
    console.error('OTel init failed; continuing without tracing', err);
    return null;
  }
}

async function shutdownTelemetry() {
  if (otelSdk) await otelSdk.shutdown();
}

const otelSdk = initTelemetry();

const { trace, context, SpanKind, SpanStatusCode, isSpanContextValid } = require('@opentelemetry/api');
const { PubSub } = require('@google-cloud/pubsub');
const { Faker, en } = require('@faker-js/faker');
const winston = require('winston');

// --- Configuration ---
// Environment variables are used for configuration, following 12-factor app principles.
// These should be set in your GKE deployment (e.g., via ConfigMap).
const GCP_PROJECT_ID = process.env.GCP_PROJECT_ID;
const PUBSUB_TOPIC_ID = process.env.PUBSUB_TOPIC_ID;
const PUBLISH_INTERVAL_MS = parseInt(process.env.PUBLISH_INTERVAL_MS || '2000', 10);

// --- Validation ---
// Runs before the logger is created because the log format needs GCP_PROJECT_ID.
if (!GCP_PROJECT_ID || !PUBSUB_TOPIC_ID) {
  console.error(JSON.stringify({
    severity: 'ERROR',
    message: 'Missing required environment variables: GCP_PROJECT_ID and PUBSUB_TOPIC_ID',
  }));
  process.exit(1);
}

// --- Logger Setup ---
// A structured JSON logger is used, which is a best practice for services
// running in containers and managed by systems like GKE.
// The traceFields format maps level to Cloud Logging severity and, when a valid
// span is active, adds the fields Cloud Logging uses to link logs to traces.
const SEVERITY = { info: 'INFO', warn: 'WARNING', error: 'ERROR' };
const traceFields = winston.format((info) => {
  info.severity = SEVERITY[info.level] || 'DEFAULT';
  const span = trace.getActiveSpan();
  const sc = span && span.spanContext();
  if (sc && isSpanContextValid(sc)) {
    info['logging.googleapis.com/trace'] = `projects/${GCP_PROJECT_ID}/traces/${sc.traceId}`;
    info['logging.googleapis.com/spanId'] = sc.spanId;
    info['logging.googleapis.com/trace_sampled'] = (sc.traceFlags & 1) === 1;
  }
  return info;
});

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(traceFields(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// --- Pub/Sub Client Initialization ---
// The client is initialized with batching settings to improve throughput and reduce cost.
// maxMessages: The maximum number of messages to bundle in a single batch.
// maxMilliseconds: The maximum time to wait before publishing a batch.
// enableOpenTelemetryTracing turns on the library's own spans and the
// googclient_traceparent message attribute used by the subscriber.
const pubsub = new PubSub({ projectId: GCP_PROJECT_ID, enableOpenTelemetryTracing: true });
const topic = pubsub.topic(PUBSUB_TOPIC_ID, {
  batching: {
    maxMessages: 10,
    maxMilliseconds: 1000,
  },
});

logger.info(`Publisher initialized for topic: ${PUBSUB_TOPIC_ID} in project: ${GCP_PROJECT_ID}`);

// --- Dummy Data Generation ---
const faker = new Faker({ locale: [en] });

function generateDummyOrder() {
  const order = {
    orderId: faker.number.int({ min: 10, max: 9007199254740991 }), 
    //orderId: faker.string.uuid(),
    timestamp: new Date().toISOString(),
    customer: {
      name: faker.person.fullName(),
      email: faker.internet.email(),
    },
    items: Array.from({ length: faker.number.int({ min: 1, max: 5 }) }, () => ({
      productId: faker.string.alphanumeric(10),
      productName: faker.commerce.productName(),
      quantity: faker.number.int({ min: 1, max: 3 }),
      price: parseFloat(faker.commerce.price()),
    })),
    totalAmount: 0,
    shippingAddress: {
      street: faker.location.streetAddress(),
      city: faker.location.city(),
      zipCode: faker.location.zipCode(),
      country: faker.location.country(),
    },
  };
  order.totalAmount = parseFloat(order.items.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2));
  return order;
}

// --- Publisher Logic ---
const tracer = trace.getTracer('order-publisher', APP_VERSION);

async function publishOrder() {
  // Each tick is its own trace: the root span is started from ROOT_CONTEXT.
  // No-op spans are returned when tracing is disabled, so this never needs a guard.
  const span = tracer.startSpan('order.publish', { kind: SpanKind.INTERNAL }, context.ROOT_CONTEXT);
  const ctx = trace.setSpan(context.ROOT_CONTEXT, span);
  try {
    await context.with(ctx, async () => {
      try {
        const genSpan = tracer.startSpan('order.generate', { kind: SpanKind.INTERNAL }, ctx);
        let order;
        try {
          order = generateDummyOrder();
        } finally {
          genSpan.end();
        }
        // Only non-PII attributes are recorded (no customer or address data).
        span.setAttributes({
          'order.id': order.orderId,
          'order.item_count': order.items.length,
          'order.total_amount': order.totalAmount,
        });
        const dataBuffer = Buffer.from(JSON.stringify(order));

        // The publishMessage method is non-blocking and returns a promise.
        // The client library handles batching and retries internally.
        // It runs with the order.publish span active, so the library's "create" span is its child.
        const messageId = await topic.publishMessage({ data: dataBuffer });
        span.setAttribute('messaging.message.id', messageId);
        logger.info(`Message ${messageId} published.`, { orderId: order.orderId });
      } catch (error) {
        const message = error && error.message;
        span.recordException(error instanceof Error ? error : String(message || error));
        span.setStatus({ code: SpanStatusCode.ERROR, message });
        // Robust error handling for publishing failures.
        logger.error('Error publishing message:', {
          errorMessage: message,
          stack: error && error.stack,
        });
        // In a real-world scenario, you might want to implement a circuit breaker
        // or more sophisticated retry logic here, though the client library handles much of it.
      }
    });
  } catch (error) {
    // Last-resort guard: publishOrder must never throw.
    logger.error('Unexpected error in publishOrder:', { errorMessage: error && error.message });
  } finally {
    span.end();
  }
}

// --- Main Application Loop ---
logger.info(`Starting order publisher. Generating one order every ${PUBLISH_INTERVAL_MS}ms.`);
const intervalId = setInterval(publishOrder, PUBLISH_INTERVAL_MS);

// --- Graceful Shutdown ---
// Ensures that any buffered messages are sent before the application exits.
// This is crucial for preventing data loss during deployments or restarts.
// Order matters: the flush runs first so the library's publish spans are ended,
// then the SDK shutdown exports any remaining spans.
const OTEL_SHUTDOWN_TIMEOUT_MS = 5000;

// Rejects if the promise does not settle within ms; always clears its timer.
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// No-op when otelSdk is null.
function shutdownTelemetryBounded() {
  return withTimeout(shutdownTelemetry(), OTEL_SHUTDOWN_TIMEOUT_MS);
}

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutting down publisher...');
  clearInterval(intervalId);

  try {
    // Flush sends all buffered messages and waits for them to be published.
    await topic.flush();
    logger.info('All buffered messages have been flushed.');
    await shutdownTelemetryBounded();
    logger.info('Telemetry shut down. Exiting.');
    process.exit(0);
  } catch (error) {
    logger.error('Error during shutdown:', {
      errorMessage: error && error.message,
    });
    process.exit(1);
  }
}

// Listen for termination signals
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// --- Global Error Handling ---
// Catches unhandled promise rejections and uncaught exceptions to prevent crashes.
process.on('unhandledRejection', (reason) => {
  // Error objects serialize to {} in JSON, so log the fields explicitly.
  logger.error('Unhandled Rejection:', {
    errorMessage: reason && reason.message ? reason.message : String(reason),
    errorName: reason && reason.name,
    errorCode: reason && reason.code,
    stack: reason && reason.stack,
  });
});

process.on('uncaughtException', async (error) => {
  logger.error('Uncaught Exception:', {
    errorMessage: error && error.message,
    stack: error && error.stack,
  });
  try {
    // Give the SDK a bounded chance to export pending spans.
    await shutdownTelemetryBounded();
  } catch (shutdownError) {
    logger.error('Error shutting down telemetry:', {
      errorMessage: shutdownError && shutdownError.message,
    });
  }
  // It's generally recommended to exit after an uncaught exception.
  process.exit(1);
});