#!/usr/bin/env node
/**
 * Generate the Argon2id hash for ADMIN_PASSWORD_HASH.
 *
 * Interactive (prompts twice, input hidden):
 *   npm run admin:hash
 *
 * Non-interactive (e.g. scripted):
 *   node scripts/hash-admin-password.mjs --password "your password"
 *
 * Paste the printed lines into the app's .env on the host, then recreate the
 * app container so the new environment is applied.
 */
import { createInterface } from "node:readline";
import { hash } from "@node-rs/argon2";

// Matches src/lib/password.ts (Argon2id, production parameters).
const HASH_OPTIONS = {
  algorithm: 2,
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
};

function parsePasswordArg(argv) {
  const index = argv.findIndex((arg) => arg === "--password" || arg === "-p");
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value) {
    console.error("--password requires a value.");
    process.exit(1);
  }
  return value;
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const output = rl.output;
    rl._writeToOutput = (string) => {
      if (string.includes("\n") || string.includes("\r")) output.write("\n");
    };
    output.write(question);
    rl.question("", (answer) => {
      rl.close();
      resolve(answer);
    });
    rl.on("SIGINT", () => {
      rl.close();
      reject(new Error("Cancelled."));
    });
  });
}

async function main() {
  let password = parsePasswordArg(process.argv.slice(2));

  if (password === null) {
    password = await promptHidden("Admin password: ");
    if (!password) {
      console.error("Password must not be empty.");
      process.exit(1);
    }
    const confirm = await promptHidden("Repeat password: ");
    if (confirm !== password) {
      console.error("Passwords do not match.");
      process.exit(1);
    }
  }

  const passwordHash = await hash(password, HASH_OPTIONS);

  console.log("\nAdd these to your .env (keep the single quotes around the hash):\n");
  console.log("ADMIN_USERNAME=your-username");
  console.log(`ADMIN_PASSWORD_HASH='${passwordHash}'`);
  console.log("\nThen recreate the app so the environment is applied:");
  console.log("  docker compose --profile full up -d --no-deps --force-recreate app\n");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
