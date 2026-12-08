/**
 * Shared --dataset / --qrels parsing for the evaluation scripts.
 *
 * The default is the frozen golden dataset and its qrels file. A different
 * dataset must name its own qrels path, and that path cannot be the frozen
 * file: scoring or rewriting scripts/eval/data/qrels.jsonl against other ids would
 * either mark every new query unjudged or destroy the published judgements.
 *
 * This module does not load either file and does not start a runner, so unit
 * tests can import it. The runners call main() on import.
 */

import path from "node:path";

export function goldenDatasetPath(scriptDir: string): string {
  return path.resolve(scriptDir, "data", "golden_dataset.json");
}

export function frozenQrelsPath(scriptDir: string): string {
  return path.resolve(scriptDir, "data", "qrels.jsonl");
}

export interface DatasetArgs {
  datasetPath: string;
  qrelsPath: string;
  isGolden: boolean;
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function stringFlag(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") {
    throw new Error(`${flag} needs a path`);
  }
  return value;
}

/**
 * Resolves dataset and qrels paths. `scriptDir` is the `scripts/eval/` directory
 * the runners live in. Relative flag values are resolved from the process
 * working directory, which is the repository root for `npm run`.
 */
export function parseDatasetArgs(argv: readonly string[], scriptDir: string): DatasetArgs {
  const golden = goldenDatasetPath(scriptDir);
  const frozen = frozenQrelsPath(scriptDir);
  const datasetFlag = stringFlag(argv, "--dataset");
  const qrelsFlag = stringFlag(argv, "--qrels");
  const datasetPath = path.resolve(datasetFlag ?? golden);
  const isGolden = samePath(datasetPath, golden);

  if (!isGolden && qrelsFlag === undefined) {
    throw new Error(
      "A dataset other than golden_dataset.json requires --qrels <path>. " +
        "The frozen scripts/eval/data/qrels.jsonl file is not reused."
    );
  }

  const qrelsPath = path.resolve(qrelsFlag ?? frozen);
  if (!isGolden && samePath(qrelsPath, frozen)) {
    throw new Error(
      "Refusing to read or write scripts/eval/data/qrels.jsonl for a non-golden dataset."
    );
  }

  return { datasetPath, qrelsPath, isGolden };
}
