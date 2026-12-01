// 容器入口：修复 bind mount 数据目录归属，再降权到 node 用户启动服务。
// 解决 `-v ./data:/data` 时宿主目录由 root 创建、容器内 node 用户无法写 SQLite 的问题。
import fs from 'node:fs';
import path from 'node:path';

const NODE_UID = 1000;
const NODE_GID = 1000;
const dataDir = process.env.PG_DATA_DIR || '/data';

function chownTree(dir) {
  fs.chownSync(dir, NODE_UID, NODE_GID);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      chownTree(p);
    } else {
      try {
        fs.chownSync(p, NODE_UID, NODE_GID);
      } catch {
        /* 忽略个别文件（如符号链接）的失败 */
      }
    }
  }
}

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

if (isRoot) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    chownTree(dataDir);
    console.log(`[entrypoint] 数据目录 ${dataDir} 归属已修正为 ${NODE_UID}:${NODE_GID}`);
  } catch (err) {
    console.warn(`[entrypoint] 修正 ${dataDir} 归属失败：${err.message}`);
  }
  try {
    process.setgid(NODE_GID);
    process.setuid(NODE_UID);
    console.log(`[entrypoint] 已降权到 uid=${NODE_UID} 启动`);
  } catch (err) {
    console.warn(`[entrypoint] 降权失败，继续以 root 运行：${err.message}`);
  }
} else {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {
    /* 目录缺失且无权限创建时，交给下面的一致性检查报错 */
  }
}

// 写权限自检，把 "unable to open database file" 翻译成人话
try {
  const probe = path.join(dataDir, '.pg-write-probe');
  fs.writeFileSync(probe, 'ok');
  fs.unlinkSync(probe);
} catch (err) {
  console.error(`\n[entrypoint] 数据目录不可写：${dataDir}`);
  console.error(`  原因：${err.message}`);
  console.error('  如果你是 bind mount（-v ./data:/data），请在宿主机先执行：');
  console.error(`    mkdir -p ${dataDir === '/data' ? './data' : dataDir} && chown -R ${NODE_UID}:${NODE_GID} ${dataDir === '/data' ? './data' : dataDir}`);
  console.error('  或者改用命名卷：-v promptgate-data:/data\n');
  process.exit(1);
}

await import('./server/index.js');
