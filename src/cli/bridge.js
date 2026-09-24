import { runBridgeTask, startBridge } from '../bridge/index.js';

const USAGE = 'Usage: aafe bridge <start|run|auth> [login|status|logout] [--project=<id>] [--provider=cursor|codex] [--profile=weekly-e2e|weekly-smoke|weekly-unit] [--prompt="..."] [--root=<path>]';

export async function runBridgeCommand(root, args = []) {
  const options = parseBridgeArgs(args);
  if (options.help) { console.log(USAGE); return; }
  if (options.command === 'auth') return runCursorAuth(options.authAction);
  if (options.command === 'run') {
    const task = await runBridgeTask(options.root ?? root, {
      project: options.project, provider: options.provider, prompt: options.prompt,
      parameters: options.profile ? { executionProfile: options.profile } : null
    }, options);
    console.log(JSON.stringify({ taskId: task.id, status: task.status, provider: task.provider,
      project: task.context?.bridge?.projectId ?? options.project ?? null }));
    return task;
  }
  const bridge = await startBridge(options.root ?? root, options);
  console.log(`AAFE Bridge listening on http://${bridge.config.host}:${bridge.address.port} provider=${bridge.config.provider}`);
  if (bridge.config.prompt) console.log('Startup prompt scheduled.');
  const shutdown = async () => { await bridge.close(); };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  return bridge;
}

export function parseBridgeArgs(args = []) {
  const subcommand = args[0] ?? 'start';
  if (subcommand === 'help' || args.includes('--help') || args.includes('-h')) return { help: true };
  if (!['start', 'run', 'auth'].includes(subcommand)) throw new Error(USAGE);
  const options = { command: subcommand }; const positional = [];
  const optionArgs = subcommand === 'auth' ? args.slice(2) : args.slice(1);
  if (subcommand === 'auth') {
    options.authAction = args[1] ?? 'status';
    if (!['login', 'status', 'logout'].includes(options.authAction)) throw new Error(USAGE);
  }
  for (const arg of optionArgs) {
    if (arg.startsWith('--project=')) options.project = arg.slice(10);
    else if (arg.startsWith('--provider=')) options.provider = arg.slice(11);
    else if (arg.startsWith('--host=')) options.host = arg.slice(7);
    else if (arg.startsWith('--port=')) options.port = arg.slice(7);
    else if (arg.startsWith('--prompt=')) options.prompt = arg.slice(9);
    else if (arg.startsWith('--token=')) options.token = arg.slice(8);
    else if (arg.startsWith('--root=')) options.root = arg.slice(7);
    else if (arg.startsWith('--model=')) options.model = arg.slice(8);
    else if (arg.startsWith('--repository=')) options.repository = arg.slice(13);
    else if (arg.startsWith('--base-branch=')) options.baseBranch = arg.slice(14);
    else if (arg.startsWith('--profile=')) {
      options.profile = arg.slice(10);
      if (!['weekly-e2e', 'weekly-smoke', 'weekly-unit'].includes(options.profile)) throw new Error(USAGE);
    }
    else if (arg === '--no-recover') options.recoverOnStart = false;
    else if (arg === '--allow-remote') options.allowRemote = true;
    else if (!arg.startsWith('--')) positional.push(arg);
    else throw new Error(`Unknown Bridge option: ${arg}. ${USAGE}`);
  }
  if (!options.prompt && positional.length) options.prompt = positional.join(' ');
  return options;
}

async function runCursorAuth(action) {
  const { Cursor } = await import('@cursor/sdk');
  if (action === 'login') {
    const result = await Cursor.auth.login({
      onLoginUrl(url) { console.log(`Open this URL to sign in to Cursor: ${url}`); }
    });
    const output = { status: 'logged-in', email: result.email ?? null,
      apiKeyExpiresAtMs: result.apiKeyExpiresAtMs ?? null };
    console.log(JSON.stringify(output));
    return output;
  }
  if (action === 'logout') {
    await Cursor.auth.logout();
    const output = { status: 'logged-out' };
    console.log(JSON.stringify(output));
    return output;
  }
  const status = await Cursor.auth.status();
  console.log(JSON.stringify(status));
  return status;
}
