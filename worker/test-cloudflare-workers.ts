/** Minimal Node/Vitest shim for Cloudflare packages imported by Worker modules. */
export class RpcTarget {}
export class DurableObject {}
export class WorkerEntrypoint<Env = unknown, Props = Record<string, unknown>> {
  env: Env;
  ctx: ExecutionContext & { props: Props };

  constructor(ctx: ExecutionContext, env: Env) {
    this.ctx = ctx as ExecutionContext & { props: Props };
    this.env = env;
  }
}
