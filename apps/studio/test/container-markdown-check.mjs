// Container-level Markdown → Docs converter check for the packaged Studio BFF
// image (apps/studio/Dockerfile). Mounted into the built image and run with
// `node /check.mjs`; imports the exact production modules from /app/server and
// exercises the same paths the BFF uses at runtime:
//
//   1. docsCheckout() proves the image ships Git and a clean Open Artifacts
//      checkout pinned to commit 09681343… (OPEN_ARTIFACTS_CHECKOUT baked).
//   2. convertMarkdown() converts a Markdown source to a Docs ZIP through the
//      pinned worker (server/convert-markdown.mjs).
//   3. validateSource() accepts the converted archive (production validation).
//   4. readSnapshot() reads the converted document back and the source text
//      must be present (content read-back).
//
// Exits non-zero on any failure so CI fails the image build.
import assert from 'node:assert/strict';
import { convertMarkdown, docsCheckout } from '/app/server/docs-converter.ts';
import { readSnapshot, validateSource } from '/app/server/docs-archive.ts';

const checkoutEnv = process.env.OPEN_ARTIFACTS_CHECKOUT;
assert.equal(checkoutEnv, '/opt/open-artifacts', 'image must bake OPEN_ARTIFACTS_CHECKOUT=/opt/open-artifacts');
const checkout = docsCheckout(checkoutEnv); // throws unless Git is present and the checkout is pinned and clean
assert.equal(checkout, checkoutEnv);

const marker = 'VELA-218-container-check-marker-9f3c1e';
const markdown = Buffer.from(
  `# Container check\n\nA paragraph carrying the unique marker ${marker} and **bold text**.\n\n- item one\n- item two\n`,
);
const zip = await convertMarkdown(markdown, checkout, 15000);
assert.ok(zip.length > 0 && zip.length <= 2 * 1024 * 1024, 'converted ZIP must be within the export limit');
await validateSource(zip, 'docs', true); // production archive validation
const snapshot = await readSnapshot(zip, 'docs'); // content read-back
assert.ok(JSON.stringify(snapshot.document).includes(marker), 'converted Docs must contain the source text');
assert.equal(snapshot.comments.length, 0);
console.log(`container Markdown → Docs check passed: ${zip.length} bytes, version ${snapshot.version}`);
