import type { EngineCommand } from '../../application/contract.js';
import { Engine } from '../../application/engine.js';
import { defaultModelRoot } from '../../infrastructure/models/resources.js';
import { TransformersModels } from '../../infrastructure/models/transformers.js';

const models = new TransformersModels(defaultModelRoot(), 4);
const ports = new Map<string, Electron.MessagePortMain>();
let activeSessionId: string | undefined;
const engine = new Engine(models, () => performance.now(), event => {
  if (event.type === 'closed') return;
  if (event.type === 'preparing') activeSessionId = event.sessionId;
  if (event.type === 'complete') activeSessionId = undefined;
  const port = ports.get(event.sessionId);
  port?.postMessage(event);
  if (event.type === 'complete' || event.type === 'start-rejected') ports.delete(event.sessionId);
});

process.parentPort!.on('message', ({ data, ports: [port] }) => {
  if (!port || typeof data !== 'string' || ports.has(data)) return;
  ports.set(data, port);
  port.on('message', ({ data: command }: { data: EngineCommand }) => {
    if (command.sessionId === data && ports.get(data) === port) engine.receive(command);
  });
  port.on('close', () => {
    if (ports.get(data) === port) ports.delete(data);
    if (activeSessionId === data) process.exit(0);
  });
  port.start();
});
