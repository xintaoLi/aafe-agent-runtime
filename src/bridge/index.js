import { once } from 'node:events';
import { loadBridgeConfig } from './config.js';
import { createBridgeTask, createBridgeTaskManager, resolveBridgeProject } from './manager.js';
import { createBridgeServer } from './server.js';

export { loadBridgeConfig, createBridgeTaskManager, createBridgeTask, resolveBridgeProject, createBridgeServer };
export { buildBridgePrompt, selectBridgeProvider } from './prompt.js';

export async function startBridge(root = process.cwd(), overrides = {}) {
  const config = overrides.config ?? await loadBridgeConfig(root, overrides);
  const manager = await createBridgeTaskManager(config, overrides);
  await manager.initialize({ recoverOnStart: config.recoverOnStart });
  const server = createBridgeServer({ config, manager, logger: overrides.logger });
  server.listen(config.port, config.host); await once(server, 'listening');
  if (config.prompt) {
    const task = await createBridgeTask(manager, config, { prompt: config.prompt });
    void Promise.resolve(manager.start(task.id)).catch(() => {});
  }
  const close = async () => {
    server.close(); await once(server, 'close').catch(() => {}); await manager.close();
  };
  return { config, manager, server, close, address: server.address() };
}

export async function runBridgeTask(root = process.cwd(), input = {}, overrides = {}) {
  const config = overrides.config ?? await loadBridgeConfig(root, overrides);
  const manager = await createBridgeTaskManager(config, overrides);
  await manager.initialize({ recoverOnStart: config.recoverOnStart });
  try {
    const task = await createBridgeTask(manager, config, input);
    await manager.start(task.id);
    return await manager.get(task.id);
  } finally {
    await manager.close();
  }
}
