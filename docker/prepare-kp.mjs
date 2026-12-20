/* 加载 kp/ 目录下的静态知识点页时，把生成器写死的站点根绝对路径（/assets、/kp、https://math.pansgo.com）
 * 改成相对路径，这样站点挂在 NAS 反向代理的子路径（如 /math/）下也能正常打开。
 * 用法：node docker/prepare-kp.mjs <kp 目录> */
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('用法: node docker/prepare-kp.mjs <kp 目录>');
  process.exit(1);
}

let rewritten = 0;
for (const file of fs.readdirSync(dir)) {
  if (!file.endsWith('.html')) continue;
  const p = path.join(dir, file);
  const src = fs.readFileSync(p, 'utf8');
  const out = src
    .replaceAll('href="/', 'href="../')
    .replaceAll('src="/', 'src="../')
    .replaceAll('https://math.pansgo.com/', '');
  if (out !== src) {
    fs.writeFileSync(p, out);
    rewritten += 1;
  }
}

console.log(`kp 页面路径改写完成：${rewritten} 个文件`);
