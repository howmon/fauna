export function smartAgentArchitectureEnabled(env = process.env) {
  if (env.FAUNA_SMART_AGENT_V2 != null) return String(env.FAUNA_SMART_AGENT_V2).toLowerCase() !== '0';
  return env.NODE_ENV !== 'test';
}

export const SMART_AGENT_SCHEMA_VERSION = 2;
