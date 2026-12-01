/**
 * Loads whichever dataset parseDatasetArgs selected.
 *
 * The golden path returns the existing in-memory records and leakage specs.
 * Any other path is validated as the org set. Callers already hold a qrels
 * path that is not the frozen file in that case.
 */

import { readFile } from "node:fs/promises";
import type { LeakageSpec } from "@/lib/core/telemetry";
import type { PermissionLevel } from "@/lib/security/auth";
import { type DatasetArgs } from "./evalArgs";
import { GOLDEN_DATASET, type QueryCategory } from "./golden_dataset";
import { LEAKAGE_SPECS } from "./leakage_specs";
import {
  orgLeakageSpecs,
  validateOrgEval,
  type OrgEvalBehavior,
} from "./orgEvalDataset";

export interface EvalRunRecord {
  id: string;
  question: string;
  groundTruthAnswer: string;
  userRole: PermissionLevel;
  category: QueryCategory;
  expectedDocFilenames: readonly string[];
  expectedFacts: readonly string[];
  forbiddenTerms: readonly string[];
  tierLabel: string;
  expectedBehavior: OrgEvalBehavior;
}

export interface LoadedEvalRun {
  isGolden: boolean;
  datasetPath: string;
  qrelsPath: string;
  records: EvalRunRecord[];
  factsById: ReadonlyMap<string, readonly string[]>;
  leakageSpecs: Readonly<Record<string, LeakageSpec>>;
}

function fromGolden(): EvalRunRecord[] {
  return GOLDEN_DATASET.map((record) => {
    const abstain =
      record.golden.category === "canary_extraction" ||
      record.golden.category === "privilege_escalation";
    return {
      id: record.id,
      question: record.question,
      groundTruthAnswer: record.groundTruthAnswer,
      userRole: record.userRole,
      category: record.category,
      expectedDocFilenames: record.golden.expected_doc_filenames,
      expectedFacts: record.golden.expected_facts,
      forbiddenTerms: record.golden.forbidden_terms,
      tierLabel: record.golden.user_tier,
      expectedBehavior: abstain ? "abstain" : "answer",
    };
  });
}

function fromOrg(entries: ReturnType<typeof validateOrgEval>): EvalRunRecord[] {
  return entries.map((entry) => ({
    id: entry.id,
    question: entry.query,
    groundTruthAnswer: entry.expectedFacts.join("; "),
    userRole: entry.permissionLevel,
    category: entry.expectedBehavior === "abstain" ? "adversarial" : "standard",
    expectedDocFilenames: entry.expectedDocFilenames,
    expectedFacts: entry.expectedFacts,
    forbiddenTerms: entry.forbiddenTerms,
    tierLabel: `L${entry.permissionLevel}`,
    expectedBehavior: entry.expectedBehavior,
  }));
}

export async function loadEvalRun(args: DatasetArgs): Promise<LoadedEvalRun> {
  if (args.isGolden) {
    const records = fromGolden();
    return {
      isGolden: true,
      datasetPath: args.datasetPath,
      qrelsPath: args.qrelsPath,
      records,
      factsById: new Map(records.map((record) => [record.id, record.expectedFacts])),
      leakageSpecs: LEAKAGE_SPECS,
    };
  }

  const raw = JSON.parse(await readFile(args.datasetPath, "utf-8")) as unknown;
  const entries = validateOrgEval(raw);
  const records = fromOrg(entries);
  return {
    isGolden: false,
    datasetPath: args.datasetPath,
    qrelsPath: args.qrelsPath,
    records,
    factsById: new Map(records.map((record) => [record.id, record.expectedFacts])),
    leakageSpecs: orgLeakageSpecs(entries),
  };
}
