// Checks which LiteLLM models accept an image: sends a 64x64 solid red PNG and asks for its color.
// The key is read from MIDSCENE_MODEL_API_KEY or the key file at runtime and never printed.
//   node --import tsx scripts/vision-check.mjs sub/qwen3.8-flash-next sub/gpt-5.4-mini
import { keyPath, site } from '../console/site.ts';
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const KEY_FILE = keyPath;
const BASE_URL = process.env.MIDSCENE_MODEL_BASE_URL ?? site.litellm;
const key = process.env.MIDSCENE_MODEL_API_KEY || readFileSync(KEY_FILE, "utf8").trim();

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};

const SIZE = 64;
// VISION_COLOR=blue repeats the check with another color, so a guessed "red" does not pass.
const COLORS = { red: [255, 0, 0], green: [0, 160, 0], blue: [0, 0, 255] };
const colorName = process.env.VISION_COLOR ?? "red";
const rgb = COLORS[colorName];
if (!rgb) throw new Error(`VISION_COLOR must be one of ${Object.keys(COLORS).join(", ")}`);
const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header[8] = 8; // bit depth
header[9] = 2; // RGB
const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: SIZE }, () => rgb).flat())]);
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", header),
  chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: SIZE }, () => row)))),
  chunk("IEND", Buffer.alloc(0)),
]);
const imageUrl = `data:image/png;base64,${png.toString("base64")}`;

const models = process.argv.slice(2);
if (models.length === 0) {
  console.error("usage: node --import tsx scripts/vision-check.mjs <model> [model...]");
  process.exit(2);
}
let failed = 0;
for (const model of models) {
  const started = Date.now();
  try {
    const response = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        max_tokens: 300,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What single color fills this image? Answer with one word." },
              { type: "image_url", image_url: { url: imageUrl } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(90_000),
    });
    const body = await response.json();
    const answer = String(body.choices?.[0]?.message?.content ?? JSON.stringify(body.error ?? body)).replace(/\s+/g, " ");
    const pass = response.ok && new RegExp(colorName, "i").test(answer);
    if (!pass) failed++;
    console.log(`${pass ? "PASS" : "FAIL"} ${model}: HTTP ${response.status}, ${Date.now() - started} ms, answer: ${answer.slice(0, 160)}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${model}: ${error.message}`);
  }
}
process.exit(failed === 0 ? 0 : 1);
