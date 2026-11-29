import { FetchError } from "@sroka/extractor";
import { displayDomain, log, ParseJobSchema, PARSER_VERSION, r2Keys, type ParseJob } from "@sroka/shared";
import { reportParse } from "./attempts.ts";
import { deletePrefix, runWeeklyGc } from "./gc.ts";
import type { ParserEnv } from "./env.ts";
import { pdfExtractFailedResult } from "./pdf.ts";
import { defaultDeps, failedResult, processJob, type Deps, type JobStats } from "./process.ts";

export { processJob } from "./process.ts";

const DLQ = "sroka-parse-dlq";
/** queue max_retries (wrangler.jsonc) => attempts are 1..4 */
const MAX_RETRIES = 3;

function backoff(attempts: number): number {
  return Math.min(30 * 2 ** (attempts - 1), 900);
}

async function handleMessage(msg: Message<ParseJob>, env: ParserEnv, deps: Deps): Promise<void> {
  const parsed = ParseJobSchema.safeParse(msg.body);
  if (!parsed.success) {
    msg.ack(); // malformed — drop
    return;
  }
  const job = parsed.data;
  const t0 = Date.now();
  const stats: JobStats = {};
  const lib = env.LIBRARY.getByName(job.userId);
  // Superseded (newer parse gen), already done (duplicate delivery), item deleted or account wiped: skip the
  // fetch/extract/R2 work entirely. An RPC error degrades to "wanted".
  const stillWanted = async (): Promise<boolean> => {
    try {
      return await lib.parseWanted(job.itemId, job.parseGen);
    } catch (e) {
      log.warnException("parseWanted failed", e, { event: "parse_wanted_failed", itemId: job.itemId });
      return true;
    }
  };
  if (!(await stillWanted())) {
    msg.ack();
    return;
  }
  let result: Awaited<ReturnType<typeof processJob>> | undefined;
  try {
    try {
      result = await processJob(env, job, deps, stillWanted, stats);
      if (result === null) {
        msg.ack();
        return;
      }
    } catch (e) {
      const code = e instanceof FetchError ? e.code : "parse_failed";
      log.warnException("parse attempt failed", e, { event: "parse_retry", domain: displayDomain(job.url), itemId: job.itemId, attempt: msg.attempts, code, willRetry: msg.attempts <= MAX_RETRIES });
      if (msg.attempts <= MAX_RETRIES) {
        msg.retry({ delaySeconds: backoff(msg.attempts) });
        return;
      }
      // Last attempt used up. A PDF stays readable (the original is the content), so it answers like an ordinary
      // extraction failure (spec 2026-10-24-pdf-upload-design.md); only a missing original is `failed`, and
      // processPdfJob returns that without throwing.
      result = job.pdf ? pdfExtractFailedResult(job) : failedResult(job, code);
      stats.errorDetail ??= (e instanceof Error ? e.message : String(e)).slice(0, 300);
    }
    // A fetched PDF (D18) can still be refused over the PDF quota: it is reported after the answer, as what the item
    // ended as. Everything else is reported first, so an attempt is recorded even when markParsed fails.
    const toPdf = result.kind === "pdf";
    if (!toPdf) await reportParse(env, { job, result, stats, durationMs: Date.now() - t0, attempt: msg.attempts });
    const ack = await lib.markParsed(job.itemId, result);
    if (toPdf) {
      const reported = ack?.error === "storage_full" ? failedResult(job, "storage_full") : result;
      await reportParse(env, { job, result: reported, stats, durationMs: Date.now() - t0, attempt: msg.attempts });
    }
    if (!ack?.ok && result.contentPrivate && result.contentId && !job.pdf) {
      // Rejected (stale, duplicate, item deleted, account wiped): this private dir is referenced by nothing.
      // PDF jobs never delete anything here: every job of the item writes the same text.txt key in the same dir
      // as the user's document.pdf, so a stale/duplicate delivery could remove the accepted result's text.
      await deletePrefix(env.CONTENT, r2Keys.contentDir(result.contentId, job.userId)).catch((e) =>
        log.warnException("private content cleanup failed", e, { event: "private_cleanup_failed" }),
      );
    }
    msg.ack();
  } catch (e) {
    // markParsed RPC failure etc. The retry re-parses with a new contentId. A public dir from this attempt has
    // a content row without refs and is collected by the shared-content GC (gc.ts). A private dir is deleted
    // here, but only when the library says this generation is still pending: then no result was accepted and
    // nothing references the dir. If the answer is "not wanted" or the check itself fails, the result may have
    // been committed before the RPC failed, so the dir is kept.
    log.exception("markParsed failed", e, { event: "mark_parsed_failed", itemId: job.itemId, attempt: msg.attempts });
    if (result?.contentPrivate && result.contentId && !job.pdf) {
      try {
        if (await lib.parseWanted(job.itemId, job.parseGen)) {
          await deletePrefix(env.CONTENT, r2Keys.contentDir(result.contentId, job.userId));
        }
      } catch (e2) {
        log.warnException("private content cleanup failed", e2, { event: "private_cleanup_failed" });
      }
    }
    msg.retry({ delaySeconds: backoff(msg.attempts) });
  }
}

async function handleDlq(batch: MessageBatch<ParseJob>, env: ParserEnv): Promise<void> {
  for (const msg of batch.messages) {
    const parsed = ParseJobSchema.safeParse(msg.body);
    if (!parsed.success) {
      msg.ack();
      continue;
    }
    log.warn("job reached the dead-letter queue", { event: "dlq", domain: displayDomain(parsed.data.url), itemId: parsed.data.itemId, attempts: msg.attempts, parserVersion: PARSER_VERSION });
    // A PDF stays readable (the original is the content), so a dead-lettered PDF job answers like an ordinary
    // extraction failure in pdf.ts: ok + pdf_extract_failed, null metadata (spec 2026-10-24-pdf-upload-design.md).
    const result = parsed.data.pdf ? pdfExtractFailedResult(parsed.data) : failedResult(parsed.data, "parse_failed");
    try {
      await env.LIBRARY.getByName(parsed.data.userId).markParsed(parsed.data.itemId, result);
      await reportParse(env, { job: parsed.data, result, stats: { errorDetail: "dlq" }, durationMs: 0, attempt: msg.attempts, source: "dlq" });
      msg.ack();
    } catch (e) {
      log.exception("DLQ markParsed failed", e, { event: "dlq_mark_failed", itemId: parsed.data.itemId });
      msg.retry({ delaySeconds: 60 });
    }
  }
}

export default {
  async queue(batch: MessageBatch<ParseJob>, env: ParserEnv): Promise<void> {
    if (batch.queue === DLQ) return handleDlq(batch, env);
    // sequential: one parse at a time keeps memory/CPU within the isolate limits
    for (const m of batch.messages) await handleMessage(m, env, defaultDeps);
  },
  /** Weekly cron (wrangler.jsonc triggers): deleted accounts' R2 data, auth throttle rows, shared content (gc.ts). */
  async scheduled(_ctrl: ScheduledController, env: ParserEnv): Promise<void> {
    await runWeeklyGc(env);
  },
} satisfies ExportedHandler<ParserEnv, ParseJob>;
