// SQS, and nothing else. Locally SQS_ENDPOINT points the same client at the stand-in in local/fake-sqs.mjs.
import { CreateQueueCommand, DeleteMessageCommand, DeleteQueueCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

export function sqs() {
  const endpoint = process.env.SQS_ENDPOINT;
  return new SQSClient({
    region: process.env.AWS_REGION ?? 'ap-south-1',
    ...(endpoint ? { endpoint, credentials: { accessKeyId: 'local', secretAccessKey: 'local' } } : {}),
  });
}

export async function createQueue(client, name, tags = {}) {
  const out = await client.send(new CreateQueueCommand({
    QueueName: name, tags,
    // A task that outlives its visibility window would be handed to the container twice.
    Attributes: { VisibilityTimeout: '300', MessageRetentionPeriod: '3600', SqsManagedSseEnabled: 'true' },
  }));
  return out.QueueUrl;
}
export const deleteQueue = (client, url) => client.send(new DeleteQueueCommand({ QueueUrl: url })).catch(() => {});

export const sendMessage = (client, url, body) => client.send(new SendMessageCommand({ QueueUrl: url, MessageBody: JSON.stringify(body) }));

// Long poll. Returns [{ body, done }]; call done() only after the work is safely recorded.
export async function receive(client, url, { waitSeconds = 10, max = 5, signal } = {}) {
  const out = await client.send(new ReceiveMessageCommand({ QueueUrl: url, WaitTimeSeconds: waitSeconds, MaxNumberOfMessages: max }), { abortSignal: signal });
  return (out.Messages ?? []).map(m => {
    let body = null;
    try { body = JSON.parse(m.Body); } catch { /* poison message: dropped by done() */ }
    return { body, done: () => client.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: m.ReceiptHandle })) };
  });
}
