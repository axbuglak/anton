// Prints a fresh VAPID key pair as .env lines (ADR-0055). Stdout only: nothing is written to a
// file, so the private key lands wherever you paste it and nowhere else.
//   pnpm push:vapid
import { generateVapidKeyPair } from "@anton/jobs";

const keys = generateVapidKeyPair();
console.log(`ANTON_PUSH_VAPID_PUBLIC_KEY=${keys.publicKey}`);
console.log(`ANTON_PUSH_VAPID_PRIVATE_KEY=${keys.privateKey}`);
console.log("ANTON_PUSH_VAPID_SUBJECT=mailto:you@example.com");
console.error(
  "Paste these into your private .env (never commit them) and set the subject to a contact you control.",
);
