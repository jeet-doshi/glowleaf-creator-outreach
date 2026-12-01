import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { INVALID_SAMPLES, SAMPLE_EXPECTED_SUMMARY, SAMPLE_REPLIES, sampleWorkbook } from "../lib/sample";

const dir = path.join(process.cwd(), "public", "sample");
mkdirSync(dir, { recursive: true });

writeFileSync(path.join(dir, "Glowleaf_Sample_Input.xlsx"), sampleWorkbook());
for (const s of INVALID_SAMPLES) writeFileSync(path.join(dir, s.file), s.build());
writeFileSync(path.join(dir, "invalid_not_excel.txt"), "This is not an Excel file.\n");
writeFileSync(
  path.join(dir, "replies.json"),
  JSON.stringify({ replies: SAMPLE_REPLIES, then: "POST /api/runs/{id}/advance {force:true} twice", expected_summary: SAMPLE_EXPECTED_SUMMARY }, null, 2),
);
console.log(`Wrote samples to ${dir}`);
