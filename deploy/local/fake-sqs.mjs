// Stand-in for SQS on a laptop: speaks just enough of the SQS JSON protocol for the real AWS client in
// shared/queue.mjs. In memory, single process. Not for production.
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
const md5 = text => createHash('md5').update(text).digest('hex');

export function fakeSqs() {
  const queues = new Map(); // name -> { messages: [{id, body, visibleAt, receipt}], waiters: [] }
  const urlOf = (name, port) => `http://127.0.0.1:${port}/000000000000/${name}`;
  const byUrl = url => queues.get(String(url).split('/').pop());
  const missing = res => { res.writeHead(400, { 'Content-Type': 'application/x-amz-json-1.0', 'x-amzn-errortype': 'AWS.SimpleQueueService.NonExistentQueue' }); res.end(JSON.stringify({ __type: 'com.amazonaws.sqs#QueueDoesNotExist', message: 'The specified queue does not exist.' })); };
  const take = (q, max) => {
    const now = Date.now(), out = [];
    for (const m of q.messages) {
      if (out.length >= max) break;
      if (m.visibleAt <= now) { m.visibleAt = now + 300000; m.receipt = randomUUID(); out.push({ MessageId: m.id, ReceiptHandle: m.receipt, Body: m.body, MD5OfBody: md5(m.body) }); }
    }
    return out;
  };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const action = String(req.headers['x-amz-target'] ?? '').split('.').pop();
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const ok = value => { res.writeHead(200, { 'Content-Type': 'application/x-amz-json-1.0' }); res.end(JSON.stringify(value)); };
    const port = server.address().port;
    if (action === 'CreateQueue') {
      if (!queues.has(input.QueueName)) queues.set(input.QueueName, { messages: [], waiters: [] });
      return ok({ QueueUrl: urlOf(input.QueueName, port) });
    }
    const q = byUrl(input.QueueUrl);
    if (action === 'DeleteQueue') { if (q) { q.waiters.forEach(w => w()); queues.delete(String(input.QueueUrl).split('/').pop()); } return ok({}); }
    if (!q) return missing(res);
    if (action === 'SendMessage') {
      const id = randomUUID(); q.messages.push({ id, body: input.MessageBody, visibleAt: 0 });
      q.waiters.splice(0).forEach(w => w());
      return ok({ MessageId: id, MD5OfMessageBody: md5(input.MessageBody) });
    }
    if (action === 'ReceiveMessage') {
      let found = take(q, input.MaxNumberOfMessages ?? 1);
      if (!found.length && input.WaitTimeSeconds) {
        await new Promise(resolve => { const t = setTimeout(resolve, input.WaitTimeSeconds * 1000); q.waiters.push(() => { clearTimeout(t); resolve(); }); req.on('close', () => { clearTimeout(t); resolve(); }); });
        found = queues.has(String(input.QueueUrl).split('/').pop()) ? take(q, input.MaxNumberOfMessages ?? 1) : [];
      }
      return ok(found.length ? { Messages: found } : {});
    }
    if (action === 'DeleteMessage') { q.messages = q.messages.filter(m => m.receipt !== input.ReceiptHandle); return ok({}); }
    res.writeHead(400); res.end(JSON.stringify({ __type: 'UnsupportedOperation', message: action }));
  });
  server.queueNames = () => [...queues.keys()];
  return server;
}
