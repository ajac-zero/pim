-- The MCP connectors an agent attached to a coding thread when it started it: the agent whose tool permissions count, and for each connector its id, the name the thread's CLI knows it by and, optionally, the tools the thread may use.
-- Null for every thread that was started without any. The MCP broker reads it on every call, so a thread has no more reach than this says.
alter table pim_forge.forge_threads add column mcp_grants jsonb;
