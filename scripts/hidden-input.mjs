import { createInterface } from "node:readline";
import { Writable } from "node:stream";

// Redraws include both the prompt and the current input. Give readline no route
// to the screen, including during cursor motion, correction and terminal resize.
export async function hiddenInput(question, input = process.stdin, output = process.stdout) {
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input, output: sink, terminal: true });
  try {
    output.write(question);
    return await new Promise((resolve, reject) => {
      rl.once("close", () => reject(new Error("credential input closed")));
      rl.once("SIGINT", () => rl.close());
      rl.question("", resolve);
    });
  } finally {
    rl.close();
    output.write("\n");
  }
}
