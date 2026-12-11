/** The Worker the conformance suites run in: the adapter's classes over test definitions. */
import { conformanceJobs } from "@kiwi/ports/conformance";
import { ProbeEngineFactory } from "@kiwi/ports/testing";
import { AiGateDO, CorpusDO, JobIndexDO, createJobWorkflow, createShardDO } from "../src/index.js";

export { AiGateDO, CorpusDO, JobIndexDO };
export const ShardDO = createShardDO(new ProbeEngineFactory());
export const KiwiJobs = createJobWorkflow(conformanceJobs());

export default {
  async fetch(): Promise<Response> {
    return new Response("kiwi adapter test worker");
  },
} satisfies ExportedHandler;
