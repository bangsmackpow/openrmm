import { GATEWAY_INSTANCE_NAME } from "./shared";

/** RPC stub for the single gateway Durable Object. */
export function gatewayStub(env: Env) {
  return env.GATEWAY.get(env.GATEWAY.idFromName(GATEWAY_INSTANCE_NAME));
}
