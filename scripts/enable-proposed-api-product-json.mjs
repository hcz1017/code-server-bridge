#!/usr/bin/env node
// Add this extension to VS Code's product.json allowlist, so it can use the
// "resolvers" proposed API without argv.json or --enable-proposed-api.
//
// Usage:
//   node scripts/enable-proposed-api-product-json.mjs /path/to/VSCode/resources/app
//
// This modifies the VS Code installation. A .bak backup is created. Updates
// may overwrite product.json; re-apply after upgrading VS Code.
import fs from "node:fs";
import path from "node:path";

const extensionId = "hcz1017.code-server-bridge";
const appRoot = process.argv[2];
if (!appRoot) {
  console.error("Usage: node enable-proposed-api-product-json.mjs <VSCode app root>");
  console.error("Example: node enable-proposed-api-product-json.mjs /opt/visual-studio-code/resources/app");
  process.exit(1);
}

const productPath = path.join(appRoot, "product.json");
if (!fs.existsSync(productPath)) {
  console.error(`Not found: ${productPath}`);
  process.exit(1);
}

const original = fs.readFileSync(productPath, "utf8");
const product = JSON.parse(original);
product.extensionEnabledApiProposals ??= {};
const proposals = product.extensionEnabledApiProposals[extensionId] ?? [];
if (!proposals.includes("resolvers")) {
  proposals.push("resolvers");
}
product.extensionEnabledApiProposals[extensionId] = proposals;

const backup = `${productPath}.bak`;
if (!fs.existsSync(backup)) {
  fs.copyFileSync(productPath, backup);
  console.log(`Backup: ${backup}`);
}
fs.writeFileSync(productPath, `${JSON.stringify(product, null, 2)}\n`, "utf8");
console.log(`Patched: ${productPath}`);
console.log(`Restart VS Code. The extension can now use the "resolvers" proposal without argv.json.`);
