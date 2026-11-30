-- A pi coding thread that names no model runs on the one its person chose for their agents (Settings, Models), as their chats do, before the deployment's default: Forge's worker reads that one setting
-- through the definer function the Runner uses (migration 0611), which names one owner. The role still reads no table of the application directly.
GRANT EXECUTE ON FUNCTION pim_app.runner_model(text) TO pim_forge;
