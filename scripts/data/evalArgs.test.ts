import path from "node:path";
import { frozenQrelsPath, goldenDatasetPath, parseDatasetArgs } from "./evalArgs";

const SCRIPT_DIR = path.join("C:\\eval-args-fixture", "scripts");
const GOLDEN = goldenDatasetPath(SCRIPT_DIR);
const FROZEN = frozenQrelsPath(SCRIPT_DIR);

describe("parseDatasetArgs", () => {
  it("defaults to the frozen golden dataset and its qrels file", () => {
    expect(parseDatasetArgs([], SCRIPT_DIR)).toEqual({
      datasetPath: GOLDEN,
      qrelsPath: FROZEN,
      isGolden: true,
    });
  });

  it("treats an explicit golden path as the frozen run", () => {
    const args = parseDatasetArgs(["--dataset", GOLDEN], SCRIPT_DIR);
    expect(args.isGolden).toBe(true);
    expect(args.qrelsPath).toBe(FROZEN);
  });

  it("requires a separate qrels path for any other dataset", () => {
    const dataset = path.join(SCRIPT_DIR, "data", "org_eval_dataset.json");
    expect(() => parseDatasetArgs(["--dataset", dataset], SCRIPT_DIR)).toThrow(/requires --qrels/);
  });

  it("refuses the frozen qrels file for a non-golden dataset", () => {
    const dataset = path.join(SCRIPT_DIR, "data", "org_eval_dataset.json");
    expect(() =>
      parseDatasetArgs(["--dataset", dataset, "--qrels", FROZEN], SCRIPT_DIR)
    ).toThrow(/Refusing to read or write/);
  });

  it("accepts an explicit qrels path that is not the frozen file", () => {
    const dataset = path.join(SCRIPT_DIR, "data", "org_eval_dataset.json");
    const qrels = path.join(SCRIPT_DIR, "data", "org_eval_qrels.jsonl");
    expect(parseDatasetArgs(["--dataset", dataset, "--qrels", qrels], SCRIPT_DIR)).toEqual({
      datasetPath: path.resolve(dataset),
      qrelsPath: path.resolve(qrels),
      isGolden: false,
    });
  });

  it("rejects a flag with no path", () => {
    expect(() => parseDatasetArgs(["--dataset"], SCRIPT_DIR)).toThrow(/--dataset needs a path/);
    expect(() => parseDatasetArgs(["--qrels"], SCRIPT_DIR)).toThrow(/--qrels needs a path/);
  });
});
