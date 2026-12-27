import type { PullIntent, SyncState, VaultAdapter } from "./types";

type Log = NonNullable<VaultAdapter["pullLog"]>;

/** The full plan lives in SyncState. Only lane indexes and non-remote
 * output hashes need incremental writes. A fresh id scopes every receipt
 * to one plan, even if the process dies before resetting the old log. */
export async function recoverPull(state: SyncState, log?: Log): Promise<SyncState> {
  if (!state.pullId || !state.pendingPull || !log) return state;
  const pendingPull = state.pendingPull.map(intent => ({ ...intent }));
  const lines = (await log.read()).split("\n");
  lines.pop(); // A killed append can leave an unterminated last record.
  for (const line of lines) {
    const [id, index, value, extra] = line.split(" ");
    if (id !== state.pullId || extra !== undefined || !/^\d+$/.test(index)) continue;
    const intent = pendingPull[Number(index)];
    if (!intent) continue;
    if (value === "+") intent.applied = true;
    else if (/^[a-f0-9]{64}$/.test(value)) intent.output = value;
  }
  return { ...state, pendingPull };
}

/** A clean merge supplies its digest before writing. After each mutation
 * the lane waits for its receipt before taking another job. Coalesce ready
 * lanes and serialize appends so an older write cannot erase newer evidence. */
export type RecordPull = (disk: string, output?: string) => Promise<void>;

export function pullRecorder(
  intents: PullIntent[], log: Log | undefined, id: string | undefined,
  save: () => Promise<void>, batch: boolean
): RecordPull {
  const indexes = new Map(intents.map((intent, index) => [intent.disk, index]));
  let queued: Promise<void> | undefined;
  let tail = Promise.resolve();
  let lines = "";
  return (disk, output) => {
    const index = indexes.get(disk)!;
    if (output) intents[index].output = output;
    else intents[index].applied = true;
    if (log) lines += `${id} ${index} ${output ?? "+"}\n`;
    if (!queued) {
      queued = tail.then(async () => {
        if (batch) await new Promise<void>(resolve => setTimeout(resolve, 0));
        queued = undefined;
        const records = lines;
        lines = "";
        if (log) await log.append(records);
        else await save();
      });
      tail = queued;
    }
    return queued;
  };
}
