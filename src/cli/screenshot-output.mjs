import { writeFileSync } from "node:fs";

export function writeScreenshot(outcome, { json, quiet }, io) {
  if (json) {
    if (!quiet) {
      io.stdout.write(
        `${JSON.stringify(outcome.json ?? { screenshot: outcome.screenshot }, null, 2)}\n`,
      );
    }
    return;
  }

  const image = Buffer.from(outcome.screenshot, "base64");
  if (outcome.outPath) {
    writeFileSync(outcome.outPath, image);
  } else {
    io.stdout.write(image);
  }
  // stdout can be piped straight to a PNG file.
  if (!quiet && outcome.json?.note) io.stderr.write(`${outcome.json.note}\n`);
}
