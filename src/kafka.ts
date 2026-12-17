import { randomUUID } from "node:crypto";
import { Kafka, type Consumer, type Producer } from "kafkajs";
import { config } from "./config.js";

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

let producerConnection: Promise<Producer> | undefined;
let investigationConsumer: Consumer | undefined;

function getProducer(): Promise<Producer> {
  producerConnection ??= (async () => {
    const producer = kafka.producer({ allowAutoTopicCreation: false });
    await producer.connect();
    return producer;
  })().catch(error => {
    producerConnection = undefined;
    throw error;
  });
  return producerConnection;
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

export async function consumeFindingInvestigations(handler: (command: unknown, heartbeat: () => Promise<void>) => Promise<void>) {
  investigationConsumer = kafka.consumer({
    groupId: "research-finding-investigations-v1", allowAutoTopicCreation: false,
  });
  await investigationConsumer.connect();
  await investigationConsumer.subscribe({ topic: "research.investigation.commands.v1", fromBeginning: true });
  await investigationConsumer.run({
    eachMessage: async ({ message, heartbeat }) => {
      let command: unknown;
      try { command = JSON.parse(message.value?.toString() ?? "null"); }
      catch { console.warn("[research-api] ignored an invalid investigation command"); return; }
      await handler(command, heartbeat);
    },
  });
}

export async function disconnectKafka(): Promise<void> {
  await Promise.allSettled([
    producerConnection?.then(producer => producer.disconnect()),
    investigationConsumer?.disconnect(),
  ]);
}
