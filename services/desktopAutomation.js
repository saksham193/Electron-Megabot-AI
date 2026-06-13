const { executeAutomationAction } = require("./automationExecutor");
const { parseDesktopAutomationIntent } = require("./automationRegistry");

async function handle(message, options = {}) {
  const action = parseDesktopAutomationIntent(message);
  if (!action) return null;

  const result = await executeAutomationAction(action, {
    shell: options.shell,
    dryRun: Boolean(options.dryRun),
    discovery: options.discovery,
  });

  return {
    text: result.text,
  };
}

module.exports = {
  handle,
};
