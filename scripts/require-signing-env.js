const requiredPairs = [
  ["WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"],
  ["CSC_LINK", "CSC_KEY_PASSWORD"],
];

function hasPair([linkName, passwordName]) {
  return Boolean(process.env[linkName] && process.env[passwordName]);
}

if (!requiredPairs.some(hasPair)) {
  console.error("[Signing] Production signing is not configured", {
    required: "WIN_CSC_LINK/WIN_CSC_KEY_PASSWORD or CSC_LINK/CSC_KEY_PASSWORD",
    hint: "Use dist:unsigned for local unsigned release-candidate validation.",
  });
  process.exit(1);
}

console.log("[Signing] Signing environment present", {
  certificateSource: process.env.WIN_CSC_LINK ? "WIN_CSC_LINK" : "CSC_LINK",
  passwordPresent: true,
});
