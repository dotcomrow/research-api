import { randomUUID } from "node:crypto";
import { Kafka, type Producer } from "kafkajs";
import { config } from "./config.js";

let producer: Producer | undefined;
let connecting: Promise<Producer> | undefined;

async function connectProducer(): Promise<Producer> {
  const kafka = new Kafka({
    clientId: "research-api",
    brokers: config.kafkaBrokers,
    ssl: config.KAFKA_SECURITY_PROTOCOL === "SASL_SSL",
    sasl: config.KAFKA_SECURITY_PROTOCOL === "PLAINTEXT" ? undefined
      : config.KAFKA_SASL_MECHANISM === "plain"
        ? { mechanism: "plain", username: config.KAFKA_SASL_USERNAME, password: config.KAFKA_SASL_PASSWORD }
        : config.KAFKA_SASL_MECHANISM === "scram-sha-512"
          ? { mechanism: "scram-sha-512", username: config.KAFKA_SASL_USERNAME, password: config.KAFKA_SASL_PASSWORD }
          : { mechanism: "scram-sha-256", username: config.KAFKA_SASL_USERNAME, password: config.KAFKA_SASL_PASSWORD }
  });
  const next = kafka.producer({ allowAutoTopicCreation: false });
  await next.connect();
  producer = next;
  return next;
}

async function getProducer(): Promise<Producer> {
  if (producer) return producer;
  connecting ??= connectProducer().finally(() => { connecting = undefined; });
  return connecting;
}

export async function publishWorkflowDispatch(channel: "preview" | "production", workspaceId: string, runId: string) {
  const kafkaProducer = await getProducer();
  await kafkaProducer.send({
    topic: `signal.${channel}.api-workflow-runs.v1`,
    timeout: 4000,
    messages: [{ key: runId, value: JSON.stringify({ version: 1, channel, workspaceId, runId }) }],
  });
}

export async function publishCommand(input: {
  topic: string;
  eventType: string;
  workspaceId: string;
  projectId?: string;
  actorPrincipalId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}): Promise<string> {
  const eventId = randomUUID();
  const event = {
    event_id: eventId,
    event_type: input.eventType,
    schema_version: "1.1.0",
    occurred_at: new Date().toISOString(),
    workspace_id: input.workspaceId,
    project_id: input.projectId ?? null,
    actor_principal_id: input.actorPrincipalId,
    domain_pack_key: "core",
    domain_pack_version: "1.0.0",
    correlation_id: eventId,
    causation_id: null,
    idempotency_key: input.idempotencyKey,
    producer: "research-api",
    payload: input.payload
  };
  await (await getProducer()).send({
    topic: input.topic,
    messages: [{ key: input.workspaceId, value: JSON.stringify(event) }]
  });
  return eventId;
}

export async function disconnectKafka(): Promise<void> {
  if (producer) await producer.disconnect();
}
