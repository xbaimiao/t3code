const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createReadStream, readFileSync, statSync } = require("node:fs");
const { createRequire } = require("node:module");
const { resolve } = require("node:path");

// 共用工作区已锁定的 YAML 解析器，不在发版时临时安装工具。
const { parse } = createRequire(resolve("packages/shared/package.json"))("yaml");

async function verifyUpdate(configPath, version) {
  const feed = parse(readFileSync(configPath, "utf8"));
  assert.equal(feed.provider, "github");
  assert.equal(feed.owner, "xbaimiao");
  assert.equal(feed.repo, "t3code");
  assert.equal(feed.host ?? "github.com", "github.com");
  assert.equal(feed.channel ?? "latest", "latest");

  // electron-updater 既能读取 files 列表，也能读取兼容字段，两者须指向同一个安装包。
  const manifest = parse(readFileSync("release/latest.yml", "utf8"));
  const installer = `T3-Code-${version}-x64.exe`;
  assert.equal(manifest.version, version);
  assert.equal(manifest.path, installer);
  assert.equal(manifest.files[0].url, installer);
  assert.ok(statSync(`release/${installer}.blockmap`).size > 0);
  for (const file of manifest.files) {
    assert.ok(file.url === installer || file.url === `${installer}.blockmap`);
    const path = `release/${file.url}`;
    assert.equal(file.size, statSync(path).size);
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    assert.equal(file.sha512, hash.digest("base64"));
    if (file.url === installer) assert.equal(manifest.sha512, file.sha512);
  }
  console.log(`Verified GitHub update feed ${feed.owner}/${feed.repo} and ${installer}`);
}

verifyUpdate(process.argv[2], process.argv[3]).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
