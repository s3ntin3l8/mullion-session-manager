// The recording half of ./arecord (issue #1117): opens this session's
// `sessions.microphone` stream and writes the audio to stdout. Deliberately no
// signal handlers: the CLI stops it with SIGTERM or SIGINT, and dying is all
// there is to do. Plain ESM, run from src/ and dist/ alike.
import { MullionSocketClient } from "../../cli/client.mjs";

function fail(message) {
  process.stderr.write(`mullion: ${message}\n`);
  process.exit(1);
}

try {
  const client = new MullionSocketClient({
    token: process.env.MULLION_HOOK_TOKEN,
    connectRetryMs: 0,
  });
  const stream = await client.openStream("sessions.microphone", {
    sessionId: Number(process.env.MULLION_SESSION_ID),
  });
  stream.on("frame", (frame) => {
    if (frame.type !== "data") return;
    // A reader that falls behind stops the socket, so audio backs up on the
    // server, which drops it, rather than piling up here.
    if (!process.stdout.write(Buffer.from(frame.b64, "base64")) && !client.socket.isPaused()) {
      client.socket.pause();
      process.stdout.once("drain", () => client.socket.resume());
    }
  });
  stream.on("close", () => fail("the browser sent no microphone, or stopped"));
  await stream.opened;
} catch (err) {
  fail(err.message);
}
