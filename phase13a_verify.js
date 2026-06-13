const fs = require("fs");
const path = require("path");
const desktopAutomation = require("./services/desktopAutomation");
const { searchApplications } = require("./services/appDiscovery");
const { parseDesktopAutomationIntent } = require("./services/automationRegistry");

const root = path.join(process.cwd(), "phase13a_verify_tmp");

function write(filePath, content = "") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

async function handle(message, discovery = {}) {
  return await desktopAutomation.handle(message, {
    dryRun: true,
    discovery,
  });
}

async function main() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });

  const appsRoot = path.join(root, "apps");
  const filesRoot = path.join(root, "files");
  write(path.join(appsRoot, "WhatsApp.exe"));
  write(path.join(appsRoot, "Discord.exe"));
  write(path.join(appsRoot, "Steam.exe"));
  write(path.join(filesRoot, "resume.pdf"), "Phase 13A resume");
  write(path.join(filesRoot, "report.docx"), "Report");
  write(path.join(filesRoot, "report_final.pdf"), "Report final");
  fs.mkdirSync(path.join(filesRoot, "AI Project"), { recursive: true });

  const fixtureApps = [
    {
      name: "WhatsApp",
      executable: path.join(appsRoot, "WhatsApp.exe"),
      shortcutPath: null,
      source: "fixture",
    },
    {
      name: "Discord",
      executable: path.join(appsRoot, "Discord.exe"),
      shortcutPath: null,
      source: "fixture",
    },
    {
      name: "Steam",
      executable: path.join(appsRoot, "Steam.exe"),
      shortcutPath: null,
      source: "fixture",
    },
  ];

  const discovery = {
    apps: fixtureApps,
    roots: [filesRoot],
  };

  const results = {};

  results.discoverInstalledApps = (await searchApplications("discord", { items: fixtureApps })).some(app => app.name === "Discord");
  results.openWhatsApp = (await handle("Open WhatsApp", discovery))?.text.includes("WhatsApp opened");
  results.openDiscord = (await handle("Open Discord", discovery))?.text.includes("Discord opened");
  results.openSteam = (await handle("Open Steam", discovery))?.text.includes("Steam opened");
  results.openUserFile = (await handle("Open resume.pdf", discovery))?.text.includes("Opened resume.pdf");
  results.openUserFolder = (await handle("Open AI Project Folder", discovery))?.text.includes("Opened AI Project");
  results.multipleMatchHandling = (await handle("Open report", discovery))?.text.includes("multiple matches");
  results.refreshDiscovery = Boolean(await desktopAutomation.handle("Refresh applications", { dryRun: true }));

  results.rejectArbitraryCommand = parseDesktopAutomationIntent("Run powershell Get-Process") === null;
  results.rejectTerminal = parseDesktopAutomationIntent("Open terminal and run npm install") === null;

  console.log(JSON.stringify(results, null, 2));

  const failed = Object.entries(results).filter(([, value]) => !value);
  fs.rmSync(root, { recursive: true, force: true });

  if (failed.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {}
  console.error(err);
  process.exitCode = 1;
});
