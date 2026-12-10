// Ad-hoc check: transcribe one file through the agent's Qwen3-ASR path.
import { transcribeFile } from "../src/asr";

const [file] = process.argv.slice(2);
if (!file) {
  console.error("usage: node --import tsx scripts/test-qwen-asr.ts <file>");
  process.exit(1);
}
const transcript = await transcribeFile(file, {
  kind: "qwen",
  scriptPath: "C:/Users/textz/qwen3-asr/transcribe.py",
});
console.log(JSON.stringify(transcript, null, 2));
