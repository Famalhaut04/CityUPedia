// 为每个硕士项目生成 data/bundles/<CODE>.json：该项目全部课程的班次与评价。
// 排课台用一次请求带回整个项目，代替逐课加载的几十个请求；更新 data/sections 或 data/reviews 后需重新运行：
//   node tools/build-programme-bundles.mjs
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const toolDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(toolDirectory, "..");
const readJson = async (file) => JSON.parse(await readFile(path.join(repositoryRoot, file), "utf8"));
const index = await readJson("data/courses/index.json");
const outputDirectory = path.join(repositoryRoot, "data", "bundles");
await mkdir(outputDirectory, { recursive: true });

// 与 shared.js 的 courseProgrammes 一致：未标注归属的课程归入数据文件的默认项目
const ownerOf = (course) => (Array.isArray(course.programmes) && course.programmes.length ? course.programmes : [index.programme || "MSDS"]);

let files = 0, rawBytes = 0, gzipBytes = 0;
for (const programme of index.programmes) {
  const courses = index.courses.filter((course) => ownerOf(course).includes(programme.code));
  const sections = {};
  const reviews = {};
  for (const course of courses) {
    // 没有班次的课程不请求班次文件（与 sections_loaded 的初始判定一致）
    if (course.section_count !== 0) sections[course.code] = await readJson(`data/sections/${course.code}.json`);
    reviews[course.code] = await readJson(`data/reviews/${course.code}.json`);
  }
  const body = JSON.stringify({
    programme: programme.code,
    generated_from: index.schedule_as_of || "",
    courses: courses.map((course) => course.code),
    sections,
    reviews
  });
  await writeFile(path.join(outputDirectory, `${programme.code}.json`), body + "\n");
  files++;
  rawBytes += Buffer.byteLength(body);
  gzipBytes += gzipSync(body).length;
}
console.log(`Programme bundles: ${files} files, ${(rawBytes / 1024).toFixed(0)} KB raw, ${(gzipBytes / 1024).toFixed(0)} KB gzip.`);
