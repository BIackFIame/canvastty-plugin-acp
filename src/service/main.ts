// Service entry (bundled to services/acp.mjs): wires the ACP conversations to CanvasTTY's JSON-RPC protocol. Every
// method is called by this plugin's own conversation page; the service calls the host only for storage and secrets.
import { serve } from '../rpc.ts';
import { AcpService } from './acpService.ts';

let service: AcpService | null = null;
let resolveReady: (value: AcpService) => void;
const ready = new Promise<AcpService>(resolve => { resolveReady = resolve; });

// Agents run in their own process groups; never leave one behind when CanvasTTY stops this service.
process.on('exit', () => service?.killAll());
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

serve({
  onInitialize: (params, host) => {
    service = new AcpService({ host, ...(typeof params.dataDir === 'string' ? { dataDir: params.dataDir } : {}) });
    resolveReady(service);
  },
  methods: {
    state: async () => (await ready).state(),
    session: async params => (await ready).session(params.sessionId),
    start: async params => (await ready).start(params),
    confirm: async params => (await ready).confirm(params),
    setModel: async params => (await ready).setModel(params),
    prompt: async params => (await ready).prompt(params),
    answer: async params => (await ready).answer(params),
    cancel: async params => (await ready).cancel(params),
    close: async params => (await ready).close(params),
    setBaseProtection: async params => (await ready).setBaseProtection(params.on)
  }
});
