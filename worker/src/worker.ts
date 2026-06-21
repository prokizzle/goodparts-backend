import { config } from "./config.ts";
import { archiveMessage, failJob, readEntryJobs, updateEntry } from "./db.ts";
import { processEntry } from "./pipeline.ts";

let stopped = false;
export function stop(): void {
  stopped = true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Poll the entry_pipeline queue and process each message. At-least-once: a
 * message left un-archived (because processing threw before recording a
 * terminal state) becomes visible again after the visibility timeout and is
 * retried up to maxAttempts, after which it's marked failed and archived.
 */
export async function runLoop(): Promise<void> {
  console.log("worker: started, polling", config.queues.entryPipeline);
  while (!stopped) {
    let messages;
    try {
      messages = await readEntryJobs();
    } catch (err) {
      console.error("worker: pgmq read failed", err);
      await sleep(config.idlePollMs);
      continue;
    }

    if (messages.length === 0) {
      await sleep(config.idlePollMs);
      continue;
    }

    for (const m of messages) {
      try {
        if (m.readCt > config.maxAttempts) {
          await updateEntry(m.entryId, {
            status: "failed",
            analysis_error: "Pipeline failed repeatedly. Please try again.",
          });
          await failJob(m.entryId, "max delivery attempts exceeded");
          await archiveMessage(config.queues.entryPipeline, m.msgId);
          console.warn("worker: poison message archived", m.entryId);
          continue;
        }

        const result = await processEntry(m.entryId, m.userId);
        // done / skipped / failed are all terminal — archive the message.
        await archiveMessage(config.queues.entryPipeline, m.msgId);
        console.log("worker: processed", m.entryId, result.status);
      } catch (err) {
        // Unexpected: leave the message so VT expiry redelivers it.
        console.error("worker: processing error (will retry)", m.entryId, err);
      }
    }
  }
  console.log("worker: stopped");
}
