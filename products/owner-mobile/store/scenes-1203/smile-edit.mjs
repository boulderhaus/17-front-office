// The Chase card's homeowner, smiling (Brock 12-05: "she could be cold still but she should be smiling because we
// called her back and we booked a meeting for her"). An image edit of our own ad still with the paid Gemini key:
//   set -a; source ~/.gemini/.env; set +a; node scenes-1203/smile-edit.mjs <source.png> <out.jpg>
// Source: 15-ad-pipeline/projects/co-ps/kit/07-keyframes/S04-keyframe.png (a synthetic adult, no real person).
// The model is a setting (IMAGE_EDIT_MODEL), never fixed here beyond a default.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const [src, out] = process.argv.slice(2);
const model = process.env.IMAGE_EDIT_MODEL || "gemini-3-pro-image";
const key = process.env.GEMINI_API_KEY;
if (!key) throw new Error("GEMINI_API_KEY is not set (source ~/.gemini/.env)");
const prompt = "Edit this photo: the woman is now smiling warmly and looks relieved and happy while she talks on the phone, as if she just got good news. Keep everything else exactly the same, at the same size and position in the frame (do not zoom out or move the camera): the same woman and face, the same puffer coat and scarf, the same pose and phone, the same room, lamps, window, lighting, colours, framing and aspect ratio. Photorealistic, no text.";
const body = { contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: "image/png", data: fs.readFileSync(src).toString("base64") } }] }], generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "9:16", imageSize: "2K" } } };
const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body) });
const json = await response.json();
const part = json.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
if (!part) throw new Error(`No image from ${model}: ${JSON.stringify(json).slice(0, 400)}`);
const tmp = out + ".raw";
fs.writeFileSync(tmp, Buffer.from(part.inlineData.data, "base64"));
execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "90", tmp, "--out", out], { stdio: "ignore" });
fs.rmSync(tmp);
console.log(model, out);
